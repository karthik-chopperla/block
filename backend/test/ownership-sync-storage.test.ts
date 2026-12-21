import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OwnershipDatabase,
  OwnershipDatabaseClient,
  OwnershipQueryResult,
  reconcileOwnershipInPostgres,
  readPostgresOwnershipSyncState,
} from '../ownership-sync-storage';

interface RecordedQuery {
  sql: string;
  values: unknown[];
}

function createDatabase(): {
  database: OwnershipDatabase;
  queries: RecordedQuery[];
  eventOwnership: Map<string, Record<string, unknown>>;
  reconciledOwnership: Map<string, Record<string, unknown>>;
  released: () => boolean;
} {
  const queries: RecordedQuery[] = [];
  let syncState: Record<string, unknown> | undefined;
  let wasReleased = false;
  const eventOwnership = new Map<string, Record<string, unknown>>();
  const reconciledOwnership = new Map<string, Record<string, unknown>>();
  const blockHashes = new Map<number, Record<string, unknown>>();

  async function runQuery(sql: string, values: unknown[] = []): Promise<OwnershipQueryResult> {
    queries.push({ sql, values });
    if (sql.includes('SELECT last_processed_block')) {
      return { rows: syncState ? [syncState] : [] };
    }
    if (sql.includes('SELECT property_id, owner_wallet')) {
      if (sql.includes('FROM ownership_reconciled_state')) {
        return { rows: [...reconciledOwnership.values()] };
      }
      return { rows: [...eventOwnership.values()] };
    }
    if (sql.includes('SELECT block_number, block_hash')) {
      return { rows: [...blockHashes.values()] };
    }
    if (sql.includes('INSERT INTO ownership_sync_state')) {
      syncState = {
        last_processed_block: values[0] ?? 0,
        reconciled_at: values[1] ?? null,
        canonical_block_hash: values[2] ?? null,
      };
    } else if (sql.includes('INSERT INTO property_ownership')) {
      const [propertyId, owner, blockNumber, transactionHash, logIndex] = values;
      const duplicate = [...eventOwnership.entries()].some(([existingId, row]) =>
        existingId !== propertyId
        && row.transaction_hash === transactionHash
        && row.log_index === logIndex,
      );
      if (duplicate) {
        throw Object.assign(new Error('duplicate key violates unique constraint'), { code: '23505' });
      }
      eventOwnership.set(String(propertyId), {
        property_id: propertyId,
        owner_wallet: owner,
        block_number: blockNumber,
        transaction_hash: transactionHash,
        log_index: logIndex,
      });
    } else if (sql.includes('DELETE FROM ownership_reconciled_state')) {
      reconciledOwnership.delete(String(values[0]));
    } else if (sql.includes('INSERT INTO ownership_reconciled_state')) {
      const [propertyId, owner, blockNumber] = values;
      reconciledOwnership.set(String(propertyId), {
        property_id: propertyId,
        owner_wallet: owner,
        block_number: blockNumber,
      });
    } else if (sql.includes('INSERT INTO ownership_block_hashes')) {
      const [blockNumber, blockHash] = values;
      blockHashes.set(Number(blockNumber), {
        block_number: blockNumber,
        block_hash: blockHash,
      });
    }
    return { rows: [] };
  }

  const client: OwnershipDatabaseClient = {
    query: runQuery,
    release() {
      wasReleased = true;
    },
  };

  const database: OwnershipDatabase = {
    query: runQuery,
    async connect() {
      return client;
    },
  };

  return {
    database,
    queries,
    eventOwnership,
    reconciledOwnership,
    released: () => wasReleased,
  };
}

test('PostgreSQL reconciliation stores multiple properties separately and is idempotent', async () => {
  const {
    database,
    queries,
    eventOwnership,
    reconciledOwnership,
    released,
  } = createDatabase();
  const owners: Record<string, string> = {
    'PLOT-ONE': '0x0000000000000000000000000000000000000001',
    'PLOT-TWO': '0x0000000000000000000000000000000000000002',
  };
  const readOwner = async (propertyId: string) => owners[propertyId] ?? null;
  const eventHash = `0x${'a'.repeat(64)}`;
  const client = await database.connect();
  await client.query(
    `INSERT INTO property_ownership
       (property_id, owner_wallet, block_number, transaction_hash, log_index)
     VALUES ($1, $2, $3, $4, $5)`,
    ['PLOT-EVENT', owners['PLOT-ONE'], 81, eventHash, 7],
  );

  const state = await reconcileOwnershipInPostgres(
    database,
    ['PLOT-ONE', 'PLOT-TWO'],
    readOwner,
  );

  assert.deepEqual(state.ownership['PLOT-ONE'], {
    owner: owners['PLOT-ONE'],
    blockNumber: 0,
    source: 'reconciliation',
  });
  assert.deepEqual(state.ownership['PLOT-TWO'], {
    owner: owners['PLOT-TWO'],
    blockNumber: 0,
    source: 'reconciliation',
  });
  assert.deepEqual(state.ownership['PLOT-EVENT'], {
    owner: owners['PLOT-ONE'],
    blockNumber: 81,
    source: 'event',
    transactionHash: eventHash,
    logIndex: 7,
  });
  assert.equal(typeof state.reconciledAt, 'string');
  assert.equal(eventOwnership.size, 1);
  assert.equal(reconciledOwnership.size, 2);

  await reconcileOwnershipInPostgres(database, ['PLOT-ONE', 'PLOT-TWO'], readOwner);

  assert.equal(eventOwnership.size, 1);
  assert.equal(eventOwnership.get('PLOT-EVENT')?.transaction_hash, eventHash);
  assert.equal(reconciledOwnership.size, 2);
  assert.equal(reconciledOwnership.get('PLOT-ONE')?.owner_wallet, owners['PLOT-ONE']);
  assert.equal(reconciledOwnership.get('PLOT-TWO')?.owner_wallet, owners['PLOT-TWO']);
  assert.equal(
    queries.filter((query) => query.sql.includes('INSERT INTO ownership_reconciled_state')).length,
    4,
  );
  const eventWrites = queries.filter((query) => query.sql.includes('INSERT INTO property_ownership'));
  assert.equal(eventWrites.length, 3);
  assert.ok(eventWrites.every((query) => query.values[0] === 'PLOT-EVENT'));
  assert.ok(queries.some((query) => query.sql.includes('INSERT INTO ownership_sync_state')));
  assert.equal(released(), true);
});

test('event identities retain the migration unique constraint semantics', async () => {
  const { database } = createDatabase();
  const client = await database.connect();
  await client.query(
    `INSERT INTO property_ownership
       (property_id, owner_wallet, block_number, transaction_hash, log_index)
     VALUES ($1, $2, $3, $4, $5)`,
    ['PLOT-A', '0x0000000000000000000000000000000000000001', 1, `0x${'a'.repeat(64)}`, 4],
  );
  await assert.rejects(
    client.query(
      `INSERT INTO property_ownership
         (property_id, owner_wallet, block_number, transaction_hash, log_index)
       VALUES ($1, $2, $3, $4, $5)`,
      ['PLOT-B', '0x0000000000000000000000000000000000000002', 1, `0x${'a'.repeat(64)}`, 4],
    ),
    { code: '23505' },
  );
});

test('new PostgreSQL ownership state starts empty without importing local JSON', async () => {
  const { database, queries } = createDatabase();

  const state = await readPostgresOwnershipSyncState(database);

  assert.deepEqual(state, {
    lastProcessedBlock: 0,
    reconciledAt: null,
    canonicalBlockHash: null,
    canonicalBlockHashes: {},
    ownership: {},
  });
  assert.ok(queries.some((query) => query.sql.includes('INSERT INTO ownership_sync_state')));
  assert.ok(queries.every((query) => !query.sql.includes('ownership-sync.json')));
});
