# PR 3 Application Readiness Report

## 1. Current implementation status

The implementation is substantial and several integration layers have been verified, but the complete application is not yet publication-ready.

Verified:

- PostgreSQL migrations and database-backed application services are implemented.
- PostgreSQL integration: **6 passed, 0 failed** against PostgreSQL 17.12.
- Real MinIO Object Store integration: **5 passed, 0 failed** using the production S3 adapter and AWS SDK.
- Backend unit and acceptance suite: **64 passed, 7 skipped, 0 failed**.
- Angular unit tests: **29 passed**.
- Hardhat tests: **29 passed**.
- Backend and repository typechecks/builds passed.
- Angular production build passed, with the existing bundle-budget warning.
- Citizen browser authentication: **3/3 passed**:
  - Signup
  - Session restoration after browser refresh
  - Unauthorized route/API rejection
- Citizen document browser workflow: **3/3 passed**:
  - Valid PDF upload and list
  - PDF verification and download
  - Cross-wallet access rejection
- Lawyer assignment/review browser workflow: **1/1 passed**:
  - Approved lawyer assignment
  - Application-associated PDF upload
  - Lawyer recommendation submission
  - Administrator review decision and lawyer status restoration
- Lawyer browser workflow: **2/2 passed**:
  - Lawyer application and pending-status restoration
  - Administrator approval and approved-lawyer route restoration
- Property browser workflow: **3/3 passed**:
  - Admin registration, listing, detail, amendment, and ownership transfer
  - Duplicate registration rejection
  - Citizen denial from admin property routes

Not yet verified:

- Real MetaMask or browser-extension wallet operations
- Account-change, wallet-lock, network-change, and rejected-signature browser behavior
- Live production RPC, deployed contract, database, Object Store, or Composer workflows

### External wallet verification boundary

Real MetaMask testing is technically possible with the existing application, but it is not currently an automated Playwright test environment.

Reasons:

- The Playwright setup launches Chrome with a clean headless profile and no installed MetaMask extension.
- Chrome extension automation would require a separately provisioned persistent profile or unpacked extension build.
- The Playwright tests have no real test wallet, seed phrase, or private key.
- The application does not need a private key in application storage for browser-wallet signing.

Safe manual Chrome procedure:

1. Use a dedicated test-only MetaMask profile and test-only account.
2. Add a local Hardhat network in MetaMask with chain ID `31337` and RPC `http://127.0.0.1:8545`.
3. Import only a dedicated local-test account; never use a real or funded wallet.
4. Open the application with the local Angular and Express services running.
5. Connect the wallet and verify the challenge/signature session.
6. Refresh the browser and confirm the session/role is restored and the signer is reconnected.
7. Switch accounts and confirm the previous session is revoked.
8. Switch networks and confirm unsupported-network signing is blocked.
9. Lock MetaMask and confirm transactions/signatures cannot proceed.
10. Reject a challenge signature or transaction and confirm no success state is recorded.
11. Confirm only the expected administrator/lawyer/citizen wallet can perform authorized actions.

No real MetaMask scenario is claimed as passed until these steps are executed and recorded.

## 2. Actual incomplete features and bugs

### Lawyer approval signer

The signer lifecycle defect was reproduced and fixed.

Root cause:

- Session restoration could accept a server session without an active local wallet signer.
- The browser test demonstrated that a full reload destroys the in-memory local-wallet signer.
- The application must distinguish a restored server session from an unlocked signing session.

Fix:

- `scheduleSessionRestore` no longer eagerly clears the active session/signer state.
- `acceptSession` sets the signer explicitly rather than guessing from stale address state.
- Local encrypted-wallet login re-establishes the signer after refresh by explicit password unlock.
- External wallet restoration can re-establish a browser signer from the connected account.
- Account and signer mismatches revoke the old session instead of silently changing identity.

Verification:

- Administrator browser login passed.
- Administrator browser refresh passed.
- Explicit wallet unlock restored the administrator signer.
- The signer address matched the Hardhat super-admin account.
- Pending lawyer approval passed in the browser.
- The approved lawyer role route was restored and `/lawyer` was accessible.

### Property browser workflow

The property browser workflow passed serially:

- Admin registration reached confirmed status through the real transaction and reconciliation APIs.
- The registered property appeared in PostgreSQL-backed property listing data.
- Property details showed the registered owner and one append-only revision.
- Refresh preserved property detail and owner state.
- Admin amendment was confirmed and added a revision.
- Ownership transfer used sequential nonce-managed signing and confirmed.
- Transfer updated the current owner and preserved two revision rows.
- Browser refresh preserved the transferred owner and history.
- Duplicate registration was rejected rather than reported as successful.
- Citizens were denied direct admin register, amend, and transfer routes.

The existing contract intentionally authorizes direct registration, amendment, and transfer only for the super-admin. The browser verification did not establish a separate current-owner transfer function.

### Roles and document workflow

Intended responsibilities implemented in the application:

- **Citizen:** public property search/detail access, lawyer application eligibility, document access for owned, uploaded, or assigned documents, and protected document retrieval.
- **Lawyer:** pending application status until approval; approved role verified against the smart contract; access to active application/property assignments; document review and recommendation submission; review-history access.
- **Administrator:** lawyer application approval/rejection/revocation, assignment creation/update/revocation, property/document administration, and review decisions.

Browser evidence now confirms:

- An approved lawyer can receive an application assignment.
- A lawyer can upload an application-associated PDF.
- An assigned lawyer can submit a recommendation.
- The administrator can accept the review and the lawyer can see the accepted status/history.

The assignment/review implementation revalidates the active lawyer role against the contract and stores assignment/review decisions in PostgreSQL with audit events.

### Smart-contract permission assessment

The super-admin-only direct property operations are consistent with an **administrator-controlled centralized registry** design:

- `registerProperty`, `amendProperty`, and `transferOwnership` require `onlyAdmin`.
- Lawyers may submit pending registration/amendment records, but the super-admin must approve them.
- Ownership transfer has no current-owner or lawyer modifier.
- The public contract is append-only for revision history and current ownership is on-chain state.

This is not evidence of an owner-controlled workflow. Before changing it, the application should explicitly decide whether the recorded property owner or a new on-chain role should be permitted to amend or transfer. Replacing `onlyAdmin` with owner-only authorization would alter security assumptions and may permit the recorded owner to change the canonical history. Adding both owner and admin authorization is a separate contract/API/ACL design change and was not made.

### Authentication and session restoration

Browser evidence confirms the basic HttpOnly-cookie session flow:

- Citizen signup can create a wallet-backed session.
- The server-authoritative role is restored after refresh.
- Logout revokes the session.
- Citizens are prevented from direct admin and lawyer routes.
- Direct unauthenticated document API access is rejected.

Remaining authentication gaps:

- Real MetaMask account discovery and signing were not exercised.
- MetaMask locked/unavailable/disconnected states were not browser-tested.
- Account/network changes and previous-session invalidation require browser verification.
- Pending-lawyer, approved-lawyer, citizen, and administrator role transitions should be verified through one complete browser sequence.

### Browser test infrastructure

The browser test harness is present and serial auth, lawyer, document, and property workflows have passed:

- Setup creates isolated PostgreSQL and MinIO test resources and a local Hardhat chain.
- Teardown removes test-owned schema/bucket/resources and restores contract metadata.
- Existing Playwright output remains under `test-results/` and should be treated as generated evidence, not source.
- Temporary contract metadata is restored after local browser runs.

## 3. Login and API integration blockers

The existing login implementation has the needed server routes:

- Wallet challenge creation
- Wallet signature verification
- HttpOnly cookie session creation
- Session lookup
- Logout/session revocation
- Server-authoritative admin/lawyer/pending/citizen role resolution
- Email/password browser wallets with encrypted browser-wallet storage

Integration blockers:

- Local browser signer restoration was fixed and verified; external MetaMask reconnection remains unverified.
- The lawyer approval signer must be the correct administrator signer.
- The property registration signer must match the deployed super-admin or authorized workflow.
- Production contract metadata must match the actual deployed contract address and runtime bytecode.
- Production database, RPC, Object Store, CORS, and TLS settings must be reviewed before deployment.
- No live deployed-chain or live Composer Object Store verification has been performed.

## Production configuration readiness

Source configuration is present, but live readiness is not complete.

Configured in source:

- Sepolia chain ID `11155111`.
- Public Sepolia RPC endpoint for the production frontend.
- Frontend production backend origin.
- Production contract address and runtime bytecode hash.
- Composer private Object Store binding and private document routes.
- PostgreSQL SQL migration execution at backend startup.
- Production startup checks for database TLS, contract identity, HTTPS RPC, reverse-proxy TLS mode, public HTTPS origins, and CORS allowlisting.

Not confirmed:

- Live `DATABASE_URL`, PostgreSQL TLS certificate verification, and database migration permission.
- Live Composer `store` binding and private Object Store availability.
- Actual `NODE_ENV=production`, `CHAIN_ID`, `RPC_URL`, contract variables, `DATABASE_SSL`, public HTTPS origins, CORS origins, and TLS termination in the deployed service.
- Whether the frontend backend origin and current CORS origin match exactly.
- Whether the actual Sepolia RPC and contract address/runtime hash remain valid.
- PostgreSQL TLS certificates, HTTPS RPC certificate, and real reverse proxy/TLS behavior.
- The deployed smart contract's current super-admin and lawyer-role state.

The existing production audit marks configuration as source-defined and live values as unconfirmed. No live value was printed or accessed.

## 4. Deployment workflow risks

The workflow in [prisma-deploy.yml](.github/workflows/prisma-deploy.yml) has been restricted:

- Ordinary branch pushes no longer trigger deployment.
- Manual `workflow_dispatch` is retained.
- The `production` GitHub Environment is required.
- Manual deployment is restricted to `main`.
- Pull-request and ordinary CI checks remain independent of deployment.

The `production` Environment must still be configured with required reviewers in GitHub repository settings.

## 5. Remaining steps before publishing

1. Review and retain the passing local Playwright, PostgreSQL, Object Store, Angular, backend, and Hardhat evidence.
2. Decide whether temporary `test-results/` output belongs in the published source.
3. Confirm no local contract metadata remains outside the Sepolia source artifact.
4. Run final `git diff --check` and source inventory before staging.
5. Review production contract metadata and all production environment variables.
6. Confirm live database TLS, migration permissions, and backup/restore readiness outside this worktree.
7. Confirm Composer storage binding, public API/file origins, CORS origins, TLS termination, and HTTPS RPC.
8. Complete real MetaMask/account/network verification only after deployment.
9. Obtain explicit approval before changing the deployment workflow.
10. Stage and commit only after repository instructions permit it.
11. Publish the commit or pull request only after deployment is separately gated.

The implemented deployment safeguard is:

- Ordinary branch pushes no longer trigger deployment.
- Deployment is available only through `workflow_dispatch`.
- The job requires the `production` GitHub Environment.
- Manual deployment is restricted to `main`.
- The `production` Environment still requires required reviewers to be configured in GitHub settings.
- Pull-request and ordinary CI checks remain independent of deployment.

## 6. Ready for real Chrome testing after deployment?

Not yet.

The application is ready for further real-Chrome browser testing in the local environment, because:

- Browser authentication has passed locally.
- Citizen document upload/retrieval behavior has passed locally.
- PostgreSQL and local MinIO integration are already established.
- Local Hardhat infrastructure can support chain-dependent browser workflows.

It is not ready for live deployed Chrome testing until:

- Production contract metadata and deployment configuration are verified.
- Real MetaMask/browser-extension wallet behavior is proven.
- Account/network/locked/disconnected wallet behavior is verified in Chrome.
- Deployment is separated from branch publishing.
- Live PostgreSQL, Object Store, RPC, and production service credentials are reviewed without exposing secrets.

No application implementation was committed, staged, pushed, merged, deployed, or provisioned. Existing work remains preserved in the PR 3 worktree. No live production service or production data was accessed.
