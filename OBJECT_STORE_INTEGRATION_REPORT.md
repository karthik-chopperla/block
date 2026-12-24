# PR 3 Real Object Store Integration Report

## Result

The real S3-compatible Object Store integration suite passed against a local MinIO service. The production S3 adapter, authenticated Express document routes, and PostgreSQL metadata persistence were exercised together.

- **MinIO integration:** 5 passed, 0 failed, 0 skipped.
- **MinIO version:** `RELEASE.2026-12-21T00-09-29Z` (`cgr.dev/chainguard/minio`, pinned digest `sha256:c993248207127cc1e7d551822093bfc1c23b11b23fa27dea9b97544de95571b7`).
- **Endpoint:** `https://127.0.0.1:9443`, published only on loopback.
- **Bucket:** `property-proof-object-store-test`.
- **PostgreSQL:** local PostgreSQL 17.12 at `127.0.0.1:5433/propertyproof_test`; every run used a generated schema that was dropped after completion.
- **Test container:** `property-proof-minio-integration-d9d721a8`.
- **Test-only volume:** `property-proof-minio-integration-d9d721a8-data`.

The test bucket and MinIO container were left in place. The run started with zero `documents/` objects and verified the same baseline after deleting only keys created by that run. No PostgreSQL container, schema, or volume outside the generated test schema was modified.

## Service setup and test command

The MinIO TLS certificate was generated locally with the pinned `alpine/openssl:3.5.0` image. It is a short-lived self-signed certificate with `IP:127.0.0.1` SAN and was trusted only for the test process through `NODE_EXTRA_CA_CERTS`; TLS verification remained enabled. MinIO used randomly generated test-only credentials stored outside the repository.

The service image was pinned by digest and started with its own named data volume after MinIO reported that the container overlay filesystem did not support its required atomic rename. The final container publishes only `127.0.0.1:9443->9000`. No existing container or volume was reused.

The independent test command is:

```powershell
$cfg = Get-Content (Join-Path $env:TEMP 'pp-minio-d9d721a8\settings.json') -Raw | ConvertFrom-Json
$env:OBJECT_STORE_TEST_CONFIRMATION = 'LOCAL_MINIO_OBJECT_STORE_TEST_ONLY'
$env:OBJECT_STORE_TEST_ENDPOINT = $cfg.endpoint
$env:OBJECT_STORE_TEST_BUCKET = $cfg.bucket
$env:OBJECT_STORE_TEST_ACCESS_KEY = $cfg.accessKey
$env:OBJECT_STORE_TEST_SECRET_KEY = $cfg.secretKey
$env:OBJECT_STORE_TEST_CA_FILE = Join-Path $env:TEMP 'pp-minio-d9d721a8\public.crt'
$env:NODE_EXTRA_CA_CERTS = [IO.Path]::GetFullPath($env:OBJECT_STORE_TEST_CA_FILE)
$env:POSTGRES_TEST_DATABASE_URL = 'postgresql://propertyproof_test:<local-test-password>@127.0.0.1:5433/propertyproof_test'
Remove-Item Env:DATABASE_URL,Env:COMPOSER_DB_URL,Env:PUBLIC_API_URL,Env:PUBLIC_FILE_ORIGIN,Env:AWS_ACCESS_KEY_ID,Env:AWS_SECRET_ACCESS_KEY,Env:AWS_ENDPOINT_URL -ErrorAction SilentlyContinue
npm.cmd --prefix backend run test:object-store
```

The runner refuses any storage endpoint except `https://127.0.0.1:9443`, any bucket except the dedicated name above, missing explicit test confirmation, non-`pp_test_` credentials, disabled TLS validation, absent local CA trust, a set `DATABASE_URL`, external service configuration, or any database target except `127.0.0.1:5433/propertyproof_test`. It verifies PostgreSQL identity/version and the bucket before the suite, creates a uniquely named schema, and removes only that schema. It creates the dedicated bucket only if absent and never deletes the bucket.

## Cases executed against MinIO

The tests use `createS3DocumentObjectStore` from `backend/document-object-store.ts` with the actual AWS SDK S3 client. They do not substitute a storage adapter.

1. Put and Get PDF bytes; compare exact retrieved bytes and SHA-256; repeat retrieval; inspect real `HeadObject` content type and size; list the object; delete it and verify a second object is unaffected.
2. Verify missing objects return `null`; verify Put and Get errors propagate from an unavailable loopback endpoint.
3. Verify MinIO rejects an overlong object key and accepts a subsequent valid-key retry.
4. Verify actual duplicate-key semantics: S3 `PutObject` replaces the existing value, while listing contains one key. Application uploads use random UUID keys and PostgreSQL duplicate-scope protection; the adapter itself does not provide conditional no-overwrite semantics.
5. Upload a generated valid PDF through the authenticated Express route. Verify actual PostgreSQL metadata, MinIO content type, listing, authenticated download bytes, SHA-256 integrity, and local integrity status. The document has no property association; its blockchain result is `not_applicable`/`not_checked`, not an on-chain verification claim.
6. Reject another authenticated wallet's document retrieval.
7. Archive the document, verify its PostgreSQL lifecycle audit, and confirm the real stored bytes remain retrievable.
8. Replace a stored object's bytes through the real S3 API and verify the Express route detects corruption, returns an error, and records `integrity_failed`.
9. Delete a stored object and verify retrieval reports missing storage and PostgreSQL records `missing`.
10. Exercise an upload against an unavailable loopback store, confirm a 503 and persisted cleanup work, restore the real MinIO adapter, and run administrator reconciliation to complete retryable cleanup. Verify no object remains.

The integration test captures the bucket's initial `documents/` key set and, in teardown, deletes only its tracked random keys. It then asserts that the key set matches the baseline. The test runner never removes objects, buckets, or other resources.

## Defect found and fixed

The first real Express/PostgreSQL upload found that `updateDocumentLifecycle` used the same PostgreSQL bind parameter as `varchar` assignment and text comparisons. PostgreSQL 17.12 rejected activation with SQLSTATE `42P08` (“inconsistent types deduced for parameter $2”), leaving stored bytes unconfirmed. The lifecycle update now explicitly casts the status parameter to `varchar` in the assignment and comparisons. The full route-level upload/retrieval/archive/recovery workflow passed after the fix.

The test-only `configureDocumentStorageForTests` hook now accepts a `null` metadata repository so integration tests can use the actual PostgreSQL repository while injecting only the real S3 adapter. This does not change production behavior.

## Regression results

| Validation | Result |
|---|---:|
| Real MinIO Object Store integration | **5 passed, 0 failed, 0 skipped** |
| Backend unit/acceptance suite | **64 passed, 7 skipped, 0 failed** |
| Real PostgreSQL integration suite | **6 passed, 0 skipped, 0 failed** |
| Backend typecheck and build | Passed |
| Repository TypeScript checks | Passed |
| Angular unit tests | **29 passed** |
| Angular production build | Passed; initial bundle is 677.67 kB against the 500 kB budget |
| Hardhat compile and tests | Compile passed; **29 passed** |
| `git diff --check` | Passed after final changes |

The seven backend skips are the previously documented database-gated cases and the separately configured on-chain lawyer-role test. The PostgreSQL-gated cases passed in the dedicated PostgreSQL run. No Composer Object Store credentials, external database, deployed chain, or production/preview service was used. Blockchain role verification remains a test double in the PostgreSQL workflow; the MinIO tests make no live-chain claim.

## Files changed in this phase

- `OBJECT_STORE_INTEGRATION_REPORT.md`
- `backend/package.json`
- `backend/scripts/run-object-store-integration-tests.js`
- `backend/server.ts`
- `backend/test/object-store.integration.ts`
