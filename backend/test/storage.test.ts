import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  createDocumentObjectStore,
  createS3DocumentObjectStore,
  ObjectStoreBinding,
  S3ObjectOperations,
} from '../object-store';
import {
  attachUploadCancellation,
  UploadCancellationRequest,
  UploadCancellationResponse,
  UploadConcurrencyLimiter,
} from '../upload-concurrency';
import { GetObjectCommandOutput, PutObjectCommand } from '@aws-sdk/client-s3';
import { initializeLocalStorage, isProductionRuntime } from '../local-storage';
import { OwnershipStorage, OwnershipSyncState } from '../ownership-storage';
import { Pool } from 'pg';
import { inspectFreshDatabase } from '../scripts/verify_fresh_database';

const binding: ObjectStoreBinding = {
  url: 'https://objects.example.test',
  bucket: 'property-documents',
  accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-key',
};

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'property-proof-storage-'));
}

test('Object Store uploads and retrieves private PDF bytes using the bound bucket', async () => {
  let uploaded: PutObjectCommand | undefined;
  let uploadedSignal: AbortSignal | undefined;
  const body = Buffer.from('%PDF-1.7\nunit test');
  const operations: S3ObjectOperations = {
    async put(command, signal) {
      uploaded = command;
      uploadedSignal = signal;
    },
    async get(command) {
      assert.equal(command.input.Bucket, binding.bucket);
      assert.equal(command.input.Key, 'documents/example.pdf');
      return {
        $metadata: {},
        Body: Readable.from(body) as GetObjectCommandOutput['Body'],
      };
    },
    async delete() {},
  };
  const store = createDocumentObjectStore(binding, operations);

  const controller = new AbortController();
  await store.put('documents/example.pdf', body, 'application/pdf', controller.signal);
  assert.equal(uploaded?.input.Bucket, binding.bucket);
  assert.equal(uploaded?.input.Key, 'documents/example.pdf');
  assert.equal(uploaded?.input.ContentType, 'application/pdf');
  assert.deepEqual(uploaded?.input.Body, body);
  assert.equal(uploadedSignal, controller.signal);
  controller.abort();
  assert.equal(uploadedSignal?.aborted, true);
  const retrieved = await store.get('documents/example.pdf');
  assert.ok(retrieved);
  const chunks: Buffer[] = [];
  for await (const chunk of retrieved) chunks.push(Buffer.from(chunk));
  assert.deepEqual(Buffer.concat(chunks), body);
});

test('Object Store reports a missing object and surfaces storage failures', async () => {
  const missingStore = createDocumentObjectStore(binding, {
    async put() {},
    async get() {
      const error = Object.assign(new Error('missing'), {
        name: 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      });
      throw error;
    },
    async delete() {},
  });
  assert.equal(await missingStore.get('documents/missing.pdf'), null);

  const failingStore = createDocumentObjectStore(binding, {
    async put() {
      throw new Error('storage unavailable');
    },
    async get() {
      throw new Error('storage unavailable');
    },
    async delete() {},
  });
  await assert.rejects(() => failingStore.put('documents/fail.pdf', Buffer.from('data'), 'application/pdf'));
  await assert.rejects(() => failingStore.get('documents/fail.pdf'), /storage unavailable/);
});

test('production Object Store requires HTTPS while development can use HTTP', () => {
  const operations: S3ObjectOperations = {
    async put() {},
    async get() {
      return { $metadata: {} };
    },
    async delete() {},
  };
  assert.throws(
    () => createDocumentObjectStore({ ...binding, url: 'http://objects.example.test' }, operations, true),
    /HTTPS is required/,
  );
  assert.throws(
    () => createS3DocumentObjectStore({ ...binding, url: 'http://objects.example.test' }, true),
    /HTTPS is required/,
  );
  assert.doesNotThrow(() => createDocumentObjectStore(binding, operations, true));
  assert.throws(() => createDocumentObjectStore({
    ...binding,
    url: 'http://127.0.0.1:9000',
  }, operations, true));
  assert.doesNotThrow(() => createDocumentObjectStore({
    ...binding,
    url: 'http://objects.example.test',
  }, operations, false));
});

test('upload concurrency leases reject excess work and release after validation and failure', async () => {
  const limiter = new UploadConcurrencyLimiter(2);
  const first = limiter.tryAcquire();
  const second = limiter.tryAcquire();
  assert.ok(first);
  assert.ok(second);
  assert.equal(limiter.tryAcquire(), null);

  first.release();
  first.release();
  assert.equal(limiter.activeCount, 1);
  second.cancel();
  assert.equal(limiter.activeCount, 0);

  for (const fail of [false, true]) {
    const lease = limiter.tryAcquire();
    assert.ok(lease);
    assert.equal(lease.canProcess(), true);
    try {
      if (fail) throw new Error('simulated storage failure');
    } catch {
      lease.release();
    } finally {
      lease.release();
    }
    assert.equal(limiter.activeCount, 0);
  }

});

test('upload leases release on request abort and premature response closure', () => {
  const limiter = new UploadConcurrencyLimiter(2);
  const request = new EventEmitter() as EventEmitter & UploadCancellationRequest;
  const response = Object.assign(new EventEmitter(), { writableEnded: false }) as
    EventEmitter & UploadCancellationResponse;

  const aborted = limiter.tryAcquire();
  assert.ok(aborted);
  assert.equal(aborted.canProcess(), true);
  attachUploadCancellation(aborted, request, response);
  request.emit('aborted');
  assert.equal(aborted.signal.aborted, true);
  assert.equal(aborted.canProcess(), false);
  assert.equal(limiter.activeCount, 0);
  aborted.release();
  assert.equal(limiter.activeCount, 0);

  const closed = limiter.tryAcquire();
  assert.ok(closed);
  assert.equal(closed.canProcess(), true);
  const closeRequest = new EventEmitter() as EventEmitter & UploadCancellationRequest;
  const closeResponse = Object.assign(new EventEmitter(), { writableEnded: false }) as
    EventEmitter & UploadCancellationResponse;
  attachUploadCancellation(closed, closeRequest, closeResponse);
  closeResponse.emit('close');
  assert.equal(closed.signal.aborted, true);
  assert.equal(closed.canProcess(), false);
  assert.equal(limiter.activeCount, 0);

  const completed = limiter.tryAcquire();
  assert.ok(completed);
  const completedRequest = new EventEmitter() as EventEmitter & UploadCancellationRequest;
  const completedResponse = Object.assign(new EventEmitter(), { writableEnded: true }) as
    EventEmitter & UploadCancellationResponse;
  attachUploadCancellation(completed, completedRequest, completedResponse);
  completedResponse.emit('close');
  assert.equal(completed.signal.aborted, false);
  assert.equal(limiter.activeCount, 1);
  completed.release();
  assert.equal(limiter.activeCount, 0);
});

test('Composer startup skips all legacy JSON initialization without NODE_ENV or a port', () => {
  const temp = temporaryDirectory();
  const root = path.join(temp, 'bundle');
  const paths = {
    production: isProductionRuntime(undefined, true, undefined),
    uploadsDir: path.join(root, 'uploads'),
    dataDir: path.join(root, 'data'),
    appsFile: path.join(root, 'data', 'lawyer-apps.json'),
    documentsFile: path.join(root, 'data', 'documents.json'),
    ownershipFile: path.join(root, 'data', 'ownership-sync.json'),
    assignmentsFile: path.join(root, 'data', 'document-access.json'),
  };

  initializeLocalStorage(paths);
  assert.equal(fs.existsSync(root), false);
  fs.rmSync(temp, { recursive: true, force: true });
});

test('local development initializes JSON and filesystem fallback storage', () => {
  const root = temporaryDirectory();
  const paths = {
    production: false,
    uploadsDir: path.join(root, 'uploads'),
    dataDir: path.join(root, 'data'),
    appsFile: path.join(root, 'data', 'lawyer-apps.json'),
    documentsFile: path.join(root, 'data', 'documents.json'),
    ownershipFile: path.join(root, 'data', 'ownership-sync.json'),
    assignmentsFile: path.join(root, 'data', 'document-access.json'),
  };
  try {
    initializeLocalStorage(paths);
    for (const file of [
      paths.appsFile,
      paths.documentsFile,
      paths.ownershipFile,
      paths.assignmentsFile,
    ]) {
      assert.equal(fs.existsSync(file), true);
    }
    assert.equal(fs.existsSync(paths.uploadsDir), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fresh database verification requires schema objects and empty application data tables', async () => {
  const pool = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes('pg_tables')) {
        return { rows: (values[0] as string[]).map((name) => ({ name })) };
      }
      if (sql.includes('pg_indexes')) {
        return { rows: (values[0] as string[]).map((name) => ({ name })) };
      }
      if (sql.includes('pg_constraint')) {
        return { rows: (values[0] as string[]).map((name) => ({ name })) };
      }
      return { rows: [{ count: '0' }] };
    },
  } as unknown as Pool;

  const report = await inspectFreshDatabase(pool);
  assert.equal(report.ready, true);
  assert.deepEqual(report.missingTables, []);
  assert.deepEqual(report.missingIndexes, []);
  assert.deepEqual(report.missingConstraints, []);
  assert.deepEqual(report.nonEmptyTables, []);
});

test('fresh database verification blocks non-empty legacy-capable tables', async () => {
  const pool = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes('pg_tables') || sql.includes('pg_indexes') || sql.includes('pg_constraint')) {
        return { rows: (values[0] as string[]).map((name) => ({ name })) };
      }
      const count = sql.includes('"documents"') ? '64'
        : sql.includes('"document_access_assignments"') ? '8'
          : '0';
      return { rows: [{ count }] };
    },
  } as unknown as Pool;

  const report = await inspectFreshDatabase(pool);
  assert.equal(report.ready, false);
  assert.deepEqual(report.nonEmptyTables, ['documents', 'document_access_assignments']);
});

test('PostgreSQL ownership initialization ignores stale local JSON state', async () => {
  const root = temporaryDirectory();
  const stateFile = path.join(root, 'ownership-sync.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    lastProcessedBlock: 800,
    reconciledAt: null,
    canonicalBlockHash: '0xlegacy',
    canonicalBlockHashes: { '800': '0xlegacy' },
    ownership: {
      'OLD-PROPERTY': {
        owner: '0x0000000000000000000000000000000000000001',
        blockNumber: 800,
        transactionHash: '0xlegacy',
        logIndex: 0,
      },
    },
  }));
  const statements: string[] = [];
  let startingBlock = 0;
  const pool = {
    async query(sql: string, values: unknown[] = []) {
      statements.push(sql);
      if (sql.includes('INSERT INTO ownership_sync_state')) {
        startingBlock = Number(values[0]);
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('FROM ownership_sync_state')) {
        return {
          rows: [{
            last_processed_block: String(startingBlock),
            reconciled_at: null,
            canonical_block_hash: null,
          }],
        };
      }
      return { rows: [] };
    },
  } as unknown as Pool;

  try {
    const storage = new OwnershipStorage(pool, stateFile);
    await storage.initializeFreshCheckpoint(950);
    const state = await storage.load();
    assert.equal(state.lastProcessedBlock, 949);
    assert.deepEqual(state.ownership, {});
    assert.equal(state.canonicalBlockHash, null);
    assert.ok(statements.every((sql) => !sql.includes('INSERT INTO property_ownership')));
    assert.ok(statements.every((sql) => !sql.includes('ownership-sync.json')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ownership synchronization state survives local persistence and checkpoint rewind', async () => {
  const root = temporaryDirectory();
  const stateFile = path.join(root, 'ownership-sync.json');
  const initialState: OwnershipSyncState = {
    lastProcessedBlock: 0,
    reconciledAt: null,
    canonicalBlockHash: null,
    canonicalBlockHashes: {},
    ownership: {},
  };
  fs.writeFileSync(stateFile, JSON.stringify(initialState));
  const storage = new OwnershipStorage(null, stateFile);
  const state = await storage.load();
  state.lastProcessedBlock = 12;
  state.canonicalBlockHash = '0xblock12';
  state.canonicalBlockHashes = { '11': '0xblock11', '12': '0xblock12' };
  state.ownership['PLOT-A'] = {
    owner: '0x0000000000000000000000000000000000000001',
    blockNumber: 12,
    transactionHash: '0xtransaction',
    logIndex: 0,
  };

  await storage.saveBatch(state, [], [
    { blockNumber: 11, blockHash: '0xblock11' },
    { blockNumber: 12, blockHash: '0xblock12' },
  ]);
  const rewound = await storage.rewind(await storage.load(), 12);
  const recovered = await storage.load();
  assert.equal(rewound.lastProcessedBlock, 11);
  assert.equal(recovered.lastProcessedBlock, 11);
  assert.equal(recovered.canonicalBlockHash, '0xblock11');
  assert.equal(recovered.canonicalBlockHashes['12'], undefined);
  assert.equal(recovered.ownership['PLOT-A'].owner, state.ownership['PLOT-A'].owner);
  fs.rmSync(root, { recursive: true, force: true });
});

test('PostgreSQL ownership batches are transactional and can recover after a rewind', async () => {
  const statements: string[] = [];
  const ownerRow = {
    property_id: 'PLOT-A',
    owner_wallet: '0x0000000000000000000000000000000000000002',
    block_number: '11',
    transaction_hash: '0xtransaction',
    log_index: 1,
  };
  const hashRows = [
    { block_number: '10', block_hash: '0xblock10' },
    { block_number: '11', block_hash: '0xblock11' },
  ];
  const client = {
    async query(sql: string) {
      statements.push(sql.trim().split(/\s+/).slice(0, 4).join(' '));
      if (sql.includes('INSERT INTO ownership_event_dedup')) {
        return { rowCount: 1, rows: [{ transaction_hash: '0xtransaction' }] };
      }
      if (sql.includes('SELECT property_id, owner_wallet')) {
        return { rowCount: 1, rows: [ownerRow] };
      }
      if (sql.includes('SELECT block_number, block_hash')) {
        return { rowCount: hashRows.length, rows: hashRows };
      }
      return { rowCount: 1, rows: [] };
    },
    release() {},
  };
  const pool = {
    async connect() {
      return client;
    },
    async query(sql: string) {
      if (sql.includes('FROM ownership_sync_state')) {
        return {
          rowCount: 1,
          rows: [{
            last_processed_block: '12',
            reconciled_at: null,
            canonical_block_hash: '0xblock12',
          }],
        };
      }
      if (sql.includes('FROM property_ownership')) {
        return { rowCount: 1, rows: [ownerRow] };
      }
      return { rowCount: hashRows.length, rows: hashRows };
    },
  } as unknown as Pool;
  const storage = new OwnershipStorage(pool, 'unused-in-postgres-mode.json');
  const state: OwnershipSyncState = {
    lastProcessedBlock: 12,
    reconciledAt: null,
    canonicalBlockHash: '0xblock12',
    canonicalBlockHashes: { '11': '0xblock11', '12': '0xblock12' },
    ownership: {},
  };
  const events = [{
    propertyId: 'PLOT-A',
    owner: ownerRow.owner_wallet,
    blockNumber: 11,
    transactionHash: ownerRow.transaction_hash,
    logIndex: 1,
    blockHash: '0xblock11',
  }];
  assert.equal(await storage.saveBatch(state, events, [
    { blockNumber: 11, blockHash: '0xblock11' },
    { blockNumber: 12, blockHash: '0xblock12' },
  ]), 1);
  assert.equal(statements[0], 'BEGIN');
  assert.ok(statements.some((statement) => statement.startsWith('INSERT INTO ownership_event_dedup')));
  assert.ok(statements.some((statement) => statement.startsWith('INSERT INTO property_ownership')));
  assert.equal(statements[statements.length - 1], 'COMMIT');

  const recovered = await storage.rewind(await storage.load(), 12);
  assert.equal(recovered.lastProcessedBlock, 11);
  assert.equal(recovered.canonicalBlockHash, '0xblock11');
  assert.equal(recovered.ownership['PLOT-A'].owner, ownerRow.owner_wallet);
  assert.ok(statements.some((statement) => statement.startsWith('DELETE FROM ownership_event_dedup')));
  assert.ok(statements.some((statement) => statement.startsWith('INSERT INTO property_ownership')));
});
