# Round 11: Ownership Synchronization and HTTPS Production Verification

Report date: 2026-12-19

## 1. Executive Summary

Round 11 adds bounded ownership event polling, canonical block-hash tracking, persisted synchronization state, ownership reconciliation, and ownership-policy integration.

Executed and passed:

- 28 Hardhat tests.
- 22 backend tests.
- 1 PostgreSQL integration test skipped.
- 6 Angular unit tests.
- Backend TypeScript check.
- Angular production build.
- Local Hardhat ownership event poller probe.
- Backend/frontend/root production dependency audits.

Not verified:

- Real PostgreSQL integration.
- Real Docker/PostgreSQL migration.
- Real blockchain reorganization.
- Real HTTPS reverse proxy.
- PostgreSQL TLS certificate validation.
- HTTPS RPC certificate validation.
- Multi-instance session and sync behavior.

Final verdict:

**NOT VERIFIED — SIGNIFICANT TESTING GAPS**

## 2. Ownership Reconciliation

The backend verifies current ownership with:

- `PropertyProof.currentOwner(propertyId)`
- Trusted contract address.
- Chain ID.
- Runtime bytecode hash.

Implementation:

- [server.ts](backend/server.ts):562-579
- [server.ts](backend/server.ts):609-628

The reconciliation endpoint is administrator-only:

- `POST /api/admin/ownership/reconcile`
- [server.ts](backend/server.ts):1077

RPC failure or missing contract identity returns null/503 and document current-owner access fails closed.

## 3. Ownership Event Listener

A bounded ownership event poller was added:

- [server.ts](backend/server.ts):637
- Uses `OwnershipTransferred` ABI event.
- Uses configured starting block and bounded range.
- Applies confirmation depth.
- Checks canonical block hashes.
- Persists last block and canonical hash.
- Records per-property ownership state.
- Persists event deduplication inputs in PostgreSQL schema.

Synchronization state:

- [001_round5_postgres.sql](backend/migrations/001_round5_postgres.sql):89
- JSON state file: `backend/data/ownership-sync.json`

Duplicate events are deduplicated by transaction hash and log index.

## 4. Reorganization Handling

The poller compares stored canonical block hashes with RPC block hashes.

When a mismatch is detected:

- Reorganization is reported.
- The last processed block is rolled back.
- The canonical block hash is cleared.
- Processing stops and waits for the next reconciliation/sync run.

The implementation does not yet:

- Persist every processed block hash in PostgreSQL.
- Remove orphaned events from `property_ownership`.
- Restart or rollback an already-applied property owner based on actual reorg history.
- Reconcile all affected properties after a reorg.

These remain production blockers.

## 5. Ownership Authorization Integration

Document authorization now evaluates:

- Uploader: allowed.
- Current owner: allowed.
- Previous owner: denied unless otherwise authorized.
- Active lawyer assignment: allowed only for matching property/application.
- Revoked assignment: denied.
- Administrator: allowed and audited.

Implementation:

- [server.ts](backend/server.ts):629
- [server.ts](backend/server.ts):860

Unit evidence:

- Previous owner denied.
- Current owner allowed.
- Uploader allowed.
- Assigned lawyer allowed.
- Administrator allowed.

Test:

- [security.test.ts](backend/test/security.test.ts):414

Real ownership transfer, RPC outage, and reorganization tests remain unexecuted.

## 6. HTTPS Reverse-Proxy Configuration

Production startup requires:

- `TLS_TERMINATION=reverse-proxy`
- HTTPS `PUBLIC_API_URL`
- HTTPS `PUBLIC_FILE_ORIGIN`
- Explicit CORS allowlist
- No wildcard CORS

Implementation:

- [server.ts](backend/server.ts):44

Nginx examples:

- [property-proof.conf](deploy/nginx/property-proof.conf)
- [backend.conf](deploy/nginx/backend.conf)

No real nginx, certificate, HTTPS browser, or direct-listener test was executed.

## 7. PostgreSQL TLS and RPC Validation

PostgreSQL:

- Production TLS required.
- Certificate verification required.
- `rejectUnauthorized=false` is rejected.

RPC:

- Production HTTPS RPC required.
- HTTP and malformed RPC rejected.
- Chain and runtime identity validation remains active.

Implementation:

- [server.ts](backend/server.ts):38
- [server.ts](backend/server.ts):44

No real PostgreSQL or HTTPS RPC certificate was tested.

## 8. Security Configuration Checks

Production startup rejects:

- Missing database URL.
- Missing trusted contract address/hash.
- Missing HTTP public file/API URL.
- Missing CORS allowlist.
- Wildcard CORS.
- Missing reverse-proxy TLS mode.
- Plaintext PostgreSQL settings.
- HTTP RPC.

## 9. Complete Modified File List

- [backend/server.ts](backend/server.ts)
- [backend/test/security.test.ts](backend/test/security.test.ts)
- [backend/test/postgres.integration.test.ts](backend/test/postgres.integration.test.ts)
- [backend/migrations/001_round5_postgres.sql](backend/migrations/001_round5_postgres.sql)
- [backend/scripts/inventory_documents.ts](backend/scripts/inventory_documents.ts)
- [docker-compose.integration.yml](docker-compose.integration.yml)
- [deploy/nginx/property-proof.conf](deploy/nginx/property-proof.conf)
- [deploy/nginx/backend.conf](deploy/nginx/backend.conf)
- [SECURITY-REVIEW.md](SECURITY-REVIEW.md)

## 10. Test Results

Executed:

- Hardhat: 28 passed.
- Backend: 22 passed, 1 PostgreSQL integration test skipped.
- Angular: 6 passed.
- Backend TypeScript: passed.
- Angular production build: passed.
- Ownership event poller local Hardhat probe: no events in current block window.
- Backend production audit: 0 vulnerabilities.
- Frontend production audit: 0 vulnerabilities.
- Root production audit: 0 vulnerabilities.

Not executed:

- Real PostgreSQL integration.
- Real Docker Compose.
- Reorganization test against a real chain.
- Multi-instance session test.
- Real HTTPS reverse proxy.
- PostgreSQL TLS certificate test.
- HTTPS RPC certificate test.

## 11. Remaining Production Blockers

1. Real PostgreSQL migration and session testing.
2. Real reorganization and orphan-event recovery.
3. Full persisted block-hash map in PostgreSQL.
4. Idempotent ownership event transaction processing.
5. Real multi-instance sync.
6. HTTPS reverse proxy and certificate verification.
7. PostgreSQL TLS and HTTPS RPC certificate verification.
8. Independent external security review.
