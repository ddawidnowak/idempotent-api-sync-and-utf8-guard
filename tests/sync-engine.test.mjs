import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { LockError, TransactionalLockStore } from '../src/lock-store.mjs';
import { MockRecordsApi } from '../src/mock-api.mjs';
import { IdempotentSyncEngine, parseRetryAfterMs } from '../src/sync-engine.mjs';
import { runDemo } from '../src/demo.mjs';
import { verifyXmlUtf8Invariants } from '../src/utf8-xml-guard.mjs';

function createDeterministicClock(startIso = '2026-04-15T10:00:00.000Z') {
  let nowMs = Date.parse(startIso);
  return {
    nowFn: () => nowMs,
    advance: (ms) => {
      nowMs += ms;
    },
    sleepFn: async (ms) => {
      nowMs += ms;
    },
  };
}

describe('TransactionalLockStore (Fail-Closed & Fencing Tokens)', () => {
  it('issues strictly monotonic fencing tokens and enforces exclusive locks', () => {
    const clock = createDeterministicClock();
    const store = new TransactionalLockStore({ nowFn: clock.nowFn, defaultTtlMs: 10_000 });

    const lease1 = store.acquire('CNT-2026-001', 'worker-a');
    assert.equal(lease1.fencingToken, 1);

    assert.throws(
      () => store.acquire('CNT-2026-001', 'worker-b'),
      (err) => err instanceof LockError && err.code === 'LOCK_HELD',
    );

    const lease2 = store.acquire('CNT-2026-002', 'worker-b');
    assert.equal(lease2.fencingToken, 2);
    assert.equal(store.getActiveLocks().length, 2);
  });

  it('fails closed when lock store is unavailable', () => {
    const clock = createDeterministicClock();
    const store = new TransactionalLockStore({ nowFn: clock.nowFn });
    store.setFaultMode(true);

    assert.throws(
      () => store.acquire('CNT-2026-001', 'worker-a'),
      (err) => err instanceof LockError && err.code === 'LOCK_STORE_UNAVAILABLE',
    );
    assert.equal(store.getStats().failClosedBlocks, 1);
  });

  it('allows takeover after TTL expiry with higher fencing token and rejects stale worker', () => {
    const clock = createDeterministicClock();
    const store = new TransactionalLockStore({ nowFn: clock.nowFn, defaultTtlMs: 5_000 });

    const leaseA = store.acquire('CNT-2026-010', 'worker-a', 5_000);
    assert.equal(leaseA.fencingToken, 1);

    clock.advance(5_001);

    const leaseB = store.acquire('CNT-2026-010', 'worker-b', 10_000);
    assert.equal(leaseB.fencingToken, 2);
    assert.equal(store.getStats().expiredTakeovers, 1);

    // Stale worker A cannot validate, commit, or release worker B's lease.
    assert.throws(
      () => store.assertValidFence('CNT-2026-010', leaseA.fencingToken, 'worker-a'),
      (err) => err instanceof LockError && err.code === 'STALE_FENCING_TOKEN',
    );
    assert.throws(
      () =>
        store.commitAndRelease('CNT-2026-010', leaseA.fencingToken, 'worker-a', {
          remoteId: 'REC-STALE',
          status: 'SYNCED_CREATED',
        }),
      (err) => err instanceof LockError && err.code === 'STALE_FENCING_TOKEN',
    );

    const staleRelease = store.release('CNT-2026-010', leaseA.fencingToken, 'worker-a');
    assert.equal(staleRelease.released, false);
    assert.equal(staleRelease.reason, 'STALE_FENCING_TOKEN');

    // Worker B's lock must remain intact and committable.
    const committed = store.commitAndRelease('CNT-2026-010', leaseB.fencingToken, 'worker-b', {
      remoteId: 'REC-NEW-2',
      status: 'SYNCED_CREATED',
    });
    assert.equal(committed.remoteId, 'REC-NEW-2');
    assert.equal(committed.fencingToken, 2);
    assert.equal(store.getActiveLocks().length, 0);
  });

  it('supports lease renewal only for valid active fencing token and owner', () => {
    const clock = createDeterministicClock();
    const store = new TransactionalLockStore({ nowFn: clock.nowFn, defaultTtlMs: 2_000 });

    const lease = store.acquire('CNT-2026-020', 'worker-a', 2_000);
    clock.advance(1_500);
    const renewed = store.renew('CNT-2026-020', lease.fencingToken, 'worker-a', 5_000);
    assert.equal(renewed.expiresAt, clock.nowFn() + 5_000);

    assert.throws(
      () => store.renew('CNT-2026-020', lease.fencingToken, 'worker-impostor', 5_000),
      (err) => err instanceof LockError && err.code === 'LOCK_OWNER_MISMATCH',
    );
  });

  it('rejects invalid constructor or acquisition parameters', () => {
    assert.throws(() => new TransactionalLockStore({ defaultTtlMs: 0 }), RangeError);
    const store = new TransactionalLockStore();
    assert.throws(() => store.acquire('', 'worker-a'), TypeError);
    assert.throws(() => store.acquire('CNT-1', ''), TypeError);
    assert.throws(() => store.acquire('CNT-1', 'worker-a', -1), RangeError);
  });
});

describe('Retry-After Header Parsing', () => {
  it('parses integer delta-seconds and RFC 9110 HTTP-date headers accurately', () => {
    const now = Date.parse('2026-04-15T10:00:00.000Z');
    assert.equal(parseRetryAfterMs('7', now), 7_000);
    assert.equal(parseRetryAfterMs(0, now), 0);
    assert.equal(parseRetryAfterMs('Wed, 15 Apr 2026 10:00:12 GMT', now), 12_000);
    assert.equal(parseRetryAfterMs('Wed, 15 Apr 2026 09:59:00 GMT', now), 0);
    assert.equal(parseRetryAfterMs('', now), null);
    assert.equal(parseRetryAfterMs('not-a-date', now), null);
  });
});

describe('IdempotentSyncEngine (1-by-1 Transactional Sync)', () => {
  it('syncs a fresh Acme Corp record with 201 Created and leaves zero stuck locks', async () => {
    const clock = createDeterministicClock();
    const lockStore = new TransactionalLockStore({ nowFn: clock.nowFn });
    const apiClient = new MockRecordsApi();
    const engine = new IdempotentSyncEngine({
      lockStore,
      apiClient,
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
    });

    const res = await engine.syncOne({
      externalId: 'CNT-2026-101',
      description: 'Acme Corp Annual License & Maintenance',
      amount: 5000,
      currency: 'EUR',
    });

    assert.equal(res.outcome, 'SYNCED_CREATED');
    assert.equal(res.fencingToken, 1);
    assert.match(res.remoteId, /^REC-/);
    assert.equal(res.guardedXml, 'Acme Corp Annual License &amp; Maintenance');
    assert.equal(lockStore.getActiveLocks().length, 0);
    assert.equal(lockStore.getCommittedRecord('CNT-2026-101').remoteId, res.remoteId);
  });

  it('automatically reconciles HTTP 409 Conflict via GET lookup without failing', async () => {
    const clock = createDeterministicClock();
    const lockStore = new TransactionalLockStore({ nowFn: clock.nowFn });
    const apiClient = new MockRecordsApi({
      seedRecords: [
        {
          externalId: 'CNT-2026-102',
          remoteId: 'REC-PREEXISTING-409',
          descriptionXml: 'Acme Corp Existing Record',
        },
      ],
    });
    const engine = new IdempotentSyncEngine({
      lockStore,
      apiClient,
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
    });

    const res = await engine.syncOne({
      externalId: 'CNT-2026-102',
      description: 'Acme Corp Duplicate Retry',
    });

    assert.equal(res.outcome, 'RECONCILED_DUPLICATE');
    assert.equal(res.remoteId, 'REC-PREEXISTING-409');
    assert.equal(lockStore.getActiveLocks().length, 0);
    assert.equal(lockStore.getCommittedRecord('CNT-2026-102').status, 'RECONCILED_DUPLICATE');

    const log = apiClient.getRequestLog();
    assert.equal(log.length, 2);
    assert.equal(log[0].method, 'POST');
    assert.equal(log[0].status, 409);
    assert.equal(log[1].method, 'GET');
    assert.equal(log[1].status, 200);
  });

  it('releases lock cleanly when HTTP 409 reconciliation lookup returns 404/500', async () => {
    const clock = createDeterministicClock();
    const lockStore = new TransactionalLockStore({ nowFn: clock.nowFn });
    const apiClient = new MockRecordsApi();
    apiClient.enqueuePostResponse('CNT-2026-103', { status: 409, body: { code: 'ALREADY_EXISTS' } });
    apiClient.enqueueLookupResponse('CNT-2026-103', { status: 500, body: { code: 'LOOKUP_DOWN' } });

    const engine = new IdempotentSyncEngine({
      lockStore,
      apiClient,
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
    });

    const res = await engine.syncOne({ externalId: 'CNT-2026-103', description: 'Acme Test' });
    assert.equal(res.outcome, 'FAILED_RECONCILIATION');
    assert.equal(res.errorCode, 'RECONCILE_LOOKUP_500');
    assert.equal(lockStore.getActiveLocks().length, 0);
  });

  it('honors HTTP 429 Retry-After delta-seconds and recovers cleanly', async () => {
    const clock = createDeterministicClock();
    const lockStore = new TransactionalLockStore({ nowFn: clock.nowFn });
    const apiClient = new MockRecordsApi();

    apiClient.enqueuePostResponse('CNT-2026-104', {
      status: 429,
      headers: { 'retry-after': '3' },
    });
    apiClient.enqueuePostResponse('CNT-2026-104', {
      status: 429,
      headers: { 'retry-after': '5' },
    });

    const engine = new IdempotentSyncEngine({
      lockStore,
      apiClient,
      maxRetries: 3,
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
    });

    const res = await engine.syncOne({ externalId: 'CNT-2026-104', description: 'Acme 429 Test' });
    assert.equal(res.outcome, 'SYNCED_CREATED');
    assert.equal(res.retries, 2);
    assert.equal(res.totalBackoffMs, 8_000);
    assert.equal(lockStore.getActiveLocks().length, 0);
  });

  it('falls back to exponential backoff when HTTP 429 or 503 omits Retry-After', async () => {
    const clock = createDeterministicClock();
    const lockStore = new TransactionalLockStore({ nowFn: clock.nowFn });
    const apiClient = new MockRecordsApi();

    apiClient.enqueuePostResponse('CNT-2026-105', { status: 429 });
    apiClient.enqueuePostResponse('CNT-2026-105', { status: 503 });

    const engine = new IdempotentSyncEngine({
      lockStore,
      apiClient,
      baseBackoffMs: 250,
      maxRetries: 3,
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
    });

    const res = await engine.syncOne({ externalId: 'CNT-2026-105', description: 'Acme Backoff' });
    assert.equal(res.outcome, 'SYNCED_CREATED');
    assert.equal(res.retries, 2);
    // Attempt 0 -> 250ms, Attempt 1 -> 500ms = 750ms total
    assert.equal(res.totalBackoffMs, 750);
    assert.equal(lockStore.getActiveLocks().length, 0);
  });

  it('exhausts retries gracefully on persistent 429 storm and releases lock', async () => {
    const clock = createDeterministicClock();
    const lockStore = new TransactionalLockStore({ nowFn: clock.nowFn });
    const apiClient = new MockRecordsApi();

    for (let i = 0; i < 4; i += 1) {
      apiClient.enqueuePostResponse('CNT-2026-106', {
        status: 429,
        headers: { 'retry-after': '1' },
      });
    }

    const engine = new IdempotentSyncEngine({
      lockStore,
      apiClient,
      maxRetries: 2,
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
    });

    const res = await engine.syncOne({ externalId: 'CNT-2026-106', description: 'Acme Exhausted' });
    assert.equal(res.outcome, 'FAILED_RETRY_EXHAUSTED');
    assert.equal(res.errorCode, 'HTTP_429_EXHAUSTED');
    assert.equal(res.retries, 2);
    assert.equal(lockStore.getActiveLocks().length, 0);
  });

  it('fails fast on non-retryable 400/422 errors without wasting retries and releases lock', async () => {
    const clock = createDeterministicClock();
    const lockStore = new TransactionalLockStore({ nowFn: clock.nowFn });
    const apiClient = new MockRecordsApi();
    apiClient.enqueuePostResponse('CNT-2026-107', {
      status: 400,
      body: { code: 'INVALID_SCHEMA' },
    });

    const engine = new IdempotentSyncEngine({
      lockStore,
      apiClient,
      maxRetries: 4,
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
    });

    const res = await engine.syncOne({ externalId: 'CNT-2026-107', description: 'Acme Bad Req' });
    assert.equal(res.outcome, 'FAILED_NON_RETRYABLE');
    assert.equal(res.errorCode, 'HTTP_400');
    assert.equal(res.retries, 0);
    assert.equal(apiClient.getRequestLog().length, 1);
    assert.equal(lockStore.getActiveLocks().length, 0);
  });

  it('skips already-locked records without calling API', async () => {
    const clock = createDeterministicClock();
    const lockStore = new TransactionalLockStore({ nowFn: clock.nowFn });
    const apiClient = new MockRecordsApi();

    // Another worker currently holds the lock
    lockStore.acquire('CNT-2026-108', 'worker-other', 30_000);

    const engine = new IdempotentSyncEngine({
      lockStore,
      apiClient,
      workerId: 'worker-primary',
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
    });

    const res = await engine.syncOne({ externalId: 'CNT-2026-108', description: 'Acme Locked' });
    assert.equal(res.outcome, 'SKIPPED_LOCKED');
    assert.equal(apiClient.getRequestLog().length, 0);
    // Lock still belongs to worker-other
    assert.equal(lockStore.getActiveLocks().length, 1);
    assert.equal(lockStore.getActiveLocks()[0].workerId, 'worker-other');
  });

  it('fails closed without calling API when lock store is faulted', async () => {
    const clock = createDeterministicClock();
    const lockStore = new TransactionalLockStore({ nowFn: clock.nowFn });
    const apiClient = new MockRecordsApi();
    lockStore.setFaultMode(true);

    const engine = new IdempotentSyncEngine({
      lockStore,
      apiClient,
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
    });

    const res = await engine.syncOne({ externalId: 'CNT-2026-109', description: 'Acme Outage' });
    assert.equal(res.outcome, 'FAILED_FAIL_CLOSED');
    assert.equal(res.errorCode, 'LOCK_STORE_UNAVAILABLE');
    assert.equal(apiClient.getRequestLog().length, 0);
  });

  it('blocks a stalled zombie worker after lease expiry and failover takeover', async () => {
    const clock = createDeterministicClock();
    const lockStore = new TransactionalLockStore({ nowFn: clock.nowFn, defaultTtlMs: 2_000 });
    const apiClient = new MockRecordsApi();

    apiClient.enqueuePostResponse('CNT-2026-110', {
      status: 429,
      headers: { 'retry-after': '5' },
    });

    const failoverWorker = new IdempotentSyncEngine({
      lockStore,
      apiClient,
      workerId: 'worker-failover',
      lockTtlMs: 30_000,
      nowFn: clock.nowFn,
      sleepFn: clock.sleepFn,
    });

    let failoverRes = null;
    const stalledWorker = new IdempotentSyncEngine({
      lockStore,
      apiClient,
      workerId: 'worker-stalled',
      lockTtlMs: 2_000,
      nowFn: clock.nowFn,
      sleepFn: async (ms) => {
        clock.advance(ms); // Exceeds worker-stalled's 2s lease
        failoverRes = await failoverWorker.syncOne({
          externalId: 'CNT-2026-110',
          description: 'Acme Failover Commit',
        });
      },
    });

    const stalledRes = await stalledWorker.syncOne({
      externalId: 'CNT-2026-110',
      description: 'Acme Stalled Commit',
    });

    assert.equal(failoverRes.outcome, 'SYNCED_CREATED');
    assert.equal(failoverRes.fencingToken, 2);
    assert.equal(stalledRes.outcome, 'REJECTED_STALE_FENCE');
    assert.equal(stalledRes.fencingToken, 1);
    assert.equal(stalledRes.errorCode, 'STALE_FENCING_TOKEN');
    assert.equal(lockStore.getCommittedRecord('CNT-2026-110').workerId, 'worker-failover');
    assert.equal(lockStore.getActiveLocks().length, 0);
  });

  it('enforces server-side fencing token watermark (HTTP 412) when stale token hits API directly', async () => {
    const apiClient = new MockRecordsApi({ enforceServerFencing: true });

    const newer = await apiClient.postRecord(
      { externalId: 'CNT-2026-111', descriptionXml: 'Acme Newer Fence' },
      { 'Idempotency-Key': 'acme-sync-CNT-2026-111', 'X-Fencing-Token': '10' },
    );
    assert.equal(newer.status, 201);

    const stale = await apiClient.postRecord(
      { externalId: 'CNT-2026-111', descriptionXml: 'Acme Stale Fence' },
      { 'Idempotency-Key': 'acme-sync-CNT-2026-111', 'X-Fencing-Token': '4' },
    );
    assert.equal(stale.status, 412);
    assert.equal(stale.body.code, 'STALE_FENCING_TOKEN');
  });

  it('mutation check: MockRecordsApi rejects unguarded >140-byte or unescaped XML payloads with HTTP 422', async () => {
    const apiClient = new MockRecordsApi({ enforceXmlUtf8Limits: true });

    const rawOverflow = await apiClient.postRecord(
      {
        externalId: 'CNT-2026-112',
        descriptionXml: 'ą'.repeat(80), // 80 chars, 160 UTF-8 bytes -> violation!
      },
      { 'Idempotency-Key': 'acme-sync-CNT-2026-112', 'X-Fencing-Token': '1' },
    );
    assert.equal(rawOverflow.status, 422);
    assert.equal(rawOverflow.body.code, 'XSD_UTF8_CONSTRAINT_VIOLATION');

    const rawUnescaped = await apiClient.postRecord(
      {
        externalId: 'CNT-2026-113',
        descriptionXml: 'Acme & <Unescaped>',
      },
      { 'Idempotency-Key': 'acme-sync-CNT-2026-113', 'X-Fencing-Token': '2' },
    );
    assert.equal(rawUnescaped.status, 422);
    assert.equal(rawUnescaped.body.code, 'XSD_UTF8_CONSTRAINT_VIOLATION');
  });

  it('processes mixed batch strictly 1-by-1 and runs end-to-end demo with zero stuck locks', async () => {
    const report = await runDemo();
    assert.equal(report.summary.processed, 5);
    assert.equal(report.summary.created, 4);
    assert.equal(report.summary.reconciled, 1);
    assert.equal(report.summary.failed, 0);
    assert.equal(report.summary.totalRetries, 3);
    assert.equal(report.invariantFailuresCount, 0);
    assert.equal(report.totalStuckLocks, 0);
    assert.equal(report.failoverResult.outcome, 'SYNCED_CREATED');
    assert.equal(report.staleResult.outcome, 'REJECTED_STALE_FENCE');

    const polishItem = report.summary.results.find((r) => r.externalId === 'CNT-2026-005');
    assert.equal(polishItem.truncated, true);
    assert.equal(verifyXmlUtf8Invariants(polishItem.guardedXml).ok, true);
  });
});
