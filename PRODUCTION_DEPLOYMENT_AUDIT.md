# Proof of Property Backend Production Deployment Audit

## Consolidated configuration table

Preview-group status is based on repository configuration and the previously observed preview log, not a live Prisma Console inspection. The earlier preview reported `paths.production=false`; no current Preview-group variable listing is available. `backend/.env.example` contains development placeholders, not evidence of deployed configuration.

| Variable or binding name | Required or optional | Exact expected format/value | Purpose | Where the value comes from | Already configured in Prisma Preview group? |
|---|---|---|---|---|---|
| `NODE_ENV` | **Required** | `production` | Enables production startup validations and prevents local JSON/directory initialization; also defaults listener host to `0.0.0.0`. | User-configured runtime variable. | **Not confirmed.** Prior preview reported production detection false; configure explicitly rather than relying on Composer signals. |
| `COMPOSER_DB_URL` | Optional signal only | Any non-empty value makes the local-storage guard treat runtime as production. It is **not** the app's `DATABASE_URL`. | Secondary filesystem guard signal only. Production validation still requires `NODE_ENV=production`. | Not declared in [`module.mjs`](module.mjs) or [`backend/service.mjs`](backend/service.mjs); availability is not guaranteed. | **Not confirmed.** Prior preview's production signal was false. Do not rely on it. |
| `DATABASE_URL` | **Required** | Valid PostgreSQL connection URI. Credentials must remain secret. | App metadata, sessions, lawyer applications, document assignments/access events, and startup SQL migration. | User-configured Preview secret or database binding. The Composer module does not declare an application PostgreSQL dependency. | **Not confirmed.** |
| `DATABASE_SSL` | **Required in production** | `true` | Enables PostgreSQL TLS in the `pg` pool. | User-configured runtime variable. | **Not confirmed.** |
| `DATABASE_SSL_REJECT_UNAUTHORIZED` | **Required in production** | `true` | Requires verified TLS certificates for PostgreSQL. | User-configured runtime variable. | **Not confirmed.** |
| `CHAIN_ID` | Required for correct on-chain operation | `11155111` (Sepolia). Code defaults to `31337`, but does not production-validate this setting. | Selects the expected chain for RPC calls and trust checks. | User-configured runtime variable. The checked-in deployed metadata is Sepolia, but backend chain configuration is separate. | **Not confirmed.** |
| `RPC_URL` | **Required for normal operation**; production requires HTTPS | HTTPS Sepolia RPC endpoint. The known public endpoint selected for deployment is `https://ethereum-sepolia-rpc.publicnode.com`; use it only if it remains suitable. | Reads contract code, admin/lawyer roles, property ownership, and chain identity. | User-configured runtime variable; the Hardhat-only `SEPOLIA_RPC_URL` does not automatically flow into the backend. | **Not confirmed.** |
| `TRUSTED_CONTRACT_ADDRESS` | **Required in production** | `0x4A2d30fB4AF5e53AaF7444Ef5e066F8c21292A39` | Trusted Sepolia contract identity checked against RPC code. | User-configured Preview variable; same address is in the updated frontend artifact. | **Not confirmed.** |
| `TRUSTED_RUNTIME_BYTECODE_HASH` | **Required in production** | `0x3efbeb2da39c9318757e9da00c81767f4d165b4235c2e88efed0b7db4717ea41` | Keccak-256 runtime-code identity check for the trusted contract. | User-configured Preview variable; same hash is in the updated frontend artifact. | **Not confirmed.** |
| `CONTRACT_ADDRESS` | Optional if it falls back to trusted address | If set, use the same Sepolia address as `TRUSTED_CONTRACT_ADDRESS`; otherwise it defaults to that trusted address. A mismatch makes contract checks fail. | Address used for contract reads and role checks. | User-configured if needed; otherwise code fallback. | **Not confirmed.** |
| `ADMIN_ADDRESS` | Optional; **leave unset in production** | Empty/unset. When set, it overrides the on-chain `superAdmin` lookup. | Development admin shortcut. | User-configured only for development/testing. | No production value should be configured. |
| `TLS_TERMINATION` | **Required in production** | `reverse-proxy` | Satisfies startup validation for TLS termination at a trusted ingress/proxy. This setting does not itself configure a proxy. | User-configured variable plus actual deployment ingress/TLS configuration. | **Not confirmed.** |
| `PUBLIC_API_URL` | **Required in production** | HTTPS public backend origin; no path or trailing slash needed. Code only checks the `https://` prefix. | Startup HTTPS validation only; does not configure the frontend API URL. | User-configured runtime variable. | **Not confirmed.** |
| `PUBLIC_FILE_ORIGIN` | **Required in production** | HTTPS public backend origin; no path or trailing slash needed. It is not the Object Store endpoint. | Startup HTTPS validation only; generated download links do not use it. | User-configured runtime variable. | **Not confirmed.** |
| `CORS_ORIGINS` | **Required in production** | Comma-separated exact browser origin(s), without paths or trailing slash; `*` is rejected. | CORS allowlist for the frontend origin(s). | User-configured runtime variable. | **Not confirmed.** |
| `store` Composer dependency binding | **Required** | Service dependency key `store`; binding must provide `url`, `bucket`, `accessKeyId`, and `secretAccessKey`, with an HTTPS endpoint. Credentials must remain secret. | Private S3-compatible uploads, downloads, and cleanup. Missing/incomplete/non-HTTPS binding causes startup failure. | Automatically wired by `storage({ name: "property-proof-documents" })` in [`module.mjs`](module.mjs) to `s3()` in [`backend/service.mjs`](backend/service.mjs). No separate S3 environment variables are required. | Not a Preview-group variable. **Provisioning is declared in source; live Preview binding was not verified.** |
| `PORT` | Composer-provided at runtime; local fallback is optional | Use the port supplied to the service; code fallback is `4500`. | HTTP listener port. | Expected from Composer runtime. | Not a user-configured group variable; runtime injection expected. |
| `HOST` | Optional | With `NODE_ENV=production`, default is `0.0.0.0`; can be platform-provided. | Listener interface. | Composer/runtime or code default. | Not confirmed; no explicit setting appears in the module. |
| `OWNERSHIP_CONFIRMATION_DEPTH` | Optional | Positive block count; default `12`. | Optional event-sync finality depth. | User-configured only if tuning the exported sync operation. | Not confirmed; not needed for startup. |
| `OWNERSHIP_SYNC_MAX_RANGE` | Optional | Positive block count; default `500`. | Optional event-sync scan range. | User-configured only if tuning the exported sync operation. | Not confirmed; not needed for startup. |
| `JSON_APPS_FILE` | Optional; legacy tool only | Path to an existing JSON applications source; defaults to `backend/data/lawyer-apps.json`. | `npm run migrate` legacy lawyer-application import. | Local/operator environment for that command, not service runtime. | Not applicable. Do not run this legacy import for the fresh application. |
| `UPLOADS_DIR` | Optional; legacy inventory tool only | Filesystem path; defaults to `backend/uploads`. | Reads legacy disk uploads for the inventory script. | Local/operator environment for that command. | Not applicable. |
| `DOCUMENT_INVENTORY_FILE` | Optional; legacy inventory tool only | Output path; defaults to `backend/data/document-migration-inventory.json`. | Inventory report destination. | Local/operator environment for that command. | Not applicable. |
| `HISTORICAL_REFERENCES_FILE` | Required only when running the legacy inventory tool | Path to the historical references JSON input. | Inputs the legacy document inventory script. | Local/operator environment for that command. | Not applicable; fresh application should not run that inventory migration. |
| `POSTGRES_TEST_DATABASE_URL` | Optional; test-only | PostgreSQL integration-test connection URI. Secret if it contains credentials. | Enables optional PostgreSQL integration tests. | Test runner environment. | Not applicable. |
| `POSTGRES_TEST_SSL` | Optional; test-only | `true` to enable TLS in those tests. | PostgreSQL integration-test TLS toggle. | Test runner environment. | Not applicable. |

The server reads production-required variables and checks them in [`backend/server.ts`](backend/server.ts). Object Store binding validation is in [`backend/document-object-store.ts`](backend/document-object-store.ts).

## Startup checks and database initialization

With `NODE_ENV=production`, startup requires all of the following:

1. `DATABASE_URL` is present.
2. `DATABASE_SSL=true`.
3. `DATABASE_SSL_REJECT_UNAUTHORIZED=true`.
4. Both trusted contract variables are present.
5. `RPC_URL` starts with `https://`.
6. `TLS_TERMINATION=reverse-proxy`.
7. `PUBLIC_FILE_ORIGIN` and `PUBLIC_API_URL` start with `https://`.
8. `CORS_ORIGINS` is present and contains no `*`.

Separately, every non-test backend process requires `DATABASE_URL`; startup obtains the Composer `store` binding and fails if it is missing, incomplete, invalid, or non-HTTPS. At server start, the backend executes `migrations/001_round5_postgres.sql`; the build copies it to `dist/migrations/001_round5_postgres.sql`. The configured database role therefore needs permission to create the tables and indexes. This provisions the application's PostgreSQL schema; it does not migrate legacy JSON documents or assignments.

The storage module's own managed database is **not** the application's `DATABASE_URL`. The current Composer module declares the S3-compatible `store` dependency but no separate PostgreSQL binding.

## Problems not solved by adding variables

- **Production detection must be explicit.** The previous preview log showed `paths.production=false`. Set `NODE_ENV=production`; do not rely on `COMPOSER_DB_URL`. If only `COMPOSER_DB_URL` is present, the filesystem guard may skip initialization, but production validation does not run and the default listener host remains `127.0.0.1`.
- **Ownership synchronization production persistence is PostgreSQL-backed.** The production path uses `property_ownership` for blockchain event records and `ownership_reconciled_state` for reconciliation snapshots, alongside `ownership_sync_state` and `ownership_block_hashes`. The blockchain event identity uniqueness constraint remains intact; local JSON persistence is retained only for development. No legacy ownership records are imported.
- **Frontend runtime settings are now configured for the current Sepolia backend.** [`frontend/src/environments/environment.production.ts`](frontend/src/environments/environment.production.ts) uses the Prisma backend origin, Sepolia public RPC endpoint, and chain ID `11155111`. Angular's production configuration replaces the development environment file at build time.
- **Production documentation has a fresh-app mismatch.** [`backend/PRODUCTION.md`](backend/PRODUCTION.md) instructs operators to run `npm run migrate`, which imports legacy lawyer applications from JSON. That is not needed for a fresh app; the server runs the SQL schema migration itself.
- The backend checks that `CHAIN_ID` has a value only by defaulting it to `31337`; it does not validate Sepolia at startup. Set `11155111`. Contract/RPC validation happens when chain operations are performed.
- The backend reads `PUBLIC_FILE_ORIGIN` only for its HTTPS startup check; generated document downloads use the private authenticated backend route, not an Object Store URL.

## Complete checklist before redeployment

- [ ] Configure `NODE_ENV=production`.
- [ ] Provide the application's PostgreSQL `DATABASE_URL` as a secret; set `DATABASE_SSL=true` and `DATABASE_SSL_REJECT_UNAUTHORIZED=true`.
- [ ] Ensure the database role can create the migration's tables and indexes.
- [ ] Set `CHAIN_ID=11155111` and a working HTTPS Sepolia `RPC_URL`.
- [ ] Set `TRUSTED_CONTRACT_ADDRESS=0x4A2d30fB4AF5e53AaF7444Ef5e066F8c21292A39`.
- [ ] Set `TRUSTED_RUNTIME_BYTECODE_HASH=0x3efbeb2da39c9318757e9da00c81767f4d165b4235c2e88efed0b7db4717ea41`.
- [ ] Leave `ADMIN_ADDRESS` unset; leave `CONTRACT_ADDRESS` unset or set it equal to the trusted address.
- [ ] Set `TLS_TERMINATION=reverse-proxy`; ensure the public service ingress actually provides HTTPS.
- [ ] Set `PUBLIC_API_URL` and `PUBLIC_FILE_ORIGIN` to the backend's public HTTPS origin.
- [ ] Set `CORS_ORIGINS` to the actual frontend origin(s), comma-separated and without wildcard.
- [ ] Confirm Composer provisions the module's `store` binding and that its endpoint is HTTPS; no manual storage credentials are needed.
- [x] Correct and rebuild the frontend's production API URL, RPC URL, and chain ID for Sepolia.
- [x] Replace production ownership synchronization JSON persistence with PostgreSQL; no legacy ownership records are imported.
- [ ] Do not run the legacy JSON migration or inventory scripts for the fresh app.
- [ ] Confirm actual Prisma Preview-group values in Console; repository files alone cannot verify them.
