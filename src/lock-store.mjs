/**
 * Transactional in-memory fail-closed lock store with monotonically increasing
 * fencing tokens and stale-worker rejection.
 *
 * Design guarantees:
 * 1. Fail-closed: if the lock backend is degraded or faulted, acquisition throws
 *    `LOCK_STORE_UNAVAILABLE` rather than allowing unguarded API writes.
 * 2. Fencing tokens: every successful acquisition increments a strictly monotonic
 *    token and updates the per-record high-water mark. Any zombie/delayed worker
 *    presenting an older token is rejected on validation, commit, and release.
 * 3. Lease safety: expired leases can be safely taken over by a new worker with a
 *    higher fencing token; the previous worker can never release the new lease.
 */

export class LockError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'LockError';
    this.code = code;
    this.details = details;
  }
}

export class TransactionalLockStore {
  /**
   * @param {{ nowFn?: () => number, defaultTtlMs?: number }} [options]
   */
  constructor(options = {}) {
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.defaultTtlMs = options.defaultTtlMs ?? 30_000;

    if (!Number.isInteger(this.defaultTtlMs) || this.defaultTtlMs <= 0) {
      throw new RangeError('defaultTtlMs must be a positive integer');
    }

    /** @type {number} */
    this.nextFencingToken = 1;
    /** @type {boolean} */
    this.faultMode = false;

    /**
     * Active locks keyed by recordId.
     * @type {Map<string, { recordId: string, workerId: string, fencingToken: number, acquiredAt: number, expiresAt: number }>}
     */
    this.activeLocks = new Map();

    /**
     * Highest fencing token ever issued per recordId (survives release/expiry).
     * @type {Map<string, number>}
     */
    this.highestFenceByRecord = new Map();

    /**
     * Committed record outcomes guarded by fencing token.
     * @type {Map<string, { recordId: string, remoteId: string, status: string, fencingToken: number, workerId: string, committedAt: number, meta: Record<string, unknown> }>}
     */
    this.committedRecords = new Map();

    this.metrics = {
      acquired: 0,
      lockConflicts: 0,
      expiredTakeovers: 0,
      staleRejections: 0,
      failClosedBlocks: 0,
      committed: 0,
      released: 0,
    };
  }

  /**
   * Toggle simulated backend unavailability to verify fail-closed semantics.
   * @param {boolean} enabled
   */
  setFaultMode(enabled) {
    this.faultMode = Boolean(enabled);
  }

  #assertStoreHealthy(operation, recordId) {
    if (this.faultMode) {
      this.metrics.failClosedBlocks += 1;
      throw new LockError(
        'LOCK_STORE_UNAVAILABLE',
        `Fail-closed: lock store unavailable during ${operation} for record ${recordId}`,
        { operation, recordId },
      );
    }
  }

  /**
   * Acquire an exclusive fenced lease for `recordId`.
   * @param {string} recordId
   * @param {string} workerId
   * @param {number} [ttlMs]
   * @returns {{ recordId: string, workerId: string, fencingToken: number, acquiredAt: number, expiresAt: number }}
   */
  acquire(recordId, workerId, ttlMs = this.defaultTtlMs) {
    if (typeof recordId !== 'string' || recordId.trim() === '') {
      throw new TypeError('recordId must be a non-empty string');
    }
    if (typeof workerId !== 'string' || workerId.trim() === '') {
      throw new TypeError('workerId must be a non-empty string');
    }
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
      throw new RangeError('ttlMs must be a positive integer');
    }

    this.#assertStoreHealthy('acquire', recordId);

    const now = this.nowFn();
    const existing = this.activeLocks.get(recordId);

    if (existing) {
      if (existing.expiresAt > now) {
        this.metrics.lockConflicts += 1;
        throw new LockError(
          'LOCK_HELD',
          `Record ${recordId} is already locked by ${existing.workerId} (fence=${existing.fencingToken})`,
          {
            recordId,
            holderWorkerId: existing.workerId,
            holderFence: existing.fencingToken,
            expiresAt: existing.expiresAt,
          },
        );
      }
      // Prior lease expired: safe takeover with a strictly higher fencing token.
      this.metrics.expiredTakeovers += 1;
      this.activeLocks.delete(recordId);
    }

    const fencingToken = this.nextFencingToken++;
    const lease = {
      recordId,
      workerId,
      fencingToken,
      acquiredAt: now,
      expiresAt: now + ttlMs,
    };

    this.activeLocks.set(recordId, lease);
    this.highestFenceByRecord.set(recordId, fencingToken);
    this.metrics.acquired += 1;

    return { ...lease };
  }

  /**
   * Verify that the caller still holds an unexpired lease matching the latest fencing token.
   * @param {string} recordId
   * @param {number} fencingToken
   * @param {string} [workerId]
   */
  assertValidFence(recordId, fencingToken, workerId) {
    this.#assertStoreHealthy('assertValidFence', recordId);

    const now = this.nowFn();
    const highest = this.highestFenceByRecord.get(recordId) ?? 0;

    if (fencingToken < highest) {
      this.metrics.staleRejections += 1;
      throw new LockError(
        'STALE_FENCING_TOKEN',
        `Stale fencing token ${fencingToken} for record ${recordId} (latest=${highest})`,
        { recordId, fencingToken, latestFence: highest, workerId },
      );
    }

    const active = this.activeLocks.get(recordId);
    if (!active) {
      this.metrics.staleRejections += 1;
      throw new LockError(
        'LOCK_NOT_HELD',
        `No active lease held for record ${recordId} (fence=${fencingToken})`,
        { recordId, fencingToken, workerId },
      );
    }

    if (active.fencingToken !== fencingToken) {
      this.metrics.staleRejections += 1;
      throw new LockError(
        'STALE_FENCING_TOKEN',
        `Fencing token mismatch for record ${recordId}: got ${fencingToken}, active is ${active.fencingToken}`,
        { recordId, fencingToken, activeFence: active.fencingToken, workerId },
      );
    }

    if (workerId !== undefined && active.workerId !== workerId) {
      this.metrics.staleRejections += 1;
      throw new LockError(
        'LOCK_OWNER_MISMATCH',
        `Worker ${workerId} does not own active lease for record ${recordId}`,
        { recordId, fencingToken, workerId, ownerWorkerId: active.workerId },
      );
    }

    if (active.expiresAt <= now) {
      this.metrics.staleRejections += 1;
      throw new LockError(
        'LEASE_EXPIRED',
        `Lease expired for record ${recordId} (fence=${fencingToken}, expiredAt=${active.expiresAt}, now=${now})`,
        { recordId, fencingToken, expiredAt: active.expiresAt, now },
      );
    }

    return { ...active };
  }

  /**
   * Renew an active lease for a still-valid fencing token.
   * @param {string} recordId
   * @param {number} fencingToken
   * @param {string} workerId
   * @param {number} [ttlMs]
   */
  renew(recordId, fencingToken, workerId, ttlMs = this.defaultTtlMs) {
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
      throw new RangeError('ttlMs must be a positive integer');
    }
    this.assertValidFence(recordId, fencingToken, workerId);
    const active = this.activeLocks.get(recordId);
    active.expiresAt = this.nowFn() + ttlMs;
    return { ...active };
  }

  /**
   * Atomically verify the fencing token, persist the synced outcome, and release the lock.
   * @param {string} recordId
   * @param {number} fencingToken
   * @param {string} workerId
   * @param {{ remoteId: string, status: string, meta?: Record<string, unknown> }} outcome
   */
  commitAndRelease(recordId, fencingToken, workerId, outcome) {
    this.assertValidFence(recordId, fencingToken, workerId);

    const record = {
      recordId,
      remoteId: outcome.remoteId,
      status: outcome.status,
      fencingToken,
      workerId,
      committedAt: this.nowFn(),
      meta: outcome.meta ? { ...outcome.meta } : {},
    };

    this.committedRecords.set(recordId, record);
    this.activeLocks.delete(recordId);
    this.metrics.committed += 1;
    this.metrics.released += 1;

    return { ...record };
  }

  /**
   * Release a lock ONLY if the caller presents the exact active fencing token.
   * Stale workers return `{ released: false, reason }` and NEVER disturb a newer lease.
   * @param {string} recordId
   * @param {number} fencingToken
   * @param {string} [workerId]
   */
  release(recordId, fencingToken, workerId) {
    this.#assertStoreHealthy('release', recordId);

    const active = this.activeLocks.get(recordId);
    if (!active) {
      return { released: false, reason: 'NOT_HELD' };
    }

    if (active.fencingToken !== fencingToken) {
      this.metrics.staleRejections += 1;
      return {
        released: false,
        reason: 'STALE_FENCING_TOKEN',
        activeFence: active.fencingToken,
      };
    }

    if (workerId !== undefined && active.workerId !== workerId) {
      this.metrics.staleRejections += 1;
      return {
        released: false,
        reason: 'LOCK_OWNER_MISMATCH',
      };
    }

    this.activeLocks.delete(recordId);
    this.metrics.released += 1;
    return { released: true, reason: 'RELEASED' };
  }

  /**
   * Return currently unexpired locks (cleaning out expired ones for inspection).
   */
  getActiveLocks() {
    const now = this.nowFn();
    const list = [];
    for (const lease of this.activeLocks.values()) {
      if (lease.expiresAt > now) {
        list.push({ ...lease });
      }
    }
    return list;
  }

  /**
   * Return raw lock map size (including any uncollected expired entries).
   */
  getLockCount() {
    return this.activeLocks.size;
  }

  /**
   * @param {string} recordId
   */
  getCommittedRecord(recordId) {
    const rec = this.committedRecords.get(recordId);
    return rec ? { ...rec } : null;
  }

  /**
   * @param {string} recordId
   */
  getHighestFence(recordId) {
    return this.highestFenceByRecord.get(recordId) ?? 0;
  }

  getStats() {
    return {
      ...this.metrics,
      activeLockCount: this.getActiveLocks().length,
      rawLockCount: this.activeLocks.size,
      committedCount: this.committedRecords.size,
    };
  }
}
