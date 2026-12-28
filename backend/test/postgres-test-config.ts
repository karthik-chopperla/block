import assert from 'node:assert/strict';
import { Pool } from 'pg';

const TEST_DATABASE_NAME = 'propertyproof_test';
const TEST_DATABASE_HOST = '127.0.0.1';
const DEFAULT_TEST_DATABASE_PORT = '5433';

export function isolatedPostgresTestUrl(): string | null {
  const configuredUrl = process.env.POSTGRES_TEST_DATABASE_URL;
  if (!configuredUrl || configuredUrl === process.env.DATABASE_URL) return null;
  const configuredPort = process.env.POSTGRES_TEST_PORT ?? DEFAULT_TEST_DATABASE_PORT;
  const testPort = Number(configuredPort);
  if (!Number.isInteger(testPort) || testPort < 1 || testPort > 65_535) return null;
  try {
    const url = new URL(configuredUrl);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol)
      || url.hostname !== TEST_DATABASE_HOST
      || url.port !== String(testPort)
      || decodeURIComponent(url.pathname.slice(1)) !== TEST_DATABASE_NAME
    ) return null;
    return configuredUrl;
  } catch {
    return null;
  }
}

export async function assertPostgres17TestTarget(pool: Pool): Promise<void> {
  const result = await pool.query<{
    database: string;
    version: string;
  }>('SELECT current_database() AS database, version() AS version');
  assert.equal(result.rows[0]?.database, TEST_DATABASE_NAME);
  assert.match(result.rows[0]?.version ?? '', /^PostgreSQL 17\.12\b/);
}
