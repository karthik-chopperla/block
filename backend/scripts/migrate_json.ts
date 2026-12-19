import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');

const source = process.env.JSON_APPS_FILE
  ?? path.join(__dirname, '..', 'data', 'lawyer-apps.json');
const backup = `${source}.migration-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;

async function main(): Promise<void> {
  if (!fs.existsSync(source)) throw new Error(`JSON source missing: ${source}`);
  const raw = fs.readFileSync(source, 'utf-8');
  const apps = JSON.parse(raw);
  if (!Array.isArray(apps)) throw new Error('JSON source is not an array');

  fs.copyFileSync(source, backup);
  fs.chmodSync(backup, 0o600);

  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: process.env.DATABASE_SSL === 'true'
      ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' }
      : false,
  });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const migration = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', '001_round5_postgres.sql'),
      'utf-8',
    );
    await client.query(migration);
    for (const app of apps) {
      await client.query(
        `INSERT INTO lawyer_applications
          (id, full_name, email, wallet_address, bar_license_number, jurisdiction, reason,
           status, reject_reason, submitted_at, resolved_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO NOTHING`,
        [
          app.id,
          app.fullName,
          app.email,
          app.walletAddress,
          app.barLicenseNumber,
          app.jurisdiction,
          app.reason ?? '',
          app.status,
          app.rejectReason ?? null,
          app.submittedAt,
          app.resolvedAt ?? null,
        ],
      );
    }
    const countResult = await client.query(
      'SELECT count(*)::int AS count FROM lawyer_applications',
    );
    if (countResult.rows[0].count < apps.length) {
      throw new Error('migration count validation failed');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }

  console.log(`Migrated ${apps.length} application records. Backup: ${backup}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'migration failed');
  process.exit(1);
});
