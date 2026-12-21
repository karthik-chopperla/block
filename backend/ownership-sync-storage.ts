export interface OwnershipSyncState {
  lastProcessedBlock: number;
  reconciledAt: string | null;
  canonicalBlockHash: string | null;
  canonicalBlockHashes: Record<string, string>;
  ownership: Record<string, {
    owner: string;
    blockNumber: number;
    source?: 'event' | 'reconciliation';
    transactionHash?: string;
    logIndex?: number;
  }>;
}

export interface OwnershipQueryResult {
  rows: Record<string, unknown>[];
}

export interface OwnershipQueryable {
  query(sql: string, values?: unknown[]): Promise<OwnershipQueryResult>;
}

export interface OwnershipDatabase extends OwnershipQueryable {
  connect(): Promise<OwnershipDatabaseClient>;
}

export interface OwnershipDatabaseClient extends OwnershipQueryable {
  release(): void;
}

const EMPTY_OWNERSHIP_SYNC_STATE: OwnershipSyncState = {
  lastProcessedBlock: 0,
  reconciledAt: null,
  canonicalBlockHash: null,
  canonicalBlockHashes: {},
  ownership: {},
};

function databaseNumber(value: unknown, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`invalid ownership sync database value: ${field}`);
  }
  return parsed;
}

function databaseString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`invalid ownership sync database value: ${field}`);
  }
  return value.trim();
}

function nullableTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('invalid ownership sync database value: reconciled_at');
  }
  return parsed.toISOString();
}

export async function readPostgresOwnershipSyncState(
  database: OwnershipQueryable,
): Promise<OwnershipSyncState> {
  await database.query(
    `INSERT INTO ownership_sync_state (id)
     VALUES (1)
     ON CONFLICT (id) DO NOTHING`,
  );
  const stateResult = await database.query(
    `SELECT last_processed_block, reconciled_at, canonical_block_hash
       FROM ownership_sync_state
      WHERE id = 1`,
  );
  const ownershipResult = await database.query(
    `SELECT property_id, owner_wallet, block_number, transaction_hash, log_index
       FROM property_ownership`,
  );
  const reconciledOwnershipResult = await database.query(
    `SELECT property_id, owner_wallet, block_number
       FROM ownership_reconciled_state`,
  );
  const blockHashResult = await database.query(
    `SELECT block_number, block_hash
       FROM ownership_block_hashes`,
  );

  const stateRow = stateResult.rows[0];
  const state: OwnershipSyncState = {
    ...EMPTY_OWNERSHIP_SYNC_STATE,
    lastProcessedBlock: stateRow
      ? databaseNumber(stateRow.last_processed_block, 'last_processed_block')
      : 0,
    reconciledAt: nullableTimestamp(stateRow?.reconciled_at),
    canonicalBlockHash: stateRow?.canonical_block_hash == null
      ? null
      : databaseString(stateRow.canonical_block_hash, 'canonical_block_hash'),
    canonicalBlockHashes: {},
    ownership: {},
  };

  for (const row of ownershipResult.rows) {
    const propertyId = databaseString(row.property_id, 'property_id');
    state.ownership[propertyId] = {
      owner: databaseString(row.owner_wallet, 'owner_wallet').toLowerCase(),
      blockNumber: databaseNumber(row.block_number, 'block_number'),
      source: 'event',
      transactionHash: databaseString(row.transaction_hash, 'transaction_hash'),
      logIndex: databaseNumber(row.log_index, 'log_index'),
    };
  }

  for (const row of reconciledOwnershipResult.rows) {
    const propertyId = databaseString(row.property_id, 'property_id');
    state.ownership[propertyId] = {
      owner: databaseString(row.owner_wallet, 'owner_wallet').toLowerCase(),
      blockNumber: databaseNumber(row.block_number, 'block_number'),
      source: 'reconciliation',
    };
  }

  for (const row of blockHashResult.rows) {
    const blockNumber = databaseNumber(row.block_number, 'block_number');
    state.canonicalBlockHashes[String(blockNumber)] =
      databaseString(row.block_hash, 'block_hash');
  }

  return state;
}

export async function writePostgresOwnershipSyncState(
  database: OwnershipDatabase,
  state: OwnershipSyncState,
): Promise<void> {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO ownership_sync_state
         (id, last_processed_block, reconciled_at, canonical_block_hash)
       VALUES (1, $1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET
         last_processed_block = EXCLUDED.last_processed_block,
         reconciled_at = EXCLUDED.reconciled_at,
         canonical_block_hash = EXCLUDED.canonical_block_hash`,
      [state.lastProcessedBlock, state.reconciledAt, state.canonicalBlockHash],
    );

    for (const [propertyId, record] of Object.entries(state.ownership)) {
      if (record.source === 'reconciliation') {
        await client.query(
          `INSERT INTO ownership_reconciled_state
             (property_id, owner_wallet, block_number, reconciled_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (property_id) DO UPDATE SET
             owner_wallet = EXCLUDED.owner_wallet,
             block_number = EXCLUDED.block_number,
             reconciled_at = now()`,
          [propertyId, record.owner, record.blockNumber],
        );
        continue;
      }

      if (
        typeof record.transactionHash !== 'string'
        || !Number.isSafeInteger(record.logIndex)
        || (record.logIndex ?? -1) < 0
      ) {
        throw new Error(`invalid ownership event identity: ${propertyId}`);
      }
      await client.query(
        `DELETE FROM ownership_reconciled_state
          WHERE property_id = $1`,
        [propertyId],
      );
      await client.query(
        `INSERT INTO property_ownership
           (property_id, owner_wallet, block_number, transaction_hash, log_index)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (property_id) DO UPDATE SET
           owner_wallet = EXCLUDED.owner_wallet,
           block_number = EXCLUDED.block_number,
           transaction_hash = EXCLUDED.transaction_hash,
           log_index = EXCLUDED.log_index,
           updated_at = now()`,
        [
          propertyId,
          record.owner,
          record.blockNumber,
          record.transactionHash,
          record.logIndex,
        ],
      );
    }

    for (const [blockNumberText, blockHash] of Object.entries(state.canonicalBlockHashes)) {
      const blockNumber = databaseNumber(blockNumberText, 'canonical block number');
      await client.query(
        `INSERT INTO ownership_block_hashes
           (block_number, block_hash, finality_confirmed)
         VALUES ($1, $2, true)
         ON CONFLICT (block_number) DO UPDATE SET
           block_hash = EXCLUDED.block_hash,
           finality_confirmed = EXCLUDED.finality_confirmed,
           processed_at = now()`,
        [blockNumber, blockHash],
      );
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function reconcileOwnershipInPostgres(
  database: OwnershipDatabase,
  propertyIds: string[],
  readCurrentOwner: (propertyId: string) => Promise<string | null>,
): Promise<OwnershipSyncState> {
  const state = await readPostgresOwnershipSyncState(database);
  for (const propertyId of propertyIds) {
    const owner = await readCurrentOwner(propertyId);
    if (!owner) continue;
    state.ownership[propertyId] = {
      owner: owner.toLowerCase(),
      blockNumber: state.lastProcessedBlock,
      source: 'reconciliation',
    };
  }
  state.reconciledAt = new Date().toISOString();
  await writePostgresOwnershipSyncState(database, state);
  return state;
}
