/**
 * Runnable CLI demonstration (`npm run demo` / `node src/demo.mjs`).
 *
 * Exercises 100% synthetic Acme Corp records against the deterministic local
 * mock OpenAPI server (`https://api.example.invalid/v1/records`) covering:
 * - Standard 201 Created sync
 * - HTTP 409 Conflict automatic duplicate reconciliation
 * - HTTP 429 Too Many Requests storm honoring Retry-After
 * - Transient HTTP 503 recovery via exponential backoff
 * - Heavy Polish diacritics + XML special chars guarded to <=140 chars & <=140 UTF-8 bytes
 * - Stale worker fencing-token rejection (split-brain prevention)
 * - Zero stuck locks verification
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TransactionalLockStore } from './lock-store.mjs';
import { MockRecordsApi } from './mock-api.mjs';
import { IdempotentSyncEngine } from './sync-engine.mjs';
import { verifyXmlUtf8Invariants } from './utf8-xml-guard.mjs';

export async function runDemo() {
  let virtualClockMs = Date.parse('2026-04-15T09:00:00.000Z');
  const nowFn = () => virtualClockMs;
  const sleepFn = async (ms) => {
    virtualClockMs += ms;
  };

  const lockStore = new TransactionalLockStore({ nowFn, defaultTtlMs: 30_000 });
  const apiClient = new MockRecordsApi({
    seedRecords: [
      {
        externalId: 'CNT-2026-002',
        remoteId: 'REC-EXISTING-9002',
        descriptionXml: 'Acme Corp &amp; Partners — Prior commit before timeout',
        amount: 4250.0,
        currency: 'EUR',
      },
    ],
  });

  // Script a 429 rate-limit storm on CNT-2026-003 (two 429s with Retry-After, then 201).
  apiClient.enqueuePostResponse('CNT-2026-003', {
    status: 429,
    headers: { 'retry-after': '2' },
    body: { code: 'RATE_LIMITED', message: 'Burst limit exceeded' },
  });
  apiClient.enqueuePostResponse('CNT-2026-003', {
    status: 429,
    headers: { 'retry-after': '4' },
    body: { code: 'RATE_LIMITED', message: 'Still cooling down' },
  });

  // Script a transient 503 outage on CNT-2026-004 (recovers on next attempt).
  apiClient.enqueuePostResponse('CNT-2026-004', {
    status: 503,
    body: { code: 'UPSTREAM_UNAVAILABLE', message: 'Gateway maintenance window' },
  });

  const syntheticBatch = [
    {
      externalId: 'CNT-2026-001',
      description: 'Acme Corp Q2 Software Maintenance — Standard Invoice',
      amount: 12000.0,
      currency: 'EUR',
    },
    {
      externalId: 'CNT-2026-002',
      description: 'Acme Corp & Partners — Duplicate retry after prior timeout',
      amount: 4250.0,
      currency: 'EUR',
    },
    {
      externalId: 'CNT-2026-003',
      description: 'Acme Corp Cloud Capacity — 429 Rate Limit Storm Recovery',
      amount: 8900.5,
      currency: 'EUR',
    },
    {
      externalId: 'CNT-2026-004',
      description: 'Acme Corp Support Retainer — Transient 503 Backoff Recovery',
      amount: 3100.0,
      currency: 'EUR',
    },
    {
      externalId: 'CNT-2026-005',
      description:
        'Acme Corp Sp. z o.o. — Załącznik & faktura <PILNE> "zażółć gęślą jaźń" ąćęłńóśźżĄĆĘŁŃÓŚŹŻ: rozliczenie usług doradczych i licencyjnych Q2/2026 €15000',
      amount: 15000.0,
      currency: 'PLN',
    },
  ];

  const engine = new IdempotentSyncEngine({
    lockStore,
    apiClient,
    workerId: 'worker-acme-primary',
    lockTtlMs: 30_000,
    maxRetries: 4,
    baseBackoffMs: 500,
    nowFn,
    sleepFn,
  });

  const summary = await engine.syncBatch(syntheticBatch);

  // Demonstrate split-brain fencing protection on CNT-2026-006:
  // Worker A acquires fence #6, stalls during a 429 beyond TTL; Worker B takes over with fence #7.
  const staleScenarioApi = new MockRecordsApi();
  const staleLockStore = new TransactionalLockStore({ nowFn, defaultTtlMs: 1_000 });

  const workerB = new IdempotentSyncEngine({
    lockStore: staleLockStore,
    apiClient: staleScenarioApi,
    workerId: 'worker-acme-failover',
    lockTtlMs: 30_000,
    nowFn,
    sleepFn,
  });

  staleScenarioApi.enqueuePostResponse('CNT-2026-006', {
    status: 429,
    headers: { 'retry-after': '5' },
    body: { code: 'RATE_LIMITED' },
  });

  let failoverResult = null;
  const workerA = new IdempotentSyncEngine({
    lockStore: staleLockStore,
    apiClient: staleScenarioApi,
    workerId: 'worker-acme-stalled',
    lockTtlMs: 1_000,
    nowFn,
    sleepFn: async (ms) => {
      // Simulate worker A pausing past its 1s TTL while worker B takes over cleanly.
      virtualClockMs += ms;
      failoverResult = await workerB.syncOne({
        externalId: 'CNT-2026-006',
        description: 'Acme Corp — Failover Worker Commit',
        amount: 777.0,
        currency: 'EUR',
      });
    },
  });

  const staleResult = await workerA.syncOne({
    externalId: 'CNT-2026-006',
    description: 'Acme Corp — Stalled Worker Attempt',
    amount: 777.0,
    currency: 'EUR',
  });

  // Validate every persisted XML field satisfies <=140 chars and <=140 UTF-8 bytes.
  const allStored = [...apiClient.getStoredRecords(), ...staleScenarioApi.getStoredRecords()];
  const invariantFailures = allStored.filter(
    (rec) => !verifyXmlUtf8Invariants(rec.descriptionXml, { maxChars: 140, maxBytes: 140 }).ok,
  );

  return {
    summary,
    staleResult,
    failoverResult,
    invariantFailuresCount: invariantFailures.length,
    totalStuckLocks: lockStore.getActiveLocks().length + staleLockStore.getActiveLocks().length,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const report = await runDemo();
  console.log('=== Acme Corp Idempotent 1-by-1 API Sync & UTF-8 Guard Demo ===');
  console.log('Target endpoint: https://api.example.invalid/v1/records (deterministic local mock)\n');

  for (const r of report.summary.results) {
    console.log(
      `[${r.externalId}] outcome=${r.outcome} fence=${r.fencingToken} remoteId=${r.remoteId} retries=${r.retries} backoffMs=${r.totalBackoffMs} bytes=${r.byteLength ?? '-'} chars=${r.charLength ?? '-'} truncated=${r.truncated}`,
    );
    if (r.truncated) {
      console.log(`   guardedXml: ${r.guardedXml}`);
    }
  }

  console.log('\n--- Fencing Token Split-Brain Protection Demo (CNT-2026-006) ---');
  console.log(
    `[CNT-2026-006] failoverWorker outcome=${report.failoverResult.outcome} fence=${report.failoverResult.fencingToken} remoteId=${report.failoverResult.remoteId}`,
  );
  console.log(
    `[CNT-2026-006] stalledWorker  outcome=${report.staleResult.outcome} fence=${report.staleResult.fencingToken} reason=${report.staleResult.errorCode}`,
  );

  console.log('\n--- Batch Summary ---');
  console.log(
    JSON.stringify(
      {
        processed: report.summary.processed,
        created: report.summary.created,
        reconciledDuplicates: report.summary.reconciled,
        failed: report.summary.failed,
        totalRetries: report.summary.totalRetries,
        totalBackoffMs: report.summary.totalBackoffMs,
        xmlUtf8InvariantFailures: report.invariantFailuresCount,
        stuckLocks: report.totalStuckLocks,
      },
      null,
      2,
    ),
  );

  if (
    report.summary.failed !== 0 ||
    report.totalStuckLocks !== 0 ||
    report.invariantFailuresCount !== 0 ||
    report.staleResult.outcome !== 'REJECTED_STALE_FENCE' ||
    report.failoverResult.outcome !== 'SYNCED_CREATED'
  ) {
    process.exitCode = 1;
  }
}
