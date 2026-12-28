import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { PDFDocument } from 'pdf-lib';
import { Wallet } from 'ethers';
import { Pool } from 'pg';
import supertest from 'supertest';
import {
  ComposerS3Binding,
  createS3DocumentObjectStore,
  documentObjectKey,
  PrivateDocumentObjectStore,
} from '../document-object-store';
import {
  sha256Document,
  verifyDocumentBytes,
} from '../document-lifecycle';
import { assertPostgres17TestTarget } from './postgres-test-config';

const endpoint = process.env.OBJECT_STORE_TEST_ENDPOINT!;
const bucket = process.env.OBJECT_STORE_TEST_BUCKET!;
const accessKeyId = process.env.OBJECT_STORE_TEST_ACCESS_KEY!;
const secretAccessKey = process.env.OBJECT_STORE_TEST_SECRET_KEY!;
const databaseUrl = process.env.POSTGRES_TEST_DATABASE_URL!;
const binding: ComposerS3Binding = {
  url: endpoint,
  bucket,
  accessKeyId,
  secretAccessKey,
};
const store = createS3DocumentObjectStore(binding);
const sdkClient = new S3Client({
  region: 'us-east-1',
  endpoint,
  forcePathStyle: true,
  credentials: { accessKeyId, secretAccessKey },
});
const createdKeys = new Set<string>();
let baselineKeys = new Set<string>();
let pool: Pool;
let server: typeof import('../server') | undefined;
let restoreStorage: (() => void) | undefined;
let adminCookie = '';
let citizenCookie = '';
let unauthorizedCookie = '';
const browserOrigin = 'http://127.0.0.1:4200';

async function readStream(stream: Readable | null): Promise<Buffer | null> {
  if (!stream) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function listDocumentKeys(): Promise<Set<string>> {
  const keys = new Set<string>();
  let continuationToken: string | undefined;
  do {
    const page = await sdkClient.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: 'documents/',
      MaxKeys: 1000,
      ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
    }));
    for (const object of page.Contents ?? []) {
      if (typeof object.Key === 'string') keys.add(object.Key);
    }
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);
  return keys;
}

function newKey(): string {
  const key = documentObjectKey(randomUUID());
  createdKeys.add(key);
  return key;
}

async function validPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]);
  return Buffer.from(await pdf.save());
}

async function authenticate(
  wallet: { address: string; signMessage(message: string): Promise<string> },
  request: ReturnType<typeof supertest>,
): Promise<string> {
  const challenge = await request
    .post('/api/auth/challenge')
    .set('Origin', browserOrigin)
    .send({ address: wallet.address });
  assert.equal(challenge.status, 200);
  const signature = await wallet.signMessage(challenge.body.message);
  const verified = await request
    .post('/api/auth/verify')
    .set('Origin', browserOrigin)
    .send({ address: wallet.address, signature });
  assert.equal(verified.status, 200);
  assert.equal('token' in verified.body, false);
  return String(verified.headers['set-cookie'][0]).split(';')[0];
}

async function uploadPdf(
  request: ReturnType<typeof supertest>,
  cookie: string,
  pdf: Buffer,
  filename: string,
) {
  const response = await request
    .post('/api/files/upload')
    .set('Origin', browserOrigin)
    .set('Cookie', cookie)
    .attach('file', pdf, { filename, contentType: 'application/pdf' });
  if (typeof response.body?.documentId === 'string') {
    createdKeys.add(documentObjectKey(response.body.documentId));
  } else {
    const reservation = await pool.query(
      `SELECT storage_filename FROM documents
        WHERE original_name = $1 ORDER BY uploaded_at DESC LIMIT 1`,
      [filename],
    );
    if (reservation.rows[0]) createdKeys.add(String(reservation.rows[0].storage_filename));
  }
  return response;
}

function unusedLocalStore(): PrivateDocumentObjectStore {
  return createS3DocumentObjectStore({
    ...binding,
    url: 'https://127.0.0.1:9444',
  });
}

before(async () => {
  assert.equal(process.env.OBJECT_STORE_TEST_CONFIRMATION, 'LOCAL_MINIO_OBJECT_STORE_TEST_ONLY');
  assert.equal(endpoint, 'https://127.0.0.1:9443');
  assert.equal(bucket, 'property-proof-object-store-test');
  assert.ok(accessKeyId.startsWith('pp_test_'));
  assert.ok(secretAccessKey.startsWith('pp_test_'));
  assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '0');
  assert.ok(process.env.OBJECT_STORE_TEST_RUN_ID);

  baselineKeys = await listDocumentKeys();
  pool = new Pool({ connectionString: databaseUrl, max: 3 });
  await assertPostgres17TestTarget(pool);
  const migration = readFileSync(
    path.join(__dirname, '..', 'migrations', '001_round5_postgres.sql'),
    'utf8',
  );
  const authChallengeMigration = readFileSync(
    path.join(__dirname, '..', 'migrations', '003_auth_challenges.sql'),
    'utf8',
  );
  await pool.query(migration);
  await pool.query(authChallengeMigration);

  const admin = Wallet.createRandom();
  const citizen = Wallet.createRandom();
  const unauthorized = Wallet.createRandom();
  process.env.ADMIN_ADDRESS = admin.address.toLowerCase();
  server = await import('../server');
  server.configureLawyerRoleVerifierForTests(async () => false);
  restoreStorage = server.configureDocumentStorageForTests(store, null);
  const request = supertest(server.app);
  adminCookie = await authenticate(admin, request);
  citizenCookie = await authenticate(citizen, request);
  unauthorizedCookie = await authenticate(unauthorized, request);
});

after(async () => {
  try {
    if (server && adminCookie) {
      await supertest(server.app).post('/api/auth/logout')
        .set('Origin', browserOrigin).set('Cookie', adminCookie);
    }
    if (server && citizenCookie) {
      await supertest(server.app).post('/api/auth/logout')
        .set('Origin', browserOrigin).set('Cookie', citizenCookie);
    }
    if (server && unauthorizedCookie) {
      await supertest(server.app).post('/api/auth/logout')
        .set('Origin', browserOrigin).set('Cookie', unauthorizedCookie);
    }
  } finally {
    try {
      restoreStorage?.();
      for (const key of createdKeys) await store.delete(key);
      const afterCleanup = await listDocumentKeys();
      assert.deepEqual([...afterCleanup].sort(), [...baselineKeys].sort());
    } finally {
      if (server) await server.closePostgresPoolForTests();
      if (pool) await pool.end();
      sdkClient.destroy();
    }
  }
});

test('real S3 adapter stores, retrieves, verifies metadata, paginates, and deletes only its object', async () => {
  const pdf = await validPdf();
  const key = newKey();
  const siblingKey = newKey();
  const hash = sha256Document(pdf);

  await store.put(key, pdf, 'application/pdf');
  await store.put(siblingKey, pdf, 'application/pdf');
  const head = await sdkClient.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  assert.equal(head.ContentType, 'application/pdf');
  assert.equal(head.ContentLength, pdf.length);

  const firstRead = await readStream(await store.get(key));
  assert.deepEqual(firstRead, pdf);
  assert.equal(verifyDocumentBytes(firstRead!, hash, pdf.length).valid, true);
  const repeatedRead = await readStream(await store.get(key));
  assert.deepEqual(repeatedRead, pdf);
  assert.equal(verifyDocumentBytes(repeatedRead!, hash, pdf.length).valid, true);

  const page = await store.list('documents/', undefined, 1000);
  assert.ok(page.objects.some((object) => object.key === key));
  await store.delete(key);
  assert.equal(await store.get(key), null);
  assert.deepEqual(await readStream(await store.get(siblingKey)), pdf);
});

test('real S3 adapter reports missing objects and propagates an unavailable loopback service', async () => {
  assert.equal(await store.get(newKey()), null);
  const unavailable = unusedLocalStore();
  await assert.rejects(
    unavailable.put(newKey(), await validPdf(), 'application/pdf'),
  );
  await assert.rejects(unavailable.get(newKey()));
});

test('real MinIO rejects an invalid oversized object key and accepts a retry with a valid key', async () => {
  const pdf = await validPdf();
  await assert.rejects(
    store.put(`documents/${'x'.repeat(1025)}`, pdf, 'application/pdf'),
  );
  const key = newKey();
  await store.put(key, pdf, 'application/pdf');
  assert.deepEqual(await readStream(await store.get(key)), pdf);
});

test('actual S3 Express/PostgreSQL lifecycle covers upload, authorization, integrity, missing, archive, and retry cleanup', async () => {
  assert.ok(server);
  const request = supertest(server.app);
  const pdf = await validPdf();

  const uploaded = await uploadPdf(request, citizenCookie, pdf, 'proof.pdf');
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  const documentId = uploaded.body.documentId as string;
  const objectKey = documentObjectKey(documentId);
  assert.equal(uploaded.body.localIntegrity, 'verified');
  assert.equal(uploaded.body.blockchainVerification, 'not_checked');

  const metadata = await pool.query(
    `SELECT lifecycle_status, content_hash, size_bytes, mime_type
       FROM documents WHERE id = $1`,
    [documentId],
  );
  assert.equal(metadata.rows[0].lifecycle_status, 'active');
  assert.equal(metadata.rows[0].content_hash, sha256Document(pdf));
  assert.equal(Number(metadata.rows[0].size_bytes), pdf.length);
  assert.equal(metadata.rows[0].mime_type, 'application/pdf');
  const head = await sdkClient.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey }));
  assert.equal(head.ContentType, 'application/pdf');

  const listing = await request.get('/api/documents')
    .set('Origin', browserOrigin)
    .set('Cookie', citizenCookie);
  assert.equal(listing.status, 200);
  assert.ok(listing.body.documents.some((document: { id: string }) => document.id === documentId));

  const downloaded = await request.get(`/api/documents/${documentId}?disposition=inline`)
    .set('Origin', browserOrigin)
    .set('Cookie', citizenCookie)
    .buffer(true)
    .parse((response, callback) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      response.on('end', () => callback(null, Buffer.concat(chunks)));
    });
  assert.equal(downloaded.status, 200);
  assert.deepEqual(downloaded.body, pdf);
  assert.equal(downloaded.headers['x-document-integrity'], 'sha256-verified');
  const integrity = await request.get(`/api/documents/${documentId}/integrity`)
    .set('Origin', browserOrigin)
    .set('Cookie', citizenCookie);
  assert.equal(integrity.status, 200);
  assert.equal(integrity.body.byteIntegrity, 'verified');
  assert.equal(integrity.body.blockchainVerification.status, 'not_applicable');

  const unauthorized = await request.get(`/api/documents/${documentId}`)
    .set('Origin', browserOrigin)
    .set('Cookie', unauthorizedCookie);
  assert.equal(unauthorized.status, 403);

  const archived = await request.delete(`/api/documents/${documentId}`)
    .set('Origin', browserOrigin)
    .set('Cookie', citizenCookie)
    .send({ reason: 'integration test retention' });
  assert.equal(archived.status, 200);
  assert.equal(archived.body.lifecycleStatus, 'archived');
  assert.deepEqual(await readStream(await store.get(objectKey)), pdf);
  const archiveAudit = await pool.query(
    `SELECT action, new_status FROM document_lifecycle_events
      WHERE document_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
    [documentId],
  );
  assert.equal(archiveAudit.rows[0].action, 'archived');
  assert.equal(archiveAudit.rows[0].new_status, 'archived');

  const corrupted = await uploadPdf(request, citizenCookie, pdf, 'corrupted-case.pdf');
  assert.equal(corrupted.status, 201);
  const corruptedKey = documentObjectKey(corrupted.body.documentId);
  await sdkClient.send(new PutObjectCommand({
    Bucket: bucket,
    Key: corruptedKey,
    Body: Buffer.concat([pdf, Buffer.from('tampered')]),
    ContentType: 'application/pdf',
  }));
  const corruptedDownload = await request.get(`/api/documents/${corrupted.body.documentId}`)
    .set('Origin', browserOrigin)
    .set('Cookie', citizenCookie);
  assert.equal(corruptedDownload.status, 502);
  const corruptedState = await pool.query(
    'SELECT lifecycle_status FROM documents WHERE id = $1',
    [corrupted.body.documentId],
  );
  assert.equal(corruptedState.rows[0].lifecycle_status, 'integrity_failed');

  const missing = await uploadPdf(request, citizenCookie, pdf, 'missing-case.pdf');
  assert.equal(missing.status, 201);
  const missingKey = documentObjectKey(missing.body.documentId);
  await store.delete(missingKey);
  const missingDownload = await request.get(`/api/documents/${missing.body.documentId}`)
    .set('Origin', browserOrigin)
    .set('Cookie', citizenCookie);
  assert.equal(missingDownload.status, 410);
  const missingState = await pool.query(
    'SELECT lifecycle_status FROM documents WHERE id = $1',
    [missing.body.documentId],
  );
  assert.equal(missingState.rows[0].lifecycle_status, 'missing');

  const restoreUnavailableStorage = server.configureDocumentStorageForTests(
    unusedLocalStore(),
    null,
  );
  const failedUpload = await uploadPdf(request, citizenCookie, pdf, 'retry-case.pdf');
  assert.equal(failedUpload.status, 503);
  restoreUnavailableStorage();

  const failedRows = await pool.query(
    `SELECT id, lifecycle_status, storage_filename FROM documents
      WHERE lifecycle_status = 'upload_failed' AND original_name = 'retry-case.pdf'
      ORDER BY uploaded_at DESC LIMIT 1`,
  );
  assert.equal(failedRows.rowCount, 1);
  const failedDocumentId = String(failedRows.rows[0].id);
  const failedObjectKey = String(failedRows.rows[0].storage_filename);
  assert.ok(failedDocumentId);
  const failedQueue = await pool.query(
    'SELECT status FROM document_object_cleanup_queue WHERE object_key = $1',
    [failedObjectKey],
  );
  assert.equal(failedQueue.rows[0].status, 'pending');

  const retryCleanup = await request.post('/api/admin/documents/reconcile')
    .set('Origin', browserOrigin)
    .set('Cookie', adminCookie);
  assert.equal(retryCleanup.status, 200, JSON.stringify(retryCleanup.body));
  const completedQueue = await pool.query(
    'SELECT status FROM document_object_cleanup_queue WHERE object_key = $1',
    [failedObjectKey],
  );
  assert.equal(completedQueue.rows[0].status, 'completed');
  assert.equal(await store.get(failedObjectKey), null);
});

test('real adapter duplicate keys follow S3 overwrite semantics without duplicate listing entries', async () => {
  const key = newKey();
  const first = await validPdf();
  const second = Buffer.concat([await validPdf(), Buffer.from('\n')]);
  await store.put(key, first, 'application/pdf');
  await store.put(key, second, 'application/pdf');
  assert.deepEqual(await readStream(await store.get(key)), second);
  const listing = await store.list(key);
  assert.equal(listing.objects.filter((object) => object.key === key).length, 1);
});
