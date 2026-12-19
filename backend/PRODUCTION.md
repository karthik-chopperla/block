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

When `DATABASE_URL` is set, bearer-token hashes are stored in `auth_sessions` and are shared across
instances. Logout deletes only the presented token hash. Expired sessions are removed during cleanup
and by authentication checks. JWTs/cookies are not used.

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
