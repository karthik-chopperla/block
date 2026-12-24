# PR 3 PostgreSQL Integration Test Report

## Target and safety boundary

- Worktree: PR 3 repository worktree
- Branch: `prisma-cloud/setup-ampwpv6vj2gjas9x14tmg362`
- Database target accepted by the test runner: `127.0.0.1:5433/propertyproof_test`
- Server reported by PostgreSQL: `PostgreSQL 17.12 (Debian 17.12-1.pgdg13+1)`
- Existing integration-test environment variable: `POSTGRES_TEST_DATABASE_URL`
- The database was reached through the verified loopback endpoint; the Docker container name was not independently inspected.

The test runner rejects any URL that does not match the exact loopback host, port, and database above, and verifies the connected database name and server version before running tests. It creates a unique schema for each run, adds that schema to the test connection `search_path`, and drops only that newly created schema afterward. The application database's `public` schema, other schemas, containers, and volumes were not modified.

The migration directory contains one SQL migration: `backend/migrations/001_round5_postgres.sql`. There are no later SQL migrations or migration-version table in the current repository.

## Real PostgreSQL integration tests

Command run from the repository root in PowerShell:

```powershell
$env:POSTGRES_TEST_DATABASE_URL = 'postgresql://propertyproof_test:<local-test-password>@127.0.0.1:5433/propertyproof_test'
Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
npm.cmd --prefix backend run test:postgres
```

**Result: 6 passed, 0 failed, 0 skipped.** The run verified PostgreSQL 17.12 and removed its isolated test schema after completion.

Executed test files and coverage:

- `backend/test/migration.integration.test.ts` — migration on a fresh isolated schema; transactional rollback; reapplication and repeated execution; tables, indexes, foreign keys, selected required column types, uniqueness, FK enforcement, and transaction rollback.
- `backend/test/postgres.integration.test.ts` — PostgreSQL ownership reconciliation, repeated reconciliation, and event identity uniqueness.
- `backend/test/lawyer-workflow-postgres.test.ts` — duplicate concurrent lawyer reviews, review decision/audit persistence, assignment audit, and revocation persistence.
- `backend/test/property-document-postgres.test.ts` — two tests for property projection/revision/ownership rows, pending/confirmed/failed/reverted status persistence, event deduplication, competing reconciliation updates, rollback, document metadata/integrity/archive audit, cleanup queue state, and rollback on duplicate object key.
- `backend/test/workflows.integration.test.ts` — real Express-to-PostgreSQL wallet session, application submission, admin rejection/approval, role restoration, decision history, unauthorized request rejection, and concurrent competing decisions. Wallet signatures are real; the on-chain lawyer-role result is a deterministic test-only double.

The migration integration test rolled back a complete migration transaction, confirmed the schema was empty, applied the migration, and reapplied it successfully. It checked the current migration's named indexes/constraints and six foreign keys. These tests did not exercise an external migration orchestrator or a separate down-migration; none is present in the repository.

## Regression results

Commands and results:

| Validation | Command | Result |
|---|---|---|
| Backend unit and acceptance suite | `Set-Location backend; npm.cmd test` | **64 passed, 7 skipped, 0 failed** |
| Backend PostgreSQL suite | `npm.cmd --prefix backend run test:postgres` with the verified test URL | **6 passed, 0 skipped, 0 failed** |
| Backend typecheck and build | `npm.cmd --prefix backend run typecheck`; `npm.cmd --prefix backend run build` | Passed |
| Repository TypeScript checks | `npm.cmd run typecheck` | Passed |
| Angular unit tests | `npm.cmd --prefix frontend test -- --watch=false --browsers=ChromeHeadless` | **29 passed** |
| Angular production build | `npm.cmd --prefix frontend run build` | Passed; existing initial bundle budget warning (677.67 kB vs 500 kB) |
| Hardhat compile and tests | `npm.cmd run compile`; `npx.cmd hardhat test --no-compile` | **29 passed** |
| Diff whitespace validation | `git diff --check` | Passed |

The seven skips in the regular backend run are gated PostgreSQL tests (executed separately in the real PostgreSQL run) and an on-chain lawyer-role test requiring its dedicated RPC integration configuration.

## Failures found and disposition

- The first real migration-test attempt correctly exposed a fixture error: the test insert omitted the required lawyer application `status`. The fixture now inserts `pending`.
- The first Express/PostgreSQL workflow attempt exposed an assertion mismatch: the existing decision-history API returns an array, not `{ history: [...] }`. The test now asserts the actual API response shape.
- A TypeScript nullability error in the existing gated lawyer PostgreSQL test was fixed by asserting that the isolated URL is present inside the executed test.
- No production/application SQL or business-logic defect was identified by these runs; no runtime behavior or database constraints were weakened.

## Integration boundaries and remaining limitations

- **Real PostgreSQL:** migration and SQL persistence/constraint behavior described above were exercised against PostgreSQL 17.12.
- **Mocked integration dependencies:** Object Store operations remain mocked; the Express workflow's lawyer-role verifier is a deterministic test double. No Composer Object Store credentials or service were used.
- **Local blockchain:** Hardhat executed the contract acceptance tests in its local test EVM. It did not verify a live deployed contract or the backend event synchronizer against live RPC.
- **Frontend/backend:** Angular unit tests use mocked API responses. No browser-driven end-to-end session against a running Express server was performed.
- **Not covered as a live system:** backend restart/RPC outage recovery, real Object Store failure/reconciliation, and a real chain reorganization were not exercised in this PostgreSQL testing phase.
- No production, preview, or external database, RPC, Object Store, or service was accessed.

## Files changed for this testing phase

- `POSTGRES_INTEGRATION_REPORT.md`
- `backend/package.json`
- `backend/scripts/run-postgres-integration-tests.js`
- `backend/test/postgres-test-config.ts`
- `backend/test/migration.integration.test.ts`
- `backend/test/postgres.integration.test.ts`
- `backend/test/lawyer-workflow-postgres.test.ts`
- `backend/test/property-document-postgres.test.ts`
- `backend/test/workflows.integration.test.ts`
- `backend/test/security.test.ts`
- `backend/server.ts` (test-only role-verifier and pool-shutdown hooks)

All changes remain uncommitted in the PR 3 worktree.
