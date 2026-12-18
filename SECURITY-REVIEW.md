# Security Review

Audit date: 2026-12-18

## A. Executive Summary

The project is an intentionally local Proof-of-Property demonstration. The Solidity contract has a clear role model and the existing 28 contract tests pass. However, it is **not safe for production deployment**.

Major architectural concerns:

- The Express backend exposes PII and all lawyer-application mutations without authentication or authorization.
- Uploaded files are accepted without type validation and served by the backend origin.
- Hardhat administrator and faucet private keys are embedded in frontend source.
- Browser passwords are persisted in `sessionStorage`.
- Frontend chain and contract metadata is not verified at runtime.
- Production dependency advisories exist in both the backend and frontend.

Confirmed vulnerabilities: 7. Confirmed or high-confidence issues are concentrated in application security and deployment configuration, rather than the core Solidity role modifiers.

## B. Vulnerability Classification

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|
| 1 | 🔴 CRITICAL | frontend/src/app/services/auth.service.ts | 9-13, 86-87, 228-233 | Embedded public-network/deployment private keys and unconditional local admin/faucet trust | 10/10 |
| 2 | 🟠 HIGH | backend/server.ts | 103-177 | Unauthenticated PII disclosure and lawyer-application status mutation | 10/10 |
| 3 | 🟠 HIGH | backend/server.ts | 74, 81-100 | Arbitrary uploaded content served from the application origin | 9/10 |
| 4 | 🟠 HIGH | frontend/src/app/services/auth.service.ts | 211-222 | Plaintext password persisted in browser session storage | 9/10 |
| 5 | 🟡 MEDIUM | frontend/src/app/services/auth.service.ts; frontend/src/app/services/contract.service.ts | 58, 62-63; 24-26 | No runtime chain ID or deployed contract identity verification | 9/10 |
| 6 | 🟡 MEDIUM | backend/package.json; backend/package-lock.json | 13; 1168-1172 | Deprecated Multer 1.x and vulnerable backend transitive dependencies | 9/10 |
| 7 | ⚪ LOW | frontend/package-lock.json; frontend/package.json | dependencies | Outdated Angular/ethers dependency ranges with published advisories | 9/10 |

## C. Detailed Findings

### PP-001 — Embedded private deployment keys

- **Severity:** CRITICAL
- **Affected files:** [frontend/src/app/services/auth.service.ts](frontend/src/app/services/auth.service.ts):9-13, 86-87, 228-233
- **Root cause:** The frontend contains the Hardhat account-0 private key and a faucet private key.
- **Technical explanation:** The admin account is known because the source deliberately uses the public Hardhat account-0 key. The faucet key can sign transactions whenever the frontend is pointed at a network that recognizes that key or contains matching funds.
- **Exploitation:** Deploy this exact contract or configuration to a shared network, then use the embedded account-0 key to control the deployer/admin account and use the faucet key to transfer matching funds.
- **Impact:** Complete smart-contract admin takeover and loss or misuse of any funds controlled by those keys.
- **Remediation:** Remove both keys and all auto-funding code from production builds. Use an external wallet connector and environment-specific configuration for the operator. Never reuse known Hardhat keys outside local development.
- **Local-only status:** This is intentional for the documented Hardhat demo, but it is a critical deployment blocker.

### PP-002 — Unauthenticated lawyer application disclosure and mutation

- **Severity:** HIGH
- **Affected file:** [backend/server.ts](backend/server.ts):103-177
- **Root cause:** The Express API has no authentication, session, JWT, wallet signature, or authorization middleware.
- **Technical explanation:** `GET /api/lawyer-applications` exposes applicant PII. The by-wallet endpoint exposes individual applications. The mark-approved and mark-rejected endpoints mutate status solely based on a caller-controlled application ID.
- **Exploitation:** Any network client enumerates applications, chooses an ID, and calls the mark-approved endpoint. It can also change applications to rejected and supply arbitrary reject reasons.
- **Impact:** PII disclosure, unauthorized workflow manipulation, false approvals/rejections, and inconsistency between the backend registry and on-chain role state.
- **Remediation:** Require authenticated signed sessions or wallet proofs for all mutations; require administrator authorization for all application and resolution endpoints; verify the on-chain role transaction before changing backend status; restrict CORS.

```ts
app.get('/api/lawyer-applications', requireAdmin, listApplications);

app.post(
  '/api/lawyer-applications/:id/mark-approved',
  requireAdmin,
  approveApplication,
);
```

### PP-003 — Uploaded executable content served from application origin

- **Severity:** HIGH
- **Affected files:** [backend/server.ts](backend/server.ts):56-65, 81-100
- **Root cause:** Multer has no file filter, the original extension is retained, and `res.sendFile` serves files directly.
- **Technical explanation:** Attackers can upload HTML or SVG content. Because the uploaded URL shares the backend origin and no CSP or `nosniff` header is set, script content may execute when a user opens it.
- **Exploitation:** Upload `proof.html`, obtain its backend URL, and convince an administrator or applicant to open it. Script on the backend origin can call unauthenticated mutation endpoints and read public PII.
- **Impact:** Stored client-side code execution, cross-origin API abuse, and increased access to backend workflow mutations.
- **Remediation:** Allow only validated PDFs, enforce file magic bytes, use a separate origin/storage service, return `Content-Disposition: attachment`, set `X-Content-Type-Options: nosniff`, and configure a restrictive CSP.

### PP-004 — Password persisted in session storage

- **Severity:** HIGH
- **Affected file:** [frontend/src/app/services/auth.service.ts](frontend/src/app/services/auth.service.ts):211-222
- **Root cause:** `persistSession` writes the plaintext password to `sessionStorage` and `tryRestoreSession` uses it to decrypt the keystore.
- **Technical explanation:** Any script executing in the frontend origin can read `sessionStorage` and combine the password with the encrypted account in `localStorage`.
- **Exploitation:** Browser-XSS or a compromised frontend script can recover the password, decrypt the wallet, and sign transactions as the victim.
- **Impact:** Wallet and on-chain account compromise, including the app admin account if its password is stored.
- **Remediation:** Do not persist passwords. Restore sessions without wallet export, use a user-initiated unlock flow, or adopt a secure wallet provider/key-management service.

### PP-005 — Missing runtime network and contract verification

- **Severity:** MEDIUM
- **Affected files:** [auth.service.ts](frontend/src/app/services/auth.service.ts):58 and [contract.service.ts](frontend/src/app/services/contract.service.ts):24-26
- **Root cause:** The RPC URL and contract address are trusted constants, and no provider/contract identity validation occurs.
- **Technical explanation:** A wrong RPC or stale deployment metadata can make read and write behavior target an unintended chain or contract instance.
- **Exploitation:** A user or malicious local process redirects the RPC port or stale metadata points to a different contract; transactions may fail, bind to the wrong role system, or appear successful against a deceptive instance.
- **Impact:** Transaction misdirection and inconsistent UI/chain state.
- **Remediation:** Verify `provider.getNetwork().chainId === 31337`, verify deployment metadata, and display or reject mismatches before signing.

### PP-006 — Dependency vulnerabilities in backend

- **Severity:** MEDIUM
- **Affected files:** [backend/package.json](backend/package.json):13 and [backend/package-lock.json](backend/package-lock.json):1168-1172
- **Root cause:** Multer 1.4.5-lts.2 is deprecated and Express transitive dependencies contain published advisories.
- **Technical explanation:** `npm audit --omit=dev` found:
  - 1 critical proxy-addr advisory
  - 1 high body-parser advisory
  - 1 moderate qs advisory
- **Exploitation:** The confirmed IP spoofing advisory is only material if Express proxy trust is used; the supplied server does not configure proxy trust. The body-parser advisory is relevant to attacker-controlled request parsing and may cause denial of service if reachable inputs trigger the vulnerable parser paths.
- **Impact:** Potential request parsing denial of service and incorrect client-IP handling if deployed behind a proxy.
- **Remediation:** Upgrade Express and Multer dependencies, run `npm audit fix`, lock reviewed versions, and rerun audits.

### PP-007 — Outdated frontend packages

- **Severity:** LOW
- **Affected files:** [frontend/package.json](frontend/package.json) and [frontend/package-lock.json](frontend/package-lock.json)
- **Root cause:** The lock resolved vulnerable Angular and ethers transitive packages.
- **Technical explanation:** `npm audit --omit=dev` reported Angular 20 XSS/sanitization, cache, SSR, and DoS advisories plus ethers/`ws` advisories.
- **Impact:** Framework-specific vulnerabilities may affect exposed browser or build/server surfaces. No current exploit was reproduced.
- **Remediation:** Upgrade Angular packages to a patched release, upgrade ethers and transitive `ws`, and establish dependency-update automation.

## D. Missing Security Controls

- Authentication and authorization for all backend application and file APIs.
- Schema validation, size limits, MIME allowlisting, magic-byte validation, and malware scanning for uploads.
- Security headers: Helmet/CSP, `X-Content-Type-Options`, and frame restrictions.
- HTTPS/TLS and a production CORS allowlist.
- Runtime chain-ID and contract-address validation.
- Secure wallet/session/key management; no password persistence.
- Wallet-signature authentication for application submission and admin actions.
- Backend/on-chain transaction reconciliation and idempotency.
- File hash/file URL binding and content-retention controls.
- CSRF protection or signed mutation requests.
- Rate limiting and abuse monitoring.
- Multi-signature or timelock for the super admin.
- CI security checks, backend/frontend tests, fuzz/property tests, and static analysis.
- Production-safe environment and secret management.

## E. Testing Results

### Executed

- Hardhat contract suite: 28 tests passed.
- Backend production dependency audit: 3 findings (1 critical, 1 high, 1 moderate).
- Frontend production dependency audit: 8 findings (5 high, 3 moderate).
- Root production dependency audit: no vulnerabilities.

### Contract tests passed

- Initial super-admin setup and admin transfer.
- Lawyer grant/revoke.
- Direct registration/amendment/ownership transfer.
- Unauthorized direct writes.
- Pending submissions, approval/rejection, and resolved-ID guards.
- Public verification and history ordering.

### Tests failed

- No existing test failed.
- The initial frontend install required Node PATH correction, and was not an application test failure.

### Missing/uncovered scenarios

- No backend test suite.
- No Angular unit or security test suite.
- No upload PDF/magic-byte tests.
- No backend authorization tests.
- No replay or wallet-session tests.
- No RPC-chain mismatch tests.
- No frontend XSS tests.
- No fuzz/property test suite for the Solidity contract.
- No Slither or other static-analysis output.

### Reproduced vulnerabilities

- No live-network exploit was attempted.
- The unauthenticated backend mutation and PII disclosure paths are directly evidenced by source and do not require exploitation tooling.
- Upload content execution was not demonstrated in a browser, but the serving behavior is confirmed.
- Dependency advisories were confirmed from the npm audit database.

## F. Remediation Roadmap

1. **Critical**
   - Remove embedded Hardhat/admin/faucet keys and restrict the contract to a real production key-management plan.
   - Add network validation and operator-wallet controls.

2. **High**
   - Authenticate and authorize backend application and mutation endpoints.
   - Restrict uploads to PDFs and serve files from a separate origin as attachments.
   - Remove plaintext passwords from `sessionStorage`.

3. **Medium**
   - Upgrade Express/Multer and vulnerable transitive dependencies.
   - Add chain-ID and contract identity checks.
   - Bind upload hash, URL, application, and on-chain approval state.

4. **Low**
   - Upgrade Angular and ethers dependencies to patched releases.
   - Add security headers, rate limits, and logs.

5. **Performance and maintainability**
   - Add pagination or bounded reads for pending submissions/history.
   - Replace linear public verification where practical with an indexed mapping, while preserving audit history.
   - Add CI build, test, audit, and static-analysis gates.

## G. Final Security Assessment

- **Overall status:** NOT SECURE FOR PRODUCTION.
- **Technically correct for local demo:** The contract workflow and 28 existing tests demonstrate the intended local behavior.
- **Suitable for production deployment:** No.
- **Additional independent audit required:** Yes, especially after authentication, key management, upload handling, dependency, and deployment fixes.
- **Outstanding risks:** Public PII, unauthorized backend workflow mutation, executable upload serving, secret handling, stale network metadata, and known dependency advisories.

## Remediation Status

| Audit ID | Status | Implementation summary |
|---|---|---|
| PP-001 | Remediated | Removed embedded Hardhat account-0 and faucet keys. Admin and citizen identities now use external-wallet signing or explicitly unlocked encrypted local wallets, with no faucet. |
| PP-002 | Remediated | Added signed wallet challenges, in-memory bearer sessions, administrator role verification, wallet-ownership checks, request validation, CORS allowlisting, and rate limiting. |
| PP-003 | Remediated | Restricted upload MIME type and PDF signature, generated safe server names, enforced a 25 MB limit, and added attachment and no-sniff/CSP headers. |
| PP-004 | Remediated | Removed password persistence and password restoration. Accounts require explicit user password unlock; external wallets require explicit connection. |
| PP-005 | Remediated | Added chain-ID, RPC contract-address, and contract-code validation before reads and writes. |
| PP-006 | Remediated | Upgraded Multer, added Helmet/rate limiting, replaced `ts-node-dev`, and added patched `qs`/`ws` overrides. |
| PP-007 | Remediated for runtime | Aligned Angular packages and upgraded ethers; frontend production audit has no vulnerabilities. |

### Modified and added files

- `backend/server.ts`
- `backend/package.json`
- `backend/package-lock.json`
- `backend/.env.example`
- `backend/test/security.test.ts`
- `frontend/src/app/services/auth.service.ts`
- `frontend/src/app/services/auth.service.spec.ts`
- `frontend/src/app/services/contract.service.ts`
- `frontend/src/app/services/file.service.ts`
- `frontend/src/app/services/lawyer-application.service.ts`
- `frontend/src/app/pages/login/login.component.ts`
- `frontend/src/app/pages/login/login.component.html`
- `frontend/src/app/pages/signup/signup.component.html`
- `frontend/package.json`
- `frontend/package-lock.json`
- `SECURITY-REVIEW.md`

### Validation status

- Hardhat contract suite: 28/28 passing.
- Backend security tests: 6/6 passing.
- Angular security tests: 4/4 passing.
- Angular production build: successful.
- Frontend production dependency audit: 0 vulnerabilities.
- Backend production dependency audit: no high or critical vulnerabilities after transitive overrides.
- Slither: completed; it reports timestamp/enum comparison false positives only. No confirmed contract finding was produced.

Independent security verification is still required before production use.
