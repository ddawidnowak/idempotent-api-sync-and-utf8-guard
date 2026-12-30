# Idempotent API Sync & UTF-8 XML Guard

A zero-dependency, clean-room enterprise integration reliability toolkit demonstrating three core production patterns on synthetic **Acme Corp** records (`https://api.example.invalid/v1/records`):

1. **Transactional 1-by-1 OpenAPI Sync Engine** (`src/sync-engine.mjs`, `src/lock-store.mjs`) with fail-closed locking, monotonic fencing tokens, stale-worker rejection, automatic `HTTP 409 Conflict` duplicate reconciliation, and `HTTP 429` `Retry-After` / exponential backoff recovery.
2. **UTF-8 140-Byte & XML/XSD Safe Truncation Guard** in both **Node.js ESM** (`src/utf8-xml-guard.mjs`) and **Oracle 19c PL/SQL** (`oracle/utf8_xml_guard.sql`), strictly guaranteeing `<= 140 chars` **and** `<= 140 UTF-8 bytes` *after* XML 1.0 entity escaping without ever splitting multi-byte UTF-8 sequences (such as Polish diacritics `ąćęłńóśźż`) or XML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`).
3. **Production-Hardened n8n Workflow Template & Verification Harnesses** (`workflows/idempotent-sync-template.json`, `tests/*.test.mjs`, `scripts/validate-suite.ps1`) with 50+ automated structural, runtime, and mutation tests.

---

## Problem Statement

Enterprise integrations connecting ERP databases to strict OpenAPI or ISO 20022 XML gateways rarely fail on the happy path. They fail at the seams:

- **Duplicate writes after timeouts:** A worker sends `POST /v1/records`, the upstream commits the record, and the response times out. On retry, naive pipelines fail permanently on `HTTP 409 Conflict` instead of reconciling the canonical remote ID.
- **Split-brain & stuck locks:** A worker holding a plain TTL mutex stalls during garbage collection or a `429` pause. A second worker takes over after lease expiry, and the first worker wakes up and overwrites fresh state or releases the second worker's lock.
- **Multi-byte UTF-8 & XML entity overflows:** Fixed-budget fields such as ISO 20022 `Max140Text` enforce both character and byte limits *after* XML serialization. Slicing 140 characters before escaping overflows 140 bytes when Polish diacritics (2 bytes each) or `&` (`&amp;`, 5 bytes) expand; slicing raw bytes with `SUBSTRB` or `Buffer.subarray` splits multi-byte characters into invalid UTF-8 (`U+FFFD`) or breaks XML entities (`&am`).

---

## Architecture & Sync Flow

```mermaid
sequenceDiagram
    autonumber
    participant W as Sync Worker (1-by-1)
    participant L as Fail-Closed Lock Store
    participant G as UTF-8 / XML Guard
    participant API as OpenAPI Gateway (api.example.invalid)

    W->>L: acquire(externalId, workerId, ttlMs)
    alt Lock store unavailable
        L-->>W: LOCK_STORE_UNAVAILABLE (fail closed)
        Note over W: Abort without calling API
    else Already locked by peer
        L-->>W: LOCK_HELD
        Note over W: Skip cleanly, proceed to next item
    else Acquired
        L-->>W: Lease { fencingToken: N }
        W->>G: truncateUtf8XmlSafe(description, 140 chars / 140 bytes)
        G-->>W: Escaped UTF-8 safe XML payload

        loop Retry on 429 / 503 (bounded by maxRetries)
            W->>L: assertValidFence(externalId, N)
            W->>API: POST /v1/records (Idempotency-Key, X-Fencing-Token: N)
            alt 201 Created
                API-->>W: 201 { id: REC-1001 }
                W->>L: commitAndRelease(externalId, N, REC-1001)
            else 409 Conflict (Duplicate)
                API-->>W: 409 { code: ALREADY_EXISTS }
                W->>L: assertValidFence(externalId, N)
                W->>API: GET /v1/records?externalId=...
                API-->>W: 200 { id: REC-EXISTING }
                W->>L: commitAndRelease(externalId, N, REC-EXISTING)
            else 429 Too Many Requests / 503
                API-->>W: 429 (Retry-After) or 503
                Note over W: Sleep Retry-After / exponential backoff
            else 412 Stale Fence or Non-Retryable 4xx
                API-->>W: 412 / 400 / 422
                W->>L: release(externalId, N) [no-op if N is stale]
            end
        end
    end
```

---

## Engineering Trade-Offs

| Decision | Chosen Pattern | Rejected Alternative | Trade-Off Rationale |
| :--- | :--- | :--- | :--- |
| **Batch execution** | Strict 1-by-1 transactional loop with per-record lock/release | Unthrottled `Promise.all` parallel fan-out | Trades peak burst throughput for predictable upstream rate-limit compliance, isolated failure blast radius, and zero partial-batch lock leaks. |
| **Concurrency control** | Monotonic fencing tokens checked locally and server-side (`X-Fencing-Token`) | Plain TTL lock without fencing | Adds one integer watermark check per write but eliminates zombie-worker split-brain overwrites after GC stalls or long `429` waits. |
| **Lock store outages** | Fail-closed (`LOCK_STORE_UNAVAILABLE` halts dispatch) | Fail-open ("proceed without lock") | Trades brief availability during lock-store incidents to prevent duplicate financial/contract submissions. |
| **UTF-8 XML truncation** | Code-point iteration checking `charLength` + `byteLength` *after* XML escaping | Raw `SUBSTRB` / byte slicing or escape-after-slice | Slightly higher per-field CPU cost in exchange for 100% valid UTF-8 and well-formed XML under strict 140-byte XSD schemas. |
| **n8n HTTP 409/429 handling** | `fullResponse + neverError` routed via named `Switch` rules + `fallbackOutput: "extra"`, combined with `retryOnFail` + `continueErrorOutput` for transport errors | Letting `409`/`429` throw unhandled node errors | Separates expected business/rate-limit states (`201`, `409`, `429`) from real transport outages while keeping every fallible node's error branch wired. |

---

## Repository Structure

```text
idempotent-api-sync-and-utf8-guard/
├── .github/workflows/ci.yml              # Node 22 CI: tests, workflow lint, demo, secret check, PowerShell harness
├── oracle/
│   └── utf8_xml_guard.sql                # Oracle 19c PL/SQL package, deterministic function & self-test block
├── scripts/
│   └── validate-suite.ps1                # Cross-platform PowerShell validation harness
├── src/
│   ├── demo.mjs                          # Runnable end-to-end synthetic Acme Corp CLI demo
│   ├── lock-store.mjs                    # Transactional fail-closed lock store with fencing tokens
│   ├── mock-api.mjs                      # Deterministic local OpenAPI mock (201/409/412/422/429/503)
│   ├── sync-engine.mjs                   # 1-by-1 transactional sync engine
│   └── utf8-xml-guard.mjs                # UTF-8 140-byte & XML/XSD-safe truncation module
├── tests/
│   ├── sync-engine.test.mjs              # Runtime, concurrency, fencing, 409/429/503 & mutation tests
│   ├── utf8-xml-guard.test.mjs           # Boundary, fuzz, mutation & Oracle PL/SQL static invariant tests
│   └── workflow-structure.test.mjs       # Structural & security assertions on the n8n workflow template
├── workflows/
│   └── idempotent-sync-template.json     # Clean-room n8n workflow template
├── LICENSE
└── package.json
```

---

## Quickstart

Requires **Node.js 22+** (zero external npm packages required).

```bash
# Run all unit, structural, boundary, fuzz, and mutation tests
npm test

# Lint and verify the n8n workflow JSON structure & credential hygiene
npm run lint:workflows

# Run the deterministic end-to-end Acme Corp sync demo (409 recovery, 429 storm, 503 retry, fencing rejection)
npm run demo
```

Optional cross-platform PowerShell validation harness (requires PowerShell 7+ / `pwsh`):

```powershell
pwsh -NoProfile -File scripts/validate-suite.ps1
```

---

## Oracle 19c PL/SQL Guard (`oracle/utf8_xml_guard.sql`)

When ERP queries generate XML remittance fields directly inside Oracle Database 19c (`AL32UTF8`), calling `SUBSTRB(text, 1, 140)` can split a 2-byte Polish character or 3-byte symbol mid-sequence, and calling `DBMS_XMLGEN.CONVERT` *after* slicing 140 characters overflows 140 bytes when `&`, `<`, `>`, `"`, or `'` expand into XML entities.

`oracle/utf8_xml_guard.sql` provides:
- `pkg_utf8_xml_guard.truncate_utf8_xml_safe(p_input, p_max_chars => 140, p_max_bytes => 140)`
- Standalone deterministic SQL wrapper `truncate_utf8_xml_safe(...)`
- An executable `SET SERVEROUTPUT ON` anonymous verification block asserting `LENGTH(v_out) <= 140`, `LENGTHB(v_out) <= 140`, zero unescaped XML delimiters, and zero split entities on Polish diacritics (`ąćęłńóśźż`) and `&<>` payloads.

```sql
-- Example SQL projection inside Oracle 19c (AL32UTF8)
SELECT
  contract_id,
  truncate_utf8_xml_safe(remittance_note, 140, 140) AS remittance_xml,
  LENGTH(truncate_utf8_xml_safe(remittance_note, 140, 140))  AS char_len,
  LENGTHB(truncate_utf8_xml_safe(remittance_note, 140, 140)) AS byte_len
FROM acme_pending_contracts;
```

---

## n8n Workflow Template (`workflows/idempotent-sync-template.json`)

The included n8n template implements the same 1-by-1 transactional architecture declaratively:

- **Zero hardcoded credentials:** Every HTTP Request node binds an `httpBearerAuth` credential reference (`Acme Records API (Bearer Auth)`) with explicit `10000ms` timeout and `retryOnFail` (`maxTries: 3`, `waitBetweenTries: 5000`).
- **Wired per-node error outputs:** Every fallible HTTP node sets `onError: "continueErrorOutput"` with `main[1]` routed to lock release or failure alerting.
- **Explicit Loop Over Items & Switch fallback:** Uses `batchSize: 1` with `main[0]` (done) feeding an `executeOnce: true` batch summary and `main[1]` (loop) closing cleanly via a 1-second pacing `Wait`. The response `Switch` names all branches (`Created (201)`, `Duplicate (409)`, `Rate limited (429)`) and wires `fallbackOutput: "extra"` (`Unexpected status`) so unmatched responses never silently drop.
- **Production checklist before activating:**
  1. Create an `httpBearerAuth` credential in the n8n UI and bind it to all HTTP Request nodes.
  2. Replace `https://api.example.invalid/v1/...` with your target staging/production base URL.
  3. Attach a published workflow containing an **Error Trigger** under **Workflow Settings → Error Workflow** to catch unhandled crashes or workflow-level timeouts.

---

## Clean-Room Disclaimer

This repository is an independent, clean-room architectural demonstration authored from first principles. All company names (`Acme Corp`), record identifiers (`CNT-2026-001`), API endpoints (`https://api.example.invalid/v1/records`), payloads, PL/SQL routines, and workflow templates are 100% synthetic and contain no proprietary, confidential, or employer-specific code, credentials, schemas, or data.
