/**
 * Transactional 1-by-1 OpenAPI Sync Engine.
 *
 * Orchestrates:
 * - Fail-closed locking with monotonic fencing tokens (`TransactionalLockStore`)
 * - Pre-flight UTF-8 140-byte & XML-safe truncation (`truncateUtf8XmlSafe`)
 * - Deterministic idempotency keys (`acme-sync-<externalId>`)
 * - Automatic HTTP 409 Conflict duplicate reconciliation (`GET ?externalId=...`)
 * - HTTP 429 `Retry-After` (delta-seconds or HTTP-date) & exponential backoff for 429/503
 * - Guaranteed `finally` lock release scoped by fencing token (zero stuck locks)
 */

import { LockError } from './lock-store.mjs';
import { truncateUtf8XmlSafe } from './utf8-xml-guard.mjs';

/**
 * Parse an HTTP `Retry-After` header into milliseconds.
 * Supports integer delta-seconds and RFC 9110 HTTP-date strings.
 *
 * @param {string | number | undefined} headerValue
 * @param {number} nowMs
 * @returns {number | null}
 */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue === undefined || headerValue === null || headerValue === '') {
    return null;
  }
  const raw = String(headerValue).trim();
  if (/^\d+$/.test(raw)) {
    return Number(raw) * 1000;
  }
  const parsedDate = Date.parse(raw);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return null;
}

export class IdempotentSyncEngine {
  /**
   * @param {{
   *   lockStore: import('./lock-store.mjs').TransactionalLockStore,
   *   apiClient: import('./mock-api.mjs').MockRecordsApi,
   *   workerId?: string,
   *   lockTtlMs?: number,
   *   maxRetries?: number,
   *   baseBackoffMs?: number,
   *   maxBackoffMs?: number,
   *   maxChars?: number,
   *   maxBytes?: number,
   *   nowFn?: () => number,
   *   sleepFn?: (ms: number) => Promise<void>
   * }} config
   */
  constructor(config) {
    if (!config?.lockStore) {
      throw new TypeError('lockStore is required');
    }
    if (!config?.apiClient) {
      throw new TypeError('apiClient is required');
    }

    this.lockStore = config.lockStore;
    this.apiClient = config.apiClient;
    this.workerId = config.workerId ?? 'worker-primary';
    this.lockTtlMs = config.lockTtlMs ?? 30_000;
    this.maxRetries = config.maxRetries ?? 3;
    this.baseBackoffMs = config.baseBackoffMs ?? 500;
    this.maxBackoffMs = config.maxBackoffMs ?? 30_000;
    this.maxChars = config.maxChars ?? 140;
    this.maxBytes = config.maxBytes ?? 140;
    this.nowFn = typeof config.nowFn === 'function' ? config.nowFn : () => Date.now();
    this.sleepFn =
      typeof config.sleepFn === 'function'
        ? config.sleepFn
        : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  }

  #computeBackoffMs(attempt, retryAfterHeader) {
    const headerMs = parseRetryAfterMs(retryAfterHeader, this.nowFn());
    if (headerMs !== null) {
      return Math.min(Math.max(headerMs, 0), this.maxBackoffMs);
    }
    // Deterministic exponential backoff without non-deterministic randomness.
    const exp = this.baseBackoffMs * 2 ** attempt;
    return Math.min(exp, this.maxBackoffMs);
  }

  /**
   * Process a single synthetic Acme Corp record transactionally.
   * @param {{ externalId: string, description: string, amount?: number, currency?: string }} record
   */
  async syncOne(record) {
    const recordId = record?.externalId;
    if (typeof recordId !== 'string' || recordId.trim() === '') {
      throw new TypeError('record.externalId must be a non-empty string');
    }

    let lease = null;
    let committed = false;
    let retries = 0;
    let totalBackoffMs = 0;

    // Step 1: Fail-closed lock acquisition.
    try {
      lease = this.lockStore.acquire(recordId, this.workerId, this.lockTtlMs);
    } catch (err) {
      if (err instanceof LockError && err.code === 'LOCK_HELD') {
        return {
          externalId: recordId,
          outcome: 'SKIPPED_LOCKED',
          fencingToken: null,
          remoteId: null,
          retries: 0,
          totalBackoffMs: 0,
          truncated: false,
          errorCode: err.code,
        };
      }
      if (err instanceof LockError && err.code === 'LOCK_STORE_UNAVAILABLE') {
        return {
          externalId: recordId,
          outcome: 'FAILED_FAIL_CLOSED',
          fencingToken: null,
          remoteId: null,
          retries: 0,
          totalBackoffMs: 0,
          truncated: false,
          errorCode: err.code,
        };
      }
      throw err;
    }

    try {
      // Step 2: UTF-8 140-byte & XML/XSD safe payload truncation before API dispatch.
      const guarded = truncateUtf8XmlSafe(record.description ?? '', {
        maxChars: this.maxChars,
        maxBytes: this.maxBytes,
      });

      const idempotencyKey = `acme-sync-${recordId}`;
      const headers = {
        'Idempotency-Key': idempotencyKey,
        'X-Fencing-Token': String(lease.fencingToken),
      };

      const payload = {
        externalId: recordId,
        descriptionXml: guarded.value,
        amount: record.amount ?? 0,
        currency: record.currency ?? 'EUR',
      };

      // Step 3: Idempotent dispatch with Retry-After / exponential backoff.
      for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
        // Re-validate fencing token before every outbound call (catches lease expiry/takeover).
        this.lockStore.assertValidFence(recordId, lease.fencingToken, this.workerId);

        const response = await this.apiClient.postRecord(payload, headers);

        if (response.status === 201) {
          const remoteId = response.body?.id;
          this.lockStore.commitAndRelease(recordId, lease.fencingToken, this.workerId, {
            remoteId,
            status: 'SYNCED_CREATED',
            meta: {
              byteLength: guarded.byteLength,
              charLength: guarded.charLength,
              truncated: guarded.truncated,
              retries,
            },
          });
          committed = true;
          return {
            externalId: recordId,
            outcome: 'SYNCED_CREATED',
            fencingToken: lease.fencingToken,
            remoteId,
            retries,
            totalBackoffMs,
            truncated: guarded.truncated,
            byteLength: guarded.byteLength,
            charLength: guarded.charLength,
            guardedXml: guarded.value,
          };
        }

        if (response.status === 409) {
          // Step 4: Automatic duplicate reconciliation via canonical GET lookup.
          this.lockStore.assertValidFence(recordId, lease.fencingToken, this.workerId);
          const lookup = await this.apiClient.getRecordByExternalId(recordId, {
            'X-Fencing-Token': String(lease.fencingToken),
          });

          if (lookup.status === 200 && lookup.body?.id) {
            this.lockStore.commitAndRelease(recordId, lease.fencingToken, this.workerId, {
              remoteId: lookup.body.id,
              status: 'RECONCILED_DUPLICATE',
              meta: {
                reconciledFromConflict: true,
                retries,
              },
            });
            committed = true;
            return {
              externalId: recordId,
              outcome: 'RECONCILED_DUPLICATE',
              fencingToken: lease.fencingToken,
              remoteId: lookup.body.id,
              retries,
              totalBackoffMs,
              truncated: guarded.truncated,
              byteLength: guarded.byteLength,
              charLength: guarded.charLength,
              guardedXml: guarded.value,
            };
          }

          return {
            externalId: recordId,
            outcome: 'FAILED_RECONCILIATION',
            fencingToken: lease.fencingToken,
            remoteId: null,
            retries,
            totalBackoffMs,
            truncated: guarded.truncated,
            errorCode: `RECONCILE_LOOKUP_${lookup.status}`,
          };
        }

        if (response.status === 412) {
          return {
            externalId: recordId,
            outcome: 'REJECTED_STALE_FENCE',
            fencingToken: lease.fencingToken,
            remoteId: null,
            retries,
            totalBackoffMs,
            truncated: guarded.truncated,
            errorCode: 'SERVER_STALE_FENCING_TOKEN',
          };
        }

        if (response.status === 429 || response.status === 503) {
          if (attempt >= this.maxRetries) {
            return {
              externalId: recordId,
              outcome: 'FAILED_RETRY_EXHAUSTED',
              fencingToken: lease.fencingToken,
              remoteId: null,
              retries,
              totalBackoffMs,
              truncated: guarded.truncated,
              errorCode: `HTTP_${response.status}_EXHAUSTED`,
            };
          }

          const waitMs = this.#computeBackoffMs(attempt, response.headers?.['retry-after']);
          retries += 1;
          totalBackoffMs += waitMs;
          await this.sleepFn(waitMs);
          continue;
        }

        // Non-retryable 4xx/5xx error: fail fast and let `finally` release the lock.
        return {
          externalId: recordId,
          outcome: 'FAILED_NON_RETRYABLE',
          fencingToken: lease.fencingToken,
          remoteId: null,
          retries,
          totalBackoffMs,
          truncated: guarded.truncated,
          errorCode: `HTTP_${response.status}`,
          errorBody: response.body,
        };
      }

      return {
        externalId: recordId,
        outcome: 'FAILED_RETRY_EXHAUSTED',
        fencingToken: lease.fencingToken,
        remoteId: null,
        retries,
        totalBackoffMs,
        truncated: guarded.truncated,
        errorCode: 'RETRY_LOOP_ENDED',
      };
    } catch (err) {
      if (
        err instanceof LockError &&
        (err.code === 'STALE_FENCING_TOKEN' ||
          err.code === 'LEASE_EXPIRED' ||
          err.code === 'LOCK_NOT_HELD' ||
          err.code === 'LOCK_OWNER_MISMATCH')
      ) {
        return {
          externalId: recordId,
          outcome: 'REJECTED_STALE_FENCE',
          fencingToken: lease.fencingToken,
          remoteId: null,
          retries,
          totalBackoffMs,
          truncated: false,
          errorCode: err.code,
        };
      }

      if (err instanceof LockError && err.code === 'LOCK_STORE_UNAVAILABLE') {
        return {
          externalId: recordId,
          outcome: 'FAILED_FAIL_CLOSED',
          fencingToken: lease.fencingToken,
          remoteId: null,
          retries,
          totalBackoffMs,
          truncated: false,
          errorCode: err.code,
        };
      }

      throw err;
    } finally {
      // Guaranteed lock hygiene: only release if not committed and token still matches.
      if (lease && !committed) {
        try {
          this.lockStore.release(recordId, lease.fencingToken, this.workerId);
        } catch {
          // If the lock store itself is in fault mode, the lease expires naturally by TTL.
        }
      }
    }
  }

  /**
   * Process a batch of records strictly 1-by-1 in order.
   * @param {Array<{ externalId: string, description: string, amount?: number, currency?: string }>} records
   */
  async syncBatch(records) {
    if (!Array.isArray(records)) {
      throw new TypeError('records must be an array');
    }

    const results = [];
    for (const record of records) {
      // Strict 1-by-1 transactional sequencing (never unthrottled Promise.all).
      const result = await this.syncOne(record);
      results.push(result);
    }

    const counts = {
      processed: results.length,
      created: 0,
      reconciled: 0,
      skippedLocked: 0,
      staleRejected: 0,
      failed: 0,
      totalRetries: 0,
      totalBackoffMs: 0,
    };

    for (const res of results) {
      counts.totalRetries += res.retries ?? 0;
      counts.totalBackoffMs += res.totalBackoffMs ?? 0;
      switch (res.outcome) {
        case 'SYNCED_CREATED':
          counts.created += 1;
          break;
        case 'RECONCILED_DUPLICATE':
          counts.reconciled += 1;
          break;
        case 'SKIPPED_LOCKED':
          counts.skippedLocked += 1;
          break;
        case 'REJECTED_STALE_FENCE':
          counts.staleRejected += 1;
          break;
        default:
          counts.failed += 1;
          break;
      }
    }

    return {
      ...counts,
      stuckLocks: this.lockStore.getActiveLocks().length,
      results,
    };
  }
}
