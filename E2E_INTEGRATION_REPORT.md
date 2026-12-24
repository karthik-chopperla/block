# PR 3 Browser End-to-End Integration Report

## Status

Browser end-to-end testing infrastructure is present and serial auth, lawyer, property, and role/document workflows have passed.

## Latest focused results

Commands executed:

```powershell
npm.cmd run test:e2e -- tests/e2e/auth.spec.ts
npm.cmd run test:e2e -- tests/e2e/lawyer.spec.ts --grep "lawyer application"
```

Results:

- Authentication browser spec: **3 passed, 0 failed**.
- Lawyer/administrator browser spec: **2 passed, 0 failed** when run with the focused grep.
- The full lawyer/administrator run includes citizen route rejection and the administrator approval/lawyer role-restoration workflow.
- Administrator approval used the local Hardhat super-admin wallet identified as `0xf39f…2266`.
- The test verifies the signer address immediately before approval.
- The browser test refreshed the administrator page, required explicit password unlock, restored the local signer, approved the pending lawyer, and then signed in as the approved lawyer.
- Approved lawyer login reached `/lawyer` and displayed lawyer navigation.

Property browser workflow:

```powershell
npm.cmd run test:e2e -- tests/e2e/property.spec.ts
```

Result: **3 passed, 0 failed**.

Verified workflows:

- Admin property registration through the real Angular page, Express upload route, local Hardhat transaction, and PostgreSQL reconciliation.
- Registered property appears in PostgreSQL-backed property listing data.
- Property detail page displays the registered owner and one append-only revision.
- Refresh preserves property detail and owner information.
- Admin amendment adds a confirmed revision.
- Admin ownership transfer signs and confirms sequentially with the nonce-managed signer.
- Ownership transfer updates the new owner and preserves two revision rows.
- Refresh preserves the transferred owner and revision history.
- Repeated property registration is rejected rather than reported as successful.
- Citizen browser routes cannot open admin register, amend, or transfer pages.

The existing smart contract defines direct ownership transfer as super-admin-only. The browser test therefore verifies the authorized registrar workflow; it does not claim current-owner-only transfer unless the contract is changed.

Role and document workflow:

```powershell
npm.cmd run test:e2e -- tests/e2e/lawyer.spec.ts --grep "approved lawyer document assignment"
```

Result: **1 passed, 0 failed**.

Verified in the browser:

- Administrator assignment of an approved lawyer to a lawyer application.
- Lawyer upload of a real generated PDF associated with that application.
- Lawyer review/recommendation submission.
- Administrator review decision and status update.
- Approved lawyer review history after the administrator decision.
- Active-on-chain-lawyer revalidation for assignment and review routes.

No live MetaMask extension was used. Local wallet signing was exercised through the application’s encrypted browser-wallet login flow. No live RPC, production database, production Object Store, or deployed contract was used.

## Browser automation

- Framework: Playwright `@playwright/test`
- Browser: system Google Chrome
- Wallet interactions: deterministic local wallets derived from test-only Hardhat private keys and browser-generated signup wallets. No MetaMask extension or live wallet seed was used.
- Blockchain: local Hardhat JSON-RPC on `127.0.0.1:8545`
- Database: local PostgreSQL 17.12 on `127.0.0.1:5433`, with a unique `search_path` schema per run
- Storage: existing local MinIO container on `127.0.0.1:9443`, with a unique bucket per run

## Commands

```powershell
npm.cmd run test:e2e
```

The runner compiles Hardhat, builds the backend, starts a local browser test environment, runs Playwright, and invokes global teardown.

## Isolation

- PostgreSQL is verified against `propertyproof_test` at `127.0.0.1:5433` and migrations are created in a generated schema.
- MinIO is verified at its loopback HTTPS endpoint and creates only a generated `property-proof-e2e-*` bucket.
- Hardhat is started on loopback port `8545` and a contract is deployed only to that local node.
- Frontend PDF and account data use generated test documents and test wallets.
- Global teardown removes the generated database schema, generated bucket objects/bucket, and restores the original contract metadata asset.
- No existing PostgreSQL or MinIO container or volume is deleted or recreated.

## Real versus simulated integrations

- Real Angular browser pages and real Express routes: used.
- Real PostgreSQL: used.
- Real AWS SDK adapter against local MinIO: used.
- Real local Hardhat contract operations: used.
- Wallet provider: simulated through encrypted local browser wallets and local signing; no real MetaMask extension test.
- Live Sepolia, Composer, production database, production Object Store, and external RPC services: not used.

## Publishing preparation assessment

Publishing preparation status:

- Core local browser workflows have passed.
- No deployment or live infrastructure change is required for source publishing.
- The workflow is now dispatch-only and separately gated for `main`.
- Production Prisma, PostgreSQL, RPC, contract identity, TLS, CORS, and Object Store values require confirmation in hosting dashboards.

The implemented workflow safeguard is:

1. Ordinary branch pushes no longer trigger deployment.
2. Pull requests do not trigger this deployment workflow.
3. `workflow_dispatch` remains available for deliberate deployment.
4. The deployment job requires the GitHub `production` Environment.
5. Manual deployment is restricted to `main`.
6. Required reviewers must still be configured on the GitHub `production` Environment.

## External MetaMask verification boundary

Real MetaMask testing is technically possible but was not performed:

- The current Playwright setup launches Chrome without a real MetaMask extension.
- It uses an isolated encrypted browser-wallet fixture rather than an external wallet extension.
- No test wallet seed, private key, real account, or live chain account is stored by the suite.
- A real extension test would require a dedicated browser profile with a test-only MetaMask installation and test-only account.

Manual Chrome procedure:

1. Start isolated local Angular, Express, PostgreSQL, MinIO, and Hardhat services.
2. Configure MetaMask for local chain ID `31337` and RPC `http://127.0.0.1:8545`.
3. Import only a test-only local account.
4. Connect the account and verify challenge/signature session creation.
5. Refresh and verify session and signer reconnection.
6. Switch accounts and verify the previous session is revoked.
7. Switch networks and verify unsupported-network signing is blocked.
8. Lock/disconnect MetaMask and verify transactions cannot proceed.
9. Reject a challenge signature or transaction and verify no success state is recorded.
10. Verify the expected administrator wallet is the only wallet that can approve or write admin operations.

## Production readiness boundary

Source configuration includes:

- Sepolia chain ID and public RPC frontend configuration.
- Deployed contract address and runtime bytecode hash in frontend metadata.
- Production backend startup validation for HTTPS RPC, PostgreSQL TLS, trusted contract identity, reverse-proxy TLS, public origins, and CORS.
- A Composer private Object Store binding declaration.

Live production readiness is not verified:

- Prisma Preview/runtime environment values were not inspected.
- No live database, RPC, contract, object storage, TLS certificate, or reverse proxy was accessed.
- `DATABASE_URL`, TLS settings, CORS origins, public API/file origins, contract variables, RPC availability, and Composer binding provisioning remain operator-confirmed items.
- Ordinary branch pushes no longer trigger deployment. Manual `main` deployment requires the protected `production` Environment.
