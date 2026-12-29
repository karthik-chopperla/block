# Backend Production Operations

## PostgreSQL migration

1. Create a PostgreSQL database with TLS enabled.
2. Set `DATABASE_URL`, `DATABASE_SSL=true`, and `DATABASE_SSL_REJECT_UNAUTHORIZED=true`.
3. Back up `backend/data/lawyer-apps.json`.
4. Run `npm run migrate`.
5. Verify migration counts and spot-check records.
6. Set `NODE_ENV=production` and start only after the migration succeeds.

The migration script creates `lawyer_applications` and `auth_sessions`, writes the JSON source to a
timestamped backup, inserts all records transactionally, and validates the destination count.
Existing JSON data is never deleted by the migration.

At startup, the backend applies `001_round5_postgres.sql`, `002_backend_rpc_quota.sql`, and
`003_auth_challenges.sql` in order, in one transaction protected by a PostgreSQL advisory lock.
Concurrent replicas sharing `DATABASE_URL` wait for the migration owner and then safely reapply
the idempotent migrations before listening. Keep the migration files in the deployed build.
`npm run migrate` is the separate legacy JSON-data import; it does not replace startup migrations.
The RPC quota and wallet-login challenge tables are shared by replicas using the same `DATABASE_URL`;
authentication and RPC requests fail closed when their required database coordination is unavailable.

## Alchemy Free RPC budget

The Alchemy Free plan currently documents 30 million CUs per month, 300 CU/s throughput, and a
separate 15 requests/second limit. Throughput is account-level and shared across Alchemy apps.
PropertyProof defaults to a backend-only budget of 24 million reserved CUs per UTC month (20%
below the documented monthly quota) and 30 CU/s (10% of documented throughput). The shared gate
also spaces backend RPC request starts by at least two seconds across replicas.

`RPC_MONTHLY_CU_BUDGET` can lower the monthly budget but cannot raise it above 24 million.
`RPC_CU_PER_SECOND_BUDGET` can be set between 24 and 30 CU/s. All backend replicas must use the
same values in a month; a mismatch fails closed. The PostgreSQL token bucket has a 240-CU burst
capacity (the maximum method reservation, including all four retry attempts) and refills at
30 CU/s by default. Its worst-case 10-second allowance is 540 CUs, below the documented 3,000-CU
Free-plan rolling-window allowance.
The request cost table follows Alchemy's published method costs:

| Method | Monthly CU | Throughput CU |
| --- | ---: | ---: |
| `eth_chainId` | 0 | 5 |
| `eth_blockNumber` | 10 | 10 |
| `eth_getLogs` | 60 | 60 |
| `eth_getCode` | 20 | 20 |
| `eth_call` | 26 | 26 |
| `eth_getBlockByNumber` | 20 | 20 |
| `eth_getTransactionReceipt` | 20 | 20 |

Methods without a throughput-specific figure use their published CU cost. The gate reserves up
to four attempts for each request to cover the bounded retry policy, so its monthly counter is a
conservative upper-bound reservation rather than actual dashboard usage. Property event
synchronization pauses before its next reservation would exceed 80% of the configured monthly
budget and becomes eligible again when the UTC month rolls over. Event log ranges remain limited
to 10 blocks.

The Angular production environment currently points at PublicNode, not Alchemy. Injected-wallet
traffic uses the wallet provider. Neither frontend nor wallet traffic, nor other applications
sharing an Alchemy account, is covered by this PostgreSQL backend budget; account-wide quota
compliance therefore cannot be guaranteed by this backend alone.

Official limits and method costs:

- [Alchemy plans and pricing](https://www.alchemy.com/pricing)
- [Alchemy throughput and retry behavior](https://www.alchemy.com/docs/reference/throughput)
- [Alchemy compute-unit costs by method](https://www.alchemy.com/docs/reference/compute-unit-costs)
- [Alchemy `eth_getLogs` block-range limits](https://www.alchemy.com/docs/chains/ethereum/ethereum-api-endpoints/eth-get-logs)

An Alchemy API key was exposed previously. Rotate it in Alchemy, then update Prisma Composer's
production `RPC_URL` separately. Do not copy the key into source, logs, or this document. Backend
diagnostic formatting removes complete URLs and credential-like values from logged error messages.

## Backups

- PostgreSQL: use `pg_dump --format=custom`.
- JSON development fallback: timestamped copies are stored in `backend/data/backups/`.
- Retain encrypted backups off-host and test restores before production use.
- Restore only to a stopped maintenance instance and verify application counts and referential integrity.

## Secrets and connections

- Never commit `DATABASE_URL` or private keys.
- Use a secret manager or deployment environment variables.
- Require TLS for PostgreSQL and API/RPC connections.
- Rotate database credentials and bearer sessions after compromise.

## Session behavior

Wallet login challenges and bearer-token hashes are stored in PostgreSQL so verification works
across backend instances. Challenges expire after five minutes and are consumed atomically after
signature verification; challenge persistence failure fails authentication closed. Logout deletes
only the presented session token hash. Expired sessions are removed during cleanup and by
authentication checks. Sessions are delivered in an HttpOnly cookie.

## Health and readiness

`GET /api/health` is a liveness endpoint and does not check dependencies.
`GET /api/ready` performs bounded PostgreSQL and Object Store availability checks. The Object
Store check lists at most one key under `documents/` with `ListObjectsV2`, a non-mutating
operation supported by Composer's S3-compatible storage endpoint. It returns `503` if either
dependency is unavailable. The source does not configure Prisma Composer's
deployment health-check path; configure and verify the platform to use `/api/ready` if readiness
gating is required. Do not treat successful local endpoint tests as evidence of platform wiring.

## TLS reverse proxy

- Terminate TLS at nginx, Caddy, Traefik, or a cloud load balancer.
- Bind the Node.js process to `127.0.0.1` or a trusted private interface.
- Set `TLS_TERMINATION=reverse-proxy`.
- Set `PUBLIC_API_URL` and `PUBLIC_FILE_ORIGIN` to externally visible HTTPS URLs.
- Configure the proxy to set `X-Forwarded-Proto=https` only from the trusted proxy.
- Do not trust arbitrary `X-Forwarded-*` headers from clients.
- Restrict the proxy network path and application listener where the deployment permits.

Example nginx upstream:

```nginx
location /api/ {
  proxy_pass http://127.0.0.1:4500;
  proxy_set_header X-Forwarded-Proto https;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```
