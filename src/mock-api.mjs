/**
 * Deterministic in-process mock OpenAPI client/server targeting synthetic
 * endpoint `https://api.example.invalid/v1/records`.
 *
 * Simulates realistic enterprise API behaviors with zero network I/O:
 * - `201 Created`: persists record with canonical remote ID and fencing token.
 * - `409 Conflict`: duplicate submission returning existing conflict metadata
 *   so callers must reconcile via `GET /v1/records?externalId=...`.
 * - `412 Precondition Failed`: server-side fencing token rejection when a stale
 *   worker attempts to write behind a higher fencing token.
 * - `422 Unprocessable Entity`: strict UTF-8 <=140-byte & XML/XSD validation.
 * - `429 Too Many Requests`: scripted rate-limit responses with `Retry-After`.
 * - `503 Service Unavailable`: scripted transient upstream outages.
 */

import { verifyXmlUtf8Invariants } from './utf8-xml-guard.mjs';

export const DEFAULT_API_BASE_URL = 'https://api.example.invalid/v1/records';

export class MockRecordsApi {
  /**
   * @param {{
   *   baseUrl?: string,
   *   enforceXmlUtf8Limits?: boolean,
   *   maxChars?: number,
   *   maxBytes?: number,
   *   enforceServerFencing?: boolean,
   *   seedRecords?: Array<{ externalId: string, remoteId?: string, descriptionXml: string, amount?: number, currency?: string }>
   * }} [options]
   */
  constructor(options = {}) {
    this.baseUrl = options.baseUrl ?? DEFAULT_API_BASE_URL;
    this.enforceXmlUtf8Limits = options.enforceXmlUtf8Limits ?? true;
    this.maxChars = options.maxChars ?? 140;
    this.maxBytes = options.maxBytes ?? 140;
    this.enforceServerFencing = options.enforceServerFencing ?? true;

    this.nextRemoteSeq = 1000;
    this.nextRequestSeq = 1;

    /** @type {Map<string, { id: string, externalId: string, descriptionXml: string, amount: number, currency: string, fencingToken: number, idempotencyKey: string, status: string }>} */
    this.recordsByExternalId = new Map();

    /** @type {Map<string, number>} */
    this.highestSeenFence = new Map();

    /**
     * Queue of scripted HTTP responses per externalId (or '*' wildcard).
     * @type {Map<string, Array<{ status: number, headers?: Record<string, string>, body?: Record<string, unknown>, onTrigger?: () => void }>>}
     */
    this.scriptedResponses = new Map();

    /**
     * Scripted GET lookup overrides per externalId.
     * @type {Map<string, Array<{ status: number, body?: Record<string, unknown> }>>}
     */
    this.scriptedLookupResponses = new Map();

    /** @type {Array<{ requestId: string, method: string, url: string, externalId: string, status: number, headers: Record<string, string>, responseHeaders: Record<string, string> }>} */
    this.requestLog = [];

    if (Array.isArray(options.seedRecords)) {
      for (const seed of options.seedRecords) {
        const remoteId = seed.remoteId ?? `REC-SEED-${++this.nextRemoteSeq}`;
        this.recordsByExternalId.set(seed.externalId, {
          id: remoteId,
          externalId: seed.externalId,
          descriptionXml: seed.descriptionXml,
          amount: seed.amount ?? 0,
          currency: seed.currency ?? 'EUR',
          fencingToken: 0,
          idempotencyKey: `seeded-${seed.externalId}`,
          status: 'ACCEPTED',
        });
      }
    }
  }

  /**
   * Enqueue a deterministic response for the next POST matching `externalId` (or `'*'`).
   * @param {string} externalId
   * @param {{ status: number, headers?: Record<string, string>, body?: Record<string, unknown>, onTrigger?: () => void }} response
   */
  enqueuePostResponse(externalId, response) {
    const queue = this.scriptedResponses.get(externalId) ?? [];
    queue.push(response);
    this.scriptedResponses.set(externalId, queue);
  }

  /**
   * Enqueue a deterministic response for the next GET lookup matching `externalId`.
   * @param {string} externalId
   * @param {{ status: number, body?: Record<string, unknown> }} response
   */
  enqueueLookupResponse(externalId, response) {
    const queue = this.scriptedLookupResponses.get(externalId) ?? [];
    queue.push(response);
    this.scriptedLookupResponses.set(externalId, queue);
  }

  #dequeueScripted(map, key) {
    const specific = map.get(key);
    if (specific && specific.length > 0) {
      return specific.shift();
    }
    const wildcard = map.get('*');
    if (wildcard && wildcard.length > 0) {
      return wildcard.shift();
    }
    return null;
  }

  #recordLog(method, url, externalId, reqHeaders, status, resHeaders) {
    const requestId = `req-${String(this.nextRequestSeq++).padStart(4, '0')}`;
    this.requestLog.push({
      requestId,
      method,
      url,
      externalId,
      status,
      headers: { ...reqHeaders },
      responseHeaders: { ...resHeaders, 'x-request-id': requestId },
    });
    return requestId;
  }

  /**
   * Simulate `POST https://api.example.invalid/v1/records`.
   * @param {{
   *   externalId: string,
   *   descriptionXml: string,
   *   amount?: number,
   *   currency?: string
   * }} payload
   * @param {Record<string, string>} [headers]
   */
  async postRecord(payload, headers = {}) {
    const normalizedHeaders = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    const externalId = payload?.externalId ?? 'UNKNOWN';
    const fencingToken = Number(normalizedHeaders['x-fencing-token'] ?? 0);
    const idempotencyKey = normalizedHeaders['idempotency-key'] ?? '';

    const scripted = this.#dequeueScripted(this.scriptedResponses, externalId);
    if (scripted) {
      if (typeof scripted.onTrigger === 'function') {
        scripted.onTrigger();
      }
      const resHeaders = { ...(scripted.headers ?? {}) };
      const requestId = this.#recordLog(
        'POST',
        this.baseUrl,
        externalId,
        normalizedHeaders,
        scripted.status,
        resHeaders,
      );
      return {
        status: scripted.status,
        headers: { ...resHeaders, 'x-request-id': requestId },
        body: scripted.body ?? { error: `SCRIPTED_${scripted.status}` },
      };
    }

    if (!externalId || externalId === 'UNKNOWN' || !idempotencyKey) {
      const requestId = this.#recordLog('POST', this.baseUrl, externalId, normalizedHeaders, 400, {});
      return {
        status: 400,
        headers: { 'x-request-id': requestId },
        body: {
          code: 'BAD_REQUEST',
          message: 'externalId and Idempotency-Key header are required',
        },
      };
    }

    // Server-side fencing check rejects delayed writes carrying an older fencing token.
    if (this.enforceServerFencing && Number.isFinite(fencingToken) && fencingToken > 0) {
      const previousFence = this.highestSeenFence.get(externalId) ?? 0;
      if (fencingToken < previousFence) {
        const requestId = this.#recordLog('POST', this.baseUrl, externalId, normalizedHeaders, 412, {});
        return {
          status: 412,
          headers: { 'x-request-id': requestId },
          body: {
            code: 'STALE_FENCING_TOKEN',
            message: `Rejected stale fencing token ${fencingToken}; server watermark is ${previousFence}`,
            serverWatermark: previousFence,
          },
        };
      }
      this.highestSeenFence.set(externalId, fencingToken);
    }

    // Strict UTF-8 140-byte & XML/XSD validation (mirrors strict banking/ERP gateways).
    if (this.enforceXmlUtf8Limits) {
      const check = verifyXmlUtf8Invariants(payload.descriptionXml, {
        maxChars: this.maxChars,
        maxBytes: this.maxBytes,
      });
      if (!check.ok) {
        const requestId = this.#recordLog('POST', this.baseUrl, externalId, normalizedHeaders, 422, {});
        return {
          status: 422,
          headers: { 'x-request-id': requestId },
          body: {
            code: 'XSD_UTF8_CONSTRAINT_VIOLATION',
            message: 'Payload failed XML/UTF-8 boundary validation',
            violations: check.violations,
            charLength: check.charLength,
            byteLength: check.byteLength,
          },
        };
      }
    }

    // Duplicate detection -> 409 Conflict requiring explicit reconciliation.
    const existing = this.recordsByExternalId.get(externalId);
    if (existing) {
      const requestId = this.#recordLog('POST', this.baseUrl, externalId, normalizedHeaders, 409, {});
      return {
        status: 409,
        headers: { 'x-request-id': requestId },
        body: {
          code: 'ALREADY_EXISTS',
          message: `Record with externalId ${externalId} already exists`,
          externalId,
          existingId: existing.id,
        },
      };
    }

    // Create canonical record -> 201 Created.
    const remoteId = `REC-${++this.nextRemoteSeq}`;
    const created = {
      id: remoteId,
      externalId,
      descriptionXml: payload.descriptionXml,
      amount: payload.amount ?? 0,
      currency: payload.currency ?? 'EUR',
      fencingToken,
      idempotencyKey,
      status: 'ACCEPTED',
    };
    this.recordsByExternalId.set(externalId, created);

    const requestId = this.#recordLog('POST', this.baseUrl, externalId, normalizedHeaders, 201, {});
    return {
      status: 201,
      headers: { 'x-request-id': requestId },
      body: { ...created },
    };
  }

  /**
   * Simulate `GET https://api.example.invalid/v1/records?externalId=<id>` for 409 reconciliation.
   * @param {string} externalId
   * @param {Record<string, string>} [headers]
   */
  async getRecordByExternalId(externalId, headers = {}) {
    const normalizedHeaders = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    const url = `${this.baseUrl}?externalId=${encodeURIComponent(externalId)}`;

    const scripted = this.#dequeueScripted(this.scriptedLookupResponses, externalId);
    if (scripted) {
      const requestId = this.#recordLog('GET', url, externalId, normalizedHeaders, scripted.status, {});
      return {
        status: scripted.status,
        headers: { 'x-request-id': requestId },
        body: scripted.body ?? { error: `SCRIPTED_${scripted.status}` },
      };
    }

    const existing = this.recordsByExternalId.get(externalId);
    if (!existing) {
      const requestId = this.#recordLog('GET', url, externalId, normalizedHeaders, 404, {});
      return {
        status: 404,
        headers: { 'x-request-id': requestId },
        body: { code: 'NOT_FOUND', externalId },
      };
    }

    const requestId = this.#recordLog('GET', url, externalId, normalizedHeaders, 200, {});
    return {
      status: 200,
      headers: { 'x-request-id': requestId },
      body: { ...existing },
    };
  }

  getRequestLog() {
    return this.requestLog.map((entry) => ({ ...entry }));
  }

  getStoredRecords() {
    return Array.from(this.recordsByExternalId.values()).map((r) => ({ ...r }));
  }
}
