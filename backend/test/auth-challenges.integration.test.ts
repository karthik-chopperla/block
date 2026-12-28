import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createPostgresAuthChallengeStore } from '../auth-challenges';
import { applyBackendMigrations } from '../database-migrations';
import { assertPostgres17TestTarget, isolatedPostgresTestUrl } from './postgres-test-config';

const databaseUrl = isolatedPostgresTestUrl();

test(
  'PostgreSQL authentication challenges are shared and atomically single-use across replicas',
  { skip: !databaseUrl },
  async (t) => {
    assert.ok(databaseUrl);
    const firstReplicaPool = new Pool({ connectionString: databaseUrl, max: 1 });
    const secondReplicaPool = new Pool({ connectionString: databaseUrl, max: 1 });
    const observerPool = new Pool({ connectionString: databaseUrl, max: 1 });

    try {
      await assertPostgres17TestTarget(observerPool);
      const migrationsDirectory = path.join(__dirname, '..', 'migrations');
      await t.test('concurrent replica startup serializes and reapplies migrations idempotently', async () => {
        await Promise.all([
          applyBackendMigrations(firstReplicaPool, migrationsDirectory),
          applyBackendMigrations(secondReplicaPool, migrationsDirectory),
        ]);
        await applyBackendMigrations(firstReplicaPool, migrationsDirectory);
      });

      const firstReplica = createPostgresAuthChallengeStore(firstReplicaPool);
      const secondReplica = createPostgresAuthChallengeStore(secondReplicaPool);

      await t.test('a challenge is address-bound and readable by another replica', async () => {
        const address = testAddress();
        const otherAddress = testAddress();
        const nonce = testNonce();
        await firstReplica.create(address, nonce, 60_000);

        const sharedChallenge = await secondReplica.get(address);
        assert.equal(sharedChallenge?.nonce, nonce);
        assert.ok(sharedChallenge);
        assert.ok(sharedChallenge.expiresAt > Date.now());
        assert.equal(await secondReplica.get(otherAddress), null);
        assert.equal(await secondReplica.consume(otherAddress, nonce), false);
        assert.equal(await secondReplica.consume(address, nonce), true);
        assert.equal(await firstReplica.consume(address, nonce), false);
      });

      await t.test('expired challenges are rejected and removed', async () => {
        const address = testAddress();
        const nonce = testNonce();
        await firstReplicaPool.query(
          `INSERT INTO auth_challenges (wallet_address, nonce, expires_at)
           VALUES ($1, $2, now() - interval '1 second')`,
          [address, nonce],
        );

        assert.equal(await secondReplica.get(address), null);
        assert.equal(await firstReplica.consume(address, nonce), false);
        const remaining = await observerPool.query(
          'SELECT wallet_address FROM auth_challenges WHERE wallet_address = $1',
          [address],
        );
        assert.equal(remaining.rowCount, 0);
      });

      await t.test('concurrent replicas can consume a challenge only once', async () => {
        const address = testAddress();
        const nonce = testNonce();
        await firstReplica.create(address, nonce, 60_000);

        const consumed = await Promise.all([
          firstReplica.consume(address, nonce),
          secondReplica.consume(address, nonce),
        ]);
        assert.equal(consumed.filter(Boolean).length, 1);
        assert.equal(consumed.filter((result) => !result).length, 1);
      });

      await t.test('database failure rejects challenge operations', async () => {
        const unavailableUrl = new URL(databaseUrl);
        unavailableUrl.pathname = '/propertyproof_auth_challenge_missing';
        const unavailablePool = new Pool({
          connectionString: unavailableUrl.toString(),
          connectionTimeoutMillis: 1_000,
          max: 1,
        });
        const unavailableStore = createPostgresAuthChallengeStore(unavailablePool);
        try {
          await assert.rejects(
            unavailableStore.create(testAddress(), testNonce(), 60_000),
          );
          await assert.rejects(unavailableStore.get(testAddress()));
          await assert.rejects(unavailableStore.consume(testAddress(), testNonce()));
        } finally {
          await unavailablePool.end();
        }
      });
    } finally {
      await Promise.all([
        firstReplicaPool.end(),
        secondReplicaPool.end(),
        observerPool.end(),
      ]);
    }
  },
);

function testAddress(): string {
  return `0x${randomBytes(20).toString('hex')}`;
}

function testNonce(): string {
  return randomBytes(32).toString('hex');
}
