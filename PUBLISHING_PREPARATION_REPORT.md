# PR 3 Publishing Preparation Report

## Git state

- Branch: `prisma-cloud/setup-ampwpv6vj2gjas9x14tmg362`
- Latest existing commit: `d975f80`
- 46 tracked files are modified.
- 48 untracked entries remain.
- No files are staged.
- `git diff --check` passes.
- No commit, push, merge, deployment, or infrastructure action was performed.

## Deployment safeguard

The workflow [prisma-deploy.yml](.github/workflows/prisma-deploy.yml) was updated safely:

- Ordinary branch pushes no longer trigger deployment.
- Pull requests do not trigger this deployment workflow.
- Manual `workflow_dispatch` deployment remains available.
- The deployment job requires the GitHub `production` Environment.
- Manual deployment is restricted to the `main` branch.
- Existing checkout, Node, Bun, permissions, and Prisma deployment actions remain unchanged.

GitHub repository settings must configure required reviewers for the `production` Environment.

## Production configuration

Source configuration includes:

- Sepolia chain ID `11155111`.
- Production contract address and runtime bytecode hash.
- Production Sepolia RPC frontend configuration.
- PostgreSQL TLS startup requirements.
- Composer private Object Store binding.
- HTTPS RPC, public origin, reverse-proxy, and CORS startup checks.

Live hosting values remain unconfirmed:

- `DATABASE_URL`
- PostgreSQL TLS certificate and migration permissions
- `RPC_URL`
- `TRUSTED_CONTRACT_ADDRESS`
- `TRUSTED_RUNTIME_BYTECODE_HASH`
- `PUBLIC_API_URL`
- `PUBLIC_FILE_ORIGIN`
- `CORS_ORIGINS`
- `TLS_TERMINATION`
- Composer `store` binding

No live secrets or production services were accessed or modified.

## Verification evidence

Passed local browser workflows:

- Authentication and session restoration.
- Citizen document upload, download, and access control.
- Administrator signer restoration.
- Lawyer application and approval.
- Property registration, listing, detail, amendment, and transfer.
- Lawyer document assignment and review.
- Administrator review acceptance.
- Unauthorized role and property-route restrictions.

MetaMask extension testing remains explicitly unverified and is postponed until after deployment.

## Publishing exclusions

Proposed exclusions, to be reviewed before staging:

- `test-results/e2e-html/index.html`
- `test-results/e2e/.last-run.json`
- Future `test-results/` and `playwright-report/` output

The existing source includes:

- Application source changes.
- Backend and Angular test suites.
- PostgreSQL, Object Store, and Playwright integration infrastructure.
- Migration and deployment configuration.
- Readiness and integration reports.

## Remaining blockers

1. Configure required reviewers on the GitHub `production` Environment.
2. Confirm live database TLS and migration permissions.
3. Confirm Composer Object Store provisioning.
4. Confirm public HTTPS origins and CORS settings.
5. Confirm RPC and deployed contract identity.
6. Confirm actual production super-admin and lawyer roles.
7. Perform real MetaMask testing after deployment.

## Publishing status

PR 3 is ready for source review and publishing preparation, but it is not ready for production deployment or live Chrome verification.
