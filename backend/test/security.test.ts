import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import supertest from 'supertest';
import { Wallet } from 'ethers';
import { PDFDocument } from 'pdf-lib';
import type { AuthChallengeStore } from '../auth-challenges';
import { PrivateDocumentObjectStore } from '../document-object-store';

let app: any;
let request: any;
let mutateApplications: any;
let readApps: any;
let sessionCookieSameSite: (production?: boolean) => 'Lax' | 'None';
let configureReverseProxyTrust: (application: any, nodeEnvironment?: string, tlsTermination?: string) => void;
let formatPropertySyncError: (error: unknown) => { name: string; code: string | undefined; message: string };
let formatRoleLookupError: (error: unknown) => { name: string; code: string | undefined; message: string };
let formatSessionStorageError: (error: unknown) => { name: string; code: string | undefined };
let configureSessionPersistenceForTests: (
  persist: (tokenHash: string, address: string, expiresAt: number) => Promise<void>,
) => () => void;
let configureAuthChallengeStoreForTests: (store: AuthChallengeStore) => () => void;
let configureSessionRoleLookupTimeoutForTests: (timeoutMs: number) => () => void;
let configureRoleLookupForTests: (verifiers: {
  admin?: (address: string) => Promise<boolean | 'verified-admin' | 'verified-not-admin' | 'unknown'>;
  lawyer?: (address: string) => Promise<boolean>;
  applications?: () => Promise<any[]>;
}) => () => void;
const browserOrigin = 'http://127.0.0.1:4200';
const storedObjects = new Map<string, Buffer>();
const storedDocuments = new Map<string, any>();
const documentLifecycleEvents: Array<Record<string, unknown> & { documentId: string }> = [];
let objectGetCount = 0;

async function testPdf(): Promise<Buffer> {
  const document = await PDFDocument.create();
  document.addPage();
  return Buffer.from(await document.save());
}

before(async () => {
  process.env.NODE_ENV = 'test';
  delete process.env.DATABASE_URL;
  delete process.env.DATABASE_SSL;
  delete process.env.COMPOSER_DB_URL;
  process.env.RPC_URL = 'http://127.0.0.1:1';
  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
  const server = await import('../server');
  ({
    app,
    mutateApplications,
    readApps,
    sessionCookieSameSite,
    configureReverseProxyTrust,
    formatPropertySyncError,
    formatRoleLookupError,
    formatSessionStorageError,
    configureSessionPersistenceForTests,
    configureAuthChallengeStoreForTests,
    configureSessionRoleLookupTimeoutForTests,
    configureRoleLookupForTests,
  } = server);
  const testChallenges = new Map<string, { nonce: string; expiresAt: number }>();
  configureAuthChallengeStoreForTests({
    async create(address, nonce, expiresInMs) {
      testChallenges.set(address, { nonce, expiresAt: Date.now() + expiresInMs });
    },
    async get(address) {
      const challenge = testChallenges.get(address);
      if (!challenge || challenge.expiresAt <= Date.now()) {
        testChallenges.delete(address);
        return null;
      }
      return challenge;
    },
    async consume(address, nonce) {
      const challenge = testChallenges.get(address);
      if (!challenge || challenge.nonce !== nonce || challenge.expiresAt <= Date.now()) {
        testChallenges.delete(address);
        return false;
      }
      testChallenges.delete(address);
      return true;
    },
  });
  server.configureLawyerRoleVerifierForTests(async () => false);
  const objectStore: PrivateDocumentObjectStore = {
    async put(key, body) {
      storedObjects.set(key, Buffer.from(body));
    },
    async get(key) {
      objectGetCount += 1;
      const body = storedObjects.get(key);
      return body ? Readable.from([body]) : null;
    },
    async delete(key) {
      storedObjects.delete(key);
    },
    async checkAvailability() {},
    async list() {
      return {
        objects: [...storedObjects.keys()].map((key) => ({ key, lastModified: new Date() })),
        continuationToken: null,
      };
    },
  };
  server.configureDocumentStorageForTests(objectStore, {
    async insert(document) {
      storedDocuments.set(document.id, document);
    },
    async updateLifecycle(documentId, patch) {
      const document = storedDocuments.get(documentId);
      if (!document) throw new Error('document not found');
      storedDocuments.set(documentId, { ...document, ...patch });
    },
    async addLifecycleEvent(event) {
      documentLifecycleEvents.push({ ...event });
    },
    async listEvents(documentId) {
      return documentLifecycleEvents.filter((event) => event.documentId === documentId) as any[];
    },
    async find(documentId) {
      return storedDocuments.get(documentId) ?? null;
    },
    async list() {
      return [...storedDocuments.values()];
    },
  });
  request = supertest(app);
});

async function authenticateBrowser(wallet: Pick<Wallet, 'address' | 'signMessage'>): Promise<string> {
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

test('session probe returns authenticated address and admin role', async () => {
  const wallet = Wallet.createRandom();
  const adminAddress = wallet.address;
  process.env.ADMIN_ADDRESS = adminAddress;
  const challenge = await request.post('/api/auth/challenge').send({ address: adminAddress });
  const signature = await wallet.signMessage(challenge.body.message);
  const session = await request.post('/api/auth/verify').send({
    address: adminAddress,
    signature,
  });
  assert.equal(session.status, 200);

  const probe = await request
    .get('/api/auth/session')
    .set('Authorization', `Bearer ${session.body.token}`);
  assert.equal(probe.status, 200);
  assert.equal(probe.body.address, adminAddress.toLowerCase());
  assert.equal(probe.body.role, 'admin');
  assert.equal(typeof probe.body.expiresAt, 'number');
  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
});

test('session role lookup timeout returns 503 promptly with safe diagnostics', async () => {
  const wallet = Wallet.createRandom();
  const restoreTimeout = configureSessionRoleLookupTimeoutForTests(20);
  const restoreRoleLookup = configureRoleLookupForTests({
    admin: () => new Promise(() => {}),
  });
  const originalConsoleError = console.error;
  const logs: unknown[][] = [];
  console.error = (...args: unknown[]) => { logs.push(args); };
  try {
    const cookie = await authenticateBrowser(wallet);
    const response = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', cookie);
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { error: 'role lookup unavailable' });
    const logged = JSON.stringify(logs);
    assert.match(logged, /authentication session role lookup timed out/);
    assert.match(logged, /"stage":"admin"/);
    assert.doesNotMatch(logged, new RegExp(`${wallet.address}|${cookie.split('=')[1]}`));
  } finally {
    console.error = originalConsoleError;
    restoreRoleLookup();
    restoreTimeout();
  }
});

test('health remains a liveness check and readiness fails closed without PostgreSQL', async () => {
  const health = await request.get('/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { ok: true, service: 'property-proof-backend' });

  const readiness = await request.get('/api/ready');
  assert.equal(readiness.status, 503);
  assert.deepEqual(readiness.body, { ready: false, service: 'property-proof-backend' });
});

test('valid wallet challenges can be consumed only once', async () => {
  const wallet = Wallet.createRandom();
  const challenge = await request.post('/api/auth/challenge').send({ address: wallet.address });
  assert.equal(challenge.status, 200);
  const signature = await wallet.signMessage(challenge.body.message);

  const firstVerification = await request.post('/api/auth/verify').send({
    address: wallet.address,
    signature,
  });
  const replay = await request.post('/api/auth/verify').send({
    address: wallet.address,
    signature,
  });

  assert.equal(firstVerification.status, 200);
  assert.equal(replay.status, 401);
});

test('challenge persistence failures fail closed with 503', async () => {
  const restoreStore = configureAuthChallengeStoreForTests({
    async create() {
      throw new Error('test database unavailable');
    },
    async get() {
      throw new Error('test database unavailable');
    },
    async consume() {
      throw new Error('test database unavailable');
    },
  });

  try {
    const response = await request
      .post('/api/auth/challenge')
      .send({ address: Wallet.createRandom().address });
    assert.equal(response.status, 503);
  } finally {
    restoreStore();
  }
});

test('session persistence failures return 503 and log only safe database diagnostics', async () => {
  const wallet = Wallet.createRandom();
  const challenge = await request
    .post('/api/auth/challenge')
    .send({ address: wallet.address });
  const signature = await wallet.signMessage(challenge.body.message);
  const secretMessage = [
    'postgresql://db-user:db-password@example.test/propertyproof',
    'Bearer secret-session-token',
    'privateKey=0123456789abcdef0123456789abcdef0123456789abcdef',
  ].join(' ');
  const persistenceError = Object.assign(new Error(secretMessage), { code: '28P01' });
  const restorePersistence = configureSessionPersistenceForTests(async () => {
    throw persistenceError;
  });
  const originalConsoleError = console.error;
  const diagnostics: unknown[][] = [];
  console.error = (...values: unknown[]) => diagnostics.push(values);
  try {
    const response = await request
      .post('/api/auth/verify')
      .set('Origin', browserOrigin)
      .send({ address: wallet.address, signature });

    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { error: 'session storage unavailable' });
    assert.equal(response.headers['set-cookie'], undefined);
    assert.deepEqual(formatSessionStorageError(persistenceError), {
      name: 'DatabaseError',
      code: '28P01',
    });
    const logged = JSON.stringify(diagnostics);
    assert.match(logged, /28P01/);
    assert.doesNotMatch(logged, /db-password|secret-session-token|privateKey|postgresql:\/\//i);
    assert.doesNotMatch(logged, new RegExp(wallet.address, 'i'));
  } finally {
    console.error = originalConsoleError;
    restorePersistence();
  }
});

test('startup diagnostics omit bearer tokens, cookies, credentials, and raw connection details', () => {
  const error = Object.assign(
    new Error([
      'Authorization: Bearer auth-token-secret',
      'Proxy-Authorization: Bearer proxy-token-secret',
      'Cookie: session=cookie-secret',
      'postgresql://db-user:db-password@database.example.test/propertyproof',
    ].join('; ')),
    {
      code: 'ENOTFOUND',
      headers: {
        authorization: 'Bearer header-token-secret',
        cookie: 'session=header-cookie-secret',
      },
      connectionString: 'postgresql://another-user:another-password@db.example.test/app',
    },
  );
  const formatted = formatSessionStorageError(error);
  const logged = JSON.stringify(['backend startup failed', formatted]);

  assert.deepEqual(formatted, { name: 'DatabaseError', code: 'ENOTFOUND' });
  assert.doesNotMatch(
    logged,
    /auth-token-secret|proxy-token-secret|cookie-secret|db-password|header-token-secret|header-cookie-secret|another-password|postgresql:\/\//i,
  );
});

test('mocked Express acceptance: browser session, lawyer application decision, PDF lifecycle, and access controls', async () => {
  const previousAdmin = process.env.ADMIN_ADDRESS;
  const admin = Wallet.createRandom();
  const applicant = Wallet.createRandom();
  const otherWallet = Wallet.createRandom();
  process.env.ADMIN_ADDRESS = admin.address.toLowerCase();
  let applicationId = '';
  let documentId = '';
  try {
    const applicantCookie = await authenticateBrowser(applicant);
    const initialSession = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', applicantCookie);
    assert.equal(initialSession.status, 200);
    assert.equal(initialSession.body.role, 'citizen');

    const application = await request
      .post('/api/lawyer-applications')
      .set('Origin', browserOrigin)
      .set('Cookie', applicantCookie)
      .send({
        fullName: 'Acceptance Applicant',
        email: `${applicant.address.slice(2, 14)}@example.test`,
        walletAddress: applicant.address,
        barLicenseNumber: `BAR-${applicant.address.slice(2, 10)}`,
        jurisdiction: 'Acceptance Test',
        reason: 'Acceptance workflow',
      });
    assert.equal(application.status, 201);
    applicationId = application.body.id;

    const pendingSession = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', applicantCookie);
    assert.equal(pendingSession.status, 200);
    assert.equal(pendingSession.body.role, 'pending-lawyer');

    const adminCookie = await authenticateBrowser(admin);
    const rejected = await request
      .post(`/api/lawyer-applications/${applicationId}/mark-rejected`)
      .set('Origin', browserOrigin)
      .set('Cookie', adminCookie)
      .send({ reason: 'Acceptance rejection' });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.status, 'rejected');

    const applicationStatus = await request
      .get(`/api/lawyer-applications/by-wallet/${applicant.address}`)
      .set('Origin', browserOrigin)
      .set('Cookie', applicantCookie);
    assert.equal(applicationStatus.status, 200);
    assert.equal(applicationStatus.body[0].status, 'rejected');
    assert.equal(applicationStatus.body[0].rejectReason, 'Acceptance rejection');

    const restoredAfterDecision = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', applicantCookie);
    assert.equal(restoredAfterDecision.status, 200);
    assert.equal(restoredAfterDecision.body.role, 'citizen');

    const pdf = await testPdf();
    const uploaded = await request
      .post('/api/files/upload')
      .set('Origin', browserOrigin)
      .set('Cookie', applicantCookie)
      .attach('file', pdf, { filename: 'acceptance.pdf', contentType: 'application/pdf' });
    assert.equal(uploaded.status, 201);
    documentId = uploaded.body.documentId;

    const documents = await request
      .get('/api/documents')
      .set('Origin', browserOrigin)
      .set('Cookie', applicantCookie);
    assert.equal(documents.status, 200);
    assert.ok(documents.body.documents.some((item: any) => item.id === uploaded.body.documentId));

    const preview = await request
      .get(`/api/documents/${uploaded.body.documentId}?disposition=inline`)
      .set('Origin', browserOrigin)
      .set('Cookie', applicantCookie);
    assert.equal(preview.status, 200);
    assert.match(preview.headers['content-disposition'], /inline/);
    assert.deepEqual(preview.body, pdf);

    const integrity = await request
      .get(`/api/documents/${uploaded.body.documentId}/integrity`)
      .set('Origin', browserOrigin)
      .set('Cookie', applicantCookie);
    assert.equal(integrity.status, 200);
    assert.equal(integrity.body.byteIntegrity, 'verified');
    assert.equal(integrity.body.blockchainVerification.status, 'not_applicable');

    const otherCookie = await authenticateBrowser(otherWallet);
    const denied = await request
      .get(`/api/documents/${uploaded.body.documentId}`)
      .set('Origin', browserOrigin)
      .set('Cookie', otherCookie);
    assert.equal(denied.status, 403);

    const archived = await request
      .delete(`/api/documents/${uploaded.body.documentId}`)
      .set('Origin', browserOrigin)
      .set('Cookie', applicantCookie)
      .send({ reason: 'acceptance retention test' });
    assert.equal(archived.status, 200);
    assert.equal(archived.body.lifecycleStatus, 'archived');
    assert.ok(storedObjects.size > 0, 'archival must retain private object bytes');

    const archivedHistory = await request
      .get(`/api/documents/${uploaded.body.documentId}/history`)
      .set('Origin', browserOrigin)
      .set('Cookie', applicantCookie);
    assert.equal(archivedHistory.status, 200);
    assert.ok(archivedHistory.body.some((event: any) => event.action === 'archived'));
  } finally {
    if (applicationId) {
      await mutateApplications((applications: any[]) => {
        const remaining = applications.filter((item) => item.id !== applicationId);
        applications.splice(0, applications.length, ...remaining);
        return { value: null, status: 200 };
      });
    }
    if (documentId) {
      const document = storedDocuments.get(documentId);
      if (document) storedObjects.delete(document.storageFilename);
      storedDocuments.delete(documentId);
      for (let index = documentLifecycleEvents.length - 1; index >= 0; index -= 1) {
        if (documentLifecycleEvents[index].documentId === documentId) {
          documentLifecycleEvents.splice(index, 1);
        }
      }
    }
    if (previousAdmin === undefined) delete process.env.ADMIN_ADDRESS;
    else process.env.ADMIN_ADDRESS = previousAdmin;
  }
});

test('session probe rejects invalid and revoked sessions', async () => {
  const invalid = await request
    .get('/api/auth/session')
    .set('Authorization', 'Bearer invalid');
  assert.equal(invalid.status, 401);

  const wallet = Wallet.createRandom();
  const challenge = await request.post('/api/auth/challenge').send({ address: wallet.address });
  const signature = await wallet.signMessage(challenge.body.message);
  const session = await request.post('/api/auth/verify').send({
    address: wallet.address,
    signature,
  });
  await request
    .post('/api/auth/logout')
    .set('Authorization', `Bearer ${session.body.token}`);
  const revoked = await request
    .get('/api/auth/session')
    .set('Authorization', `Bearer ${session.body.token}`);
  assert.equal(revoked.status, 401);
});

test('browser sessions are restored from HttpOnly cookies and reject cookie CSRF', async () => {
  const wallet = Wallet.createRandom();
  const origin = 'http://127.0.0.1:4200';
  process.env.ADMIN_ADDRESS = wallet.address.toLowerCase();
  const challenge = await request
    .post('/api/auth/challenge')
    .set('Origin', origin)
    .send({ address: wallet.address });
  const signature = await wallet.signMessage(challenge.body.message);
  const verified = await request
    .post('/api/auth/verify')
    .set('Origin', origin)
    .send({ address: wallet.address, signature });

  assert.equal(verified.status, 200);
  assert.equal('token' in verified.body, false);
  const setCookie = String(verified.headers['set-cookie'][0]);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const cookie = setCookie.split(';')[0];

  const restored = await request
    .get('/api/auth/session')
    .set('Origin', origin)
    .set('Cookie', cookie);
  assert.equal(restored.status, 200);
  assert.equal(restored.body.address, wallet.address.toLowerCase());
  assert.equal(restored.body.role, 'admin');

  const csrf = await request
    .post('/api/auth/logout')
    .set('Cookie', cookie);
  assert.equal(csrf.status, 403);

  const logout = await request
    .post('/api/auth/logout')
    .set('Origin', origin)
    .set('Cookie', cookie);
  assert.equal(logout.status, 200);
  assert.match(String(logout.headers['set-cookie'][0]), /Max-Age=0/);
  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
});

test('production session cookies use SameSite=None; test cookies keep SameSite=Lax', () => {
  assert.equal(sessionCookieSameSite(true), 'None');
  assert.equal(sessionCookieSameSite(false), 'Lax');
});

test('reverse proxy trust is enabled only for production TLS reverse proxy mode', () => {
  app.set('trust proxy', false);
  configureReverseProxyTrust(app, 'production', 'reverse-proxy');
  assert.equal(app.get('trust proxy'), 1);

  app.set('trust proxy', false);
  configureReverseProxyTrust(app, 'test', 'reverse-proxy');
  assert.equal(app.get('trust proxy'), false);
  configureReverseProxyTrust(app, 'production', 'direct');
  assert.equal(app.get('trust proxy'), false);
});

test('property synchronization diagnostics include safe name code and message', () => {
  const error = Object.assign(
    new Error(
      'RPC https://eth-sepolia.g.alchemy.com/v2/fake_test_key failed; '
      + 'RPC_URL=https://eth-sepolia.g.alchemy.com/v2/fake_test_key; '
      + 'DATABASE_URL=postgresql://user:secret@example.invalid/db; '
      + 'apiKey=fake_test_key; '
      + 'privateKey=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    ),
    { code: 'CALL_EXCEPTION' },
  );
  const details = formatPropertySyncError(error);
  assert.equal(details.name, 'Error');
  assert.equal(details.code, 'CALL_EXCEPTION');
  assert.doesNotMatch(details.message, /https?:\/\//i);
  assert.doesNotMatch(details.message, /eth-sepolia\.g\.alchemy\.com|fake_test_key/i);
  assert.doesNotMatch(details.message, /postgres(?:ql)?:\/\//i);
  assert.doesNotMatch(details.message, /DATABASE_URL\s*=|RPC_URL\s*=|PRIVATE[_-]?KEY|privateKey\s*=|BEARER|AUTHORIZATION/i);
  assert.doesNotMatch(details.message, /\b(?:0x)?[0-9a-fA-F]{64}\b/);
});

test('property synchronization diagnostics redact complete authorization bearer values', () => {
  const authorizationToken = 'authorization-token-secret';
  const proxyAuthorizationToken = 'proxy-authorization-token-secret';
  const standaloneToken = 'standalone-bearer-token-secret';
  const error = new Error(
    `Authorization:\t bEaReR \t${authorizationToken}; `
    + `pRoXy-AuThOrIzAtIoN :\r\n Bearer ${proxyAuthorizationToken}; `
    + `upstream returned BEARER\n${standaloneToken}`,
  );

  const details = formatPropertySyncError(error);

  assert.match(details.message, /upstream returned/i);
  assert.doesNotMatch(
    details.message,
    new RegExp(
      `${authorizationToken}|${proxyAuthorizationToken}|${standaloneToken}`,
      'i',
    ),
  );
  assert.doesNotMatch(details.message, /authorization-token-secret|proxy-authorization-token-secret/i);
});

test('admin RPC failure fails closed without citizen fallback', async () => {
  const previousAdmin = process.env.ADMIN_ADDRESS;
  delete process.env.ADMIN_ADDRESS;
  const restoreRoleLookup = configureRoleLookupForTests({
    admin: async () => {
      throw Object.assign(
        new Error('getaddrinfo ENOTFOUND ethereum-sepolia-rpc.publicnode.com'),
        { code: 'ENOTFOUND' },
      );
    },
    lawyer: async () => false,
    applications: async () => [],
  });
  const originalConsoleError = console.error;
  const logs: unknown[][] = [];
  console.error = (...args: unknown[]) => { logs.push(args); };
  try {
    const wallet = Wallet.createRandom();
    const cookie = await authenticateBrowser(wallet);
    const response = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', cookie);
    assert.equal(response.status, 503);
    assert.equal(response.body.error, 'role lookup unavailable');
    assert.equal(logs.some((args) => String(args[0]).includes('admin role lookup failed')), true);
  } finally {
    console.error = originalConsoleError;
    restoreRoleLookup();
    if (previousAdmin === undefined) delete process.env.ADMIN_ADDRESS;
    else process.env.ADMIN_ADDRESS = previousAdmin;
  }
});

test('successful admin false permits the normal non-admin flow', async () => {
  const previousAdmin = process.env.ADMIN_ADDRESS;
  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
  const restoreRoleLookup = configureRoleLookupForTests({
    admin: async () => 'verified-not-admin',
    lawyer: async () => false,
    applications: async () => [],
  });
  try {
    const wallet = Wallet.createRandom();
    const cookie = await authenticateBrowser(wallet);
    const response = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', cookie);
    assert.equal(response.status, 200);
    assert.equal(response.body.role, 'citizen');
  } finally {
    restoreRoleLookup();
    if (previousAdmin === undefined) delete process.env.ADMIN_ADDRESS;
    else process.env.ADMIN_ADDRESS = previousAdmin;
  }
});

test('ADMIN_ADDRESS configured to another valid wallet permits non-admin fallback', async () => {
  const previousAdmin = process.env.ADMIN_ADDRESS;
  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
  const restoreRoleLookup = configureRoleLookupForTests({
    admin: async () => 'verified-not-admin',
    lawyer: async () => false,
    applications: async () => [],
  });
  try {
    const wallet = Wallet.createRandom();
    const cookie = await authenticateBrowser(wallet);
    const response = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', cookie);
    assert.equal(response.status, 200);
    assert.equal(response.body.role, 'citizen');
  } finally {
    restoreRoleLookup();
    if (previousAdmin === undefined) delete process.env.ADMIN_ADDRESS;
    else process.env.ADMIN_ADDRESS = previousAdmin;
  }
});

test('missing trusted contract configuration returns 503 instead of citizen', async () => {
  const restoreRoleLookup = configureRoleLookupForTests({
    admin: async () => 'unknown',
  });
  try {
    const wallet = Wallet.createRandom();
    const cookie = await authenticateBrowser(wallet);
    const response = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', cookie);
    assert.equal(response.status, 503);
  } finally {
    restoreRoleLookup();
  }
});

test('wrong chain returns 503 instead of citizen', async () => {
  const restoreRoleLookup = configureRoleLookupForTests({
    admin: async () => 'unknown',
  });
  try {
    const wallet = Wallet.createRandom();
    const cookie = await authenticateBrowser(wallet);
    const response = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', cookie);
    assert.equal(response.status, 503);
  } finally {
    restoreRoleLookup();
  }
});

test('trusted contract mismatch returns 503 instead of citizen', async () => {
  const restoreRoleLookup = configureRoleLookupForTests({
    admin: async () => 'unknown',
  });
  try {
    const wallet = Wallet.createRandom();
    const cookie = await authenticateBrowser(wallet);
    const response = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', cookie);
    assert.equal(response.status, 503);
  } finally {
    restoreRoleLookup();
  }
});

test('lawyer RPC failure falls back only to pending or citizen PostgreSQL display roles', async () => {
  const previousAdmin = process.env.ADMIN_ADDRESS;
  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
  let applications: any[] = [];
  const restoreRoleLookup = configureRoleLookupForTests({
    admin: async () => false,
    lawyer: async () => {
      throw Object.assign(
        new Error('getaddrinfo ENOTFOUND ethereum-sepolia-rpc.publicnode.com'),
        { code: 'ENOTFOUND' },
      );
    },
    applications: async () => applications,
  });
  try {
    const wallet = Wallet.createRandom();
    const cookie = await authenticateBrowser(wallet);

    applications = [{ walletAddress: wallet.address, status: 'pending' }];
    const pending = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', cookie);
    assert.equal(pending.status, 200);
    assert.equal(pending.body.role, 'pending-lawyer');

    applications = [{ walletAddress: wallet.address, status: 'approved' }];
    const approvedFallback = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', cookie);
    assert.equal(approvedFallback.status, 200);
    assert.equal(approvedFallback.body.role, 'citizen');

    applications = [];
    const citizen = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', cookie);
    assert.equal(citizen.status, 200);
    assert.equal(citizen.body.role, 'citizen');
  } finally {
    restoreRoleLookup();
    if (previousAdmin === undefined) delete process.env.ADMIN_ADDRESS;
    else process.env.ADMIN_ADDRESS = previousAdmin;
  }
});

test('lawyer application lookup failure remains a 503 after RPC fallback', async () => {
  const previousAdmin = process.env.ADMIN_ADDRESS;
  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
  const restoreRoleLookup = configureRoleLookupForTests({
    admin: async () => false,
    lawyer: async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND ethereum-sepolia-rpc.publicnode.com'), { code: 'ENOTFOUND' });
    },
    applications: async () => {
      throw Object.assign(new Error('relation "lawyer_applications" does not exist'), { code: '42P01' });
    },
  });
  try {
    const wallet = Wallet.createRandom();
    const cookie = await authenticateBrowser(wallet);
    const response = await request
      .get('/api/auth/session')
      .set('Origin', browserOrigin)
      .set('Cookie', cookie);
    assert.equal(response.status, 503);
    assert.equal(response.body.error, 'role lookup unavailable');
  } finally {
    restoreRoleLookup();
    if (previousAdmin === undefined) delete process.env.ADMIN_ADDRESS;
    else process.env.ADMIN_ADDRESS = previousAdmin;
  }
});

test('role lookup diagnostics redact credentials and private keys', () => {
  const error = Object.assign(
    new Error(
      'wallet=0x1234567890abcdef1234567890abcdef12345678 '
      + 'bearer=header.payload.signature '
      + 'cookie=session=abc123 '
      + 'DATABASE_URL=postgresql://user:secret@example.invalid/db '
      + 'RPC_URL=https://example.invalid/rpc '
      + 'password=secret apiKey=key123 '
      + 'privateKey=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    ),
    { code: '42P01' },
  );
  const details = formatRoleLookupError(error);
  assert.equal(details.code, '42P01');
  assert.equal(details.message, 'database role lookup failed');
  assert.doesNotMatch(JSON.stringify(details), /0x1234567890abcdef1234567890abcdef12345678/i);
  assert.doesNotMatch(JSON.stringify(details), /header\.payload\.signature/i);
  assert.doesNotMatch(JSON.stringify(details), /abc123|session=/i);
  assert.doesNotMatch(JSON.stringify(details), /postgres(?:ql)?:\/\//i);
  assert.doesNotMatch(JSON.stringify(details), /https?:\/\//i);
  assert.doesNotMatch(JSON.stringify(details), /password|secret|apiKey|privateKey|DATABASE_URL|RPC_URL|token/i);
});

test('lawyer application list rejects unauthenticated callers', async () => {
  const response = await request.get('/api/lawyer-applications');
  assert.equal(response.status, 401);
});

test('review and assignment APIs reject unauthenticated callers', async () => {
  const responses = await Promise.all([
    request.get('/api/lawyer/assignments'),
    request.get('/api/lawyer/reviews'),
    request.post('/api/lawyer/reviews').send({
      assignmentId: '1',
      recommendation: 'approve',
      content: 'Unauthorized',
    }),
    request.get('/api/admin/assignments'),
    request.get('/api/admin/assignment-options'),
    request.post('/api/admin/assignments').send({
      lawyerWallet: '0x0000000000000000000000000000000000000002',
      propertyId: 'parcel-1',
    }),
    request.get('/api/admin/reviews'),
  ]);
  assert.deepEqual(responses.map((response: any) => response.status), Array(7).fill(401));
});

test('citizen cannot access administrator assignment or review controls', async () => {
  const wallet = Wallet.createRandom();
  const challenge = await request
    .post('/api/auth/challenge')
    .send({ address: wallet.address });
  const signature = await wallet.signMessage(challenge.body.message);
  const verified = await request
    .post('/api/auth/verify')
    .send({ address: wallet.address, signature });

  const [assignments, reviews] = await Promise.all([
    request.get('/api/admin/assignments')
      .set('Authorization', `Bearer ${verified.body.token}`),
    request.get('/api/admin/reviews')
      .set('Authorization', `Bearer ${verified.body.token}`),
  ]);
  assert.equal(assignments.status, 403);
  assert.equal(reviews.status, 403);
});

test('authenticated review submissions reject malformed input before storage access', async () => {
  const wallet = Wallet.createRandom();
  const challenge = await request
    .post('/api/auth/challenge')
    .send({ address: wallet.address });
  const signature = await wallet.signMessage(challenge.body.message);
  const verified = await request
    .post('/api/auth/verify')
    .send({ address: wallet.address, signature });

  const response = await request
    .post('/api/lawyer/reviews')
    .set('Authorization', `Bearer ${verified.body.token}`)
    .send({
      assignmentId: 'not-an-assignment-id',
      recommendation: 'fabricated',
      content: '',
    });
  assert.equal(response.status, 400);
});

test('file upload rejects unauthenticated callers', async () => {
  const response = await request
    .post('/api/files/upload')
    .attach('file', Buffer.from('%PDF-1.7\ntest'), 'test.pdf');
  assert.equal(response.status, 401);
});

test('wallet challenge issues and verifies a session', async () => {
  const wallet = Wallet.createRandom();
  const challenge = await request
    .post('/api/auth/challenge')
    .send({ address: wallet.address });
  assert.equal(challenge.status, 200);
  const signature = await wallet.signMessage(challenge.body.message);
  const verified = await request
    .post('/api/auth/verify')
    .send({ address: wallet.address, signature });
  assert.equal(verified.status, 200);
  assert.equal(typeof verified.body.token, 'string');
});

test('wallet cannot submit an application for another address', async () => {
  const wallet = Wallet.createRandom();
  const challenge = await request
    .post('/api/auth/challenge')
    .send({ address: wallet.address });
  const signature = await wallet.signMessage(challenge.body.message);
  const verified = await request
    .post('/api/auth/verify')
    .send({ address: wallet.address, signature });

  const response = await request
    .post('/api/lawyer-applications')
    .set('Authorization', `Bearer ${verified.body.token}`)
    .send({
      fullName: 'Test Applicant',
      email: 'test@example.com',
      walletAddress: '0x0000000000000000000000000000000000000002',
      barLicenseNumber: 'BAR-1',
      jurisdiction: 'Test',
      reason: '',
    });
  assert.equal(response.status, 403);
});

test('administrator cannot approve or reject their own lawyer application', async () => {
  const previousAdmin = process.env.ADMIN_ADDRESS;
  const adminWallet = Wallet.createRandom();
  process.env.ADMIN_ADDRESS = adminWallet.address;
  try {
    const challenge = await request
      .post('/api/auth/challenge')
      .send({ address: adminWallet.address });
    const signature = await adminWallet.signMessage(challenge.body.message);
    const verified = await request
      .post('/api/auth/verify')
      .send({ address: adminWallet.address, signature });
    assert.equal(verified.status, 200);

    const application = await request
      .post('/api/lawyer-applications')
      .set('Authorization', `Bearer ${verified.body.token}`)
      .send({
        fullName: 'Administrator Applicant',
        email: 'admin-applicant@example.com',
        walletAddress: adminWallet.address,
        barLicenseNumber: 'BAR-ADMIN-1',
        jurisdiction: 'Test',
        reason: '',
      });
    assert.equal(application.status, 201);

    const rejected = await request
      .post(`/api/lawyer-applications/${application.body.id}/mark-rejected`)
      .set('Authorization', `Bearer ${verified.body.token}`)
      .send({ reason: 'Self review test' });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.body.error, 'cannot review your own lawyer application');

    const approved = await request
      .post(`/api/lawyer-applications/${application.body.id}/mark-approved`)
      .set('Authorization', `Bearer ${verified.body.token}`);
    assert.equal(approved.status, 403);
    assert.equal(approved.body.error, 'cannot review your own lawyer application');
  } finally {
    process.env.ADMIN_ADDRESS = previousAdmin;
  }
});

test('HTML uploads are rejected', async () => {
  const wallet = Wallet.createRandom();
  const challenge = await request
    .post('/api/auth/challenge')
    .send({ address: wallet.address });
  const signature = await wallet.signMessage(challenge.body.message);
  const verified = await request
    .post('/api/auth/verify')
    .send({ address: wallet.address, signature });
  const response = await request
    .post('/api/files/upload')
    .set('Authorization', `Bearer ${verified.body.token}`)
    .attach('file', Buffer.from('<script>alert(1)</script>'), {
      filename: 'proof.html',
      contentType: 'text/html',
    });
  assert.equal(response.status, 400);
});

test('PDF uploads are accepted and downloaded only through protected document route', async () => {
  const wallet = Wallet.createRandom();
  const challenge = await request
    .post('/api/auth/challenge')
    .send({ address: wallet.address });
  const signature = await wallet.signMessage(challenge.body.message);
  const verified = await request
    .post('/api/auth/verify')
    .send({ address: wallet.address, signature });
  const pdf = await testPdf();
  const uploaded = await request
    .post('/api/files/upload')
    .set('Authorization', `Bearer ${verified.body.token}`)
    .attach('file', pdf, {
      filename: 'proof.pdf',
      contentType: 'application/pdf',
    });
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.body.hash, `0x${crypto.createHash('sha256').update(pdf).digest('hex')}`);
  const storedDocument = storedDocuments.get(uploaded.body.documentId);
  assert.match(storedDocument.storageFilename, /^documents\/[a-f0-9-]+\.pdf$/);
  assert.deepEqual(storedObjects.get(storedDocument.storageFilename), pdf);

  const library = await request
    .get('/api/documents')
    .set('Authorization', `Bearer ${verified.body.token}`);
  assert.equal(library.status, 200);
  const listedDocument = library.body.documents.find(
    (document: any) => document.id === uploaded.body.documentId,
  );
  assert.ok(listedDocument);
  assert.equal('storageFilename' in listedDocument, false);

  const anonymous = await request.get(
    `/api/documents/${uploaded.body.documentId}`,
  );
  assert.equal(anonymous.status, 401);

  const downloaded = await request
    .get(`/api/documents/${uploaded.body.documentId}`)
    .set('Authorization', `Bearer ${verified.body.token}`);
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers['content-disposition'], /attachment/);
  assert.equal(downloaded.headers['x-content-type-options'], 'nosniff');

  const integrity = await request
    .get(`/api/documents/${uploaded.body.documentId}/integrity`)
    .set('Authorization', `Bearer ${verified.body.token}`);
  assert.equal(integrity.status, 200);
  assert.equal(integrity.body.byteIntegrity, 'verified');
  assert.equal(integrity.body.blockchainVerification.status, 'not_applicable');

  const getCountAfterOwnerDownload = objectGetCount;
  const otherWallet = Wallet.createRandom();
  const otherChallenge = await request
    .post('/api/auth/challenge')
    .send({ address: otherWallet.address });
  const otherSignature = await otherWallet.signMessage(otherChallenge.body.message);
  const otherSession = await request
    .post('/api/auth/verify')
    .send({ address: otherWallet.address, signature: otherSignature });
  const unauthorized = await request
    .get(`/api/documents/${uploaded.body.documentId}`)
    .set('Authorization', `Bearer ${otherSession.body.token}`);
  assert.equal(unauthorized.status, 403);
  assert.equal(objectGetCount, getCountAfterOwnerDownload);

  const unauthorizedArchive = await request
    .delete(`/api/documents/${uploaded.body.documentId}`)
    .set('Authorization', `Bearer ${otherSession.body.token}`)
    .send({ reason: 'unauthorized test' });
  assert.equal(unauthorizedArchive.status, 403);

  const archived = await request
    .delete(`/api/documents/${uploaded.body.documentId}`)
    .set('Authorization', `Bearer ${verified.body.token}`)
    .send({ reason: 'retention test' });
  assert.equal(archived.status, 200);
  assert.equal(archived.body.lifecycleStatus, 'archived');
  assert.equal(storedObjects.has(storedDocument.storageFilename), true);

  storedObjects.set(storedDocument.storageFilename, Buffer.from('tampered bytes'));
  const tamperedDownload = await request
    .get(`/api/documents/${uploaded.body.documentId}`)
    .set('Authorization', `Bearer ${verified.body.token}`);
  assert.equal(tamperedDownload.status, 502);
});

test('logout revokes the token and repeated logout is safe', async () => {
  const wallet = Wallet.createRandom();
  const challenge = await request
    .post('/api/auth/challenge')
    .send({ address: wallet.address });
  const signature = await wallet.signMessage(challenge.body.message);
  const verified = await request
    .post('/api/auth/verify')
    .send({ address: wallet.address, signature });

  const authorized = await request
    .get(`/api/lawyer-applications/by-wallet/${wallet.address}`)
    .set('Authorization', `Bearer ${verified.body.token}`);
  assert.equal(authorized.status, 200);

  const logout = await request
    .post('/api/auth/logout')
    .set('Authorization', `Bearer ${verified.body.token}`);
  assert.equal(logout.status, 200);

  const repeated = await request
    .post('/api/auth/logout')
    .set('Authorization', `Bearer ${verified.body.token}`);
  assert.equal(repeated.status, 200);

  const reused = await request
    .get(`/api/lawyer-applications/by-wallet/${wallet.address}`)
    .set('Authorization', `Bearer ${verified.body.token}`);
  assert.equal(reused.status, 401);
});

test('logout does not revoke a second active session', async () => {
  const wallet = Wallet.createRandom();
  async function createSession() {
    const challenge = await request
      .post('/api/auth/challenge')
      .send({ address: wallet.address });
    const signature = await wallet.signMessage(challenge.body.message);
    return request
      .post('/api/auth/verify')
      .send({ address: wallet.address, signature });
  }

  const first = await createSession();
  const second = await createSession();
  await request
    .post('/api/auth/logout')
    .set('Authorization', `Bearer ${first.body.token}`);

  const secondUse = await request
    .get(`/api/lawyer-applications/by-wallet/${wallet.address}`)
    .set('Authorization', `Bearer ${second.body.token}`);
  assert.equal(secondUse.status, 200);
});

test('disallowed CORS origin returns 403', async () => {
  const response = await request
    .get('/api/health')
    .set('Origin', 'https://untrusted.example');
  assert.equal(response.status, 403);
  assert.equal(response.body.error, 'origin not allowed');
});

test('allowed CORS origin remains usable', async () => {
  const response = await request
    .get('/api/health')
    .set('Origin', 'http://127.0.0.1:4200');
  assert.equal(response.status, 200);
  assert.equal(response.headers['access-control-allow-origin'], 'http://127.0.0.1:4200');
});

test('concurrent application writes preserve every record', async () => {
  const before = await mutateApplications((apps: any[]) => ({
    value: apps.filter((application: any) => String(application.id).startsWith('concurrent-')).length,
    status: 200,
  }));
  const mutations = Array.from({ length: 20 }, (_, index) =>
    mutateApplications((apps: any[]) => {
      apps.push({
        id: `concurrent-${Date.now()}-${index}-${Math.random()}`,
        fullName: `Applicant ${index}`,
        email: `applicant${index}@example.com`,
        walletAddress: `0x000000000000000000000000000000000000${String(index + 100).padStart(4, '0')}`,
        barLicenseNumber: `BAR-${index}`,
        jurisdiction: 'Test',
        reason: '',
        status: 'pending',
        submittedAt: new Date().toISOString(),
      });
      return { value: apps.length, status: 200 };
    }),
  );
  await Promise.all(mutations);

  const counts = await mutateApplications((apps: any[]) => ({
    value: apps.filter((application: any) => String(application.id).startsWith('concurrent-')).length,
    status: 200,
  }));
  assert.equal((counts.value as number) - (before.value as number), 20);
});

test('simultaneous resolution of one application cannot apply both states', async () => {
  let applicationId = '';
  await mutateApplications((apps: any[]) => {
    applicationId = `race-${crypto.randomUUID()}`;
    apps.push({
      id: applicationId,
      fullName: 'Race Applicant',
      email: 'race@example.com',
      walletAddress: '0x0000000000000000000000000000000000000999',
      barLicenseNumber: 'BAR-RACE',
      jurisdiction: 'Test',
      reason: '',
      status: 'pending',
      submittedAt: new Date().toISOString(),
    });
    return { value: applicationId, status: 200 };
  });

  const [first, second] = await Promise.all([
    mutateApplications((apps: any[]) => {
      const application = apps.find((item: any) => item.id === applicationId);
      if (application.status !== 'pending') return { value: 'stale', status: 409 };
      application.status = 'approved';
      return { value: 'approved', status: 200 };
    }),
    mutateApplications((apps: any[]) => {
      const application = apps.find((item: any) => item.id === applicationId);
      if (application.status !== 'pending') return { value: 'stale', status: 409 };
      application.status = 'rejected';
      application.rejectReason = 'race test';
      return { value: 'rejected', status: 200 };
    }),
  ]);

  assert.deepEqual(
    [first.status, second.status].sort(),
    [200, 409],
  );
});

test('malformed JSON storage fails closed instead of resetting data', async () => {
  const appsFile = path.join(process.cwd(), 'data', 'lawyer-apps.json');
  const original = fs.existsSync(appsFile) ? fs.readFileSync(appsFile) : null;
  try {
    fs.writeFileSync(appsFile, '{malformed');
    assert.throws(() => readApps(), /corrupted|invalid|empty|missing/);
  } finally {
    if (original) fs.writeFileSync(appsFile, original);
    else fs.unlinkSync(appsFile);
  }
});

test('missing JSON storage fails closed', async () => {
  const appsFile = path.join(process.cwd(), 'data', 'lawyer-apps.json');
  const original = fs.existsSync(appsFile) ? fs.readFileSync(appsFile) : null;
  try {
    fs.rmSync(appsFile);
    assert.throws(() => readApps(), /missing/);
  } finally {
    if (original) fs.writeFileSync(appsFile, original);
  }
});

test('50 concurrent submissions preserve every record', async () => {
  const before = await mutateApplications((apps: any[]) => ({
    value: apps.filter((application: any) => String(application.id).startsWith('bulk-')).length,
    status: 200,
  }));
  const mutations = Array.from({ length: 50 }, (_, index) =>
    mutateApplications((apps: any[]) => {
      apps.push({
        id: `bulk-${Date.now()}-${index}-${Math.random()}`,
        fullName: `Bulk Applicant ${index}`,
        email: `bulk${index}@example.com`,
        walletAddress: `0x000000000000000000000000000000000000${String(index + 500).padStart(4, '0')}`,
        barLicenseNumber: `BULK-${index}`,
        jurisdiction: 'Test',
        reason: '',
        status: 'pending',
        submittedAt: new Date().toISOString(),
      });
      return { value: index, status: 200 };
    }),
  );
  await Promise.all(mutations);
  const after = await mutateApplications((apps: any[]) => ({
    value: apps.filter((application: any) => String(application.id).startsWith('bulk-')).length,
    status: 200,
  }));
  assert.equal((after.value as number) - (before.value as number), 50);
});

test('legacy public file route is disabled', async () => {
  const response = await request.get('/api/files/1234567890123-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pdf');
  assert.equal(response.status, 410);
});

test('another wallet cannot download a private document', async () => {
  const owner = Wallet.createRandom();
  const ownerChallenge = await request
    .post('/api/auth/challenge')
    .send({ address: owner.address });
  const ownerSignature = await owner.signMessage(ownerChallenge.body.message);
  const ownerSession = await request
    .post('/api/auth/verify')
    .send({ address: owner.address, signature: ownerSignature });

  const uploaded = await request
    .post('/api/files/upload')
    .set('Authorization', `Bearer ${ownerSession.body.token}`)
    .attach('file', await testPdf(), {
      filename: 'private.pdf',
      contentType: 'application/pdf',
    });
  assert.equal(uploaded.status, 201);

  const other = Wallet.createRandom();
  const otherChallenge = await request
    .post('/api/auth/challenge')
    .send({ address: other.address });
  const otherSignature = await other.signMessage(otherChallenge.body.message);
  const otherSession = await request
    .post('/api/auth/verify')
    .send({ address: other.address, signature: otherSignature });

  const denied = await request
    .get(`/api/documents/${uploaded.body.documentId}`)
    .set('Authorization', `Bearer ${otherSession.body.token}`);
  assert.equal(denied.status, 403);
});

test('unassigned lawyer cannot download a private document', async () => {
  const owner = Wallet.createRandom();
  const ownerChallenge = await request.post('/api/auth/challenge').send({ address: owner.address });
  const ownerSignature = await owner.signMessage(ownerChallenge.body.message);
  const ownerSession = await request.post('/api/auth/verify')
    .send({ address: owner.address, signature: ownerSignature });
  const uploaded = await request.post('/api/files/upload')
    .set('Authorization', `Bearer ${ownerSession.body.token}`)
    .attach('file', await testPdf(), {
      filename: 'assigned-test.pdf',
      contentType: 'application/pdf',
    });

  const lawyer = Wallet.createRandom();
  const lawyerChallenge = await request.post('/api/auth/challenge').send({ address: lawyer.address });
  const lawyerSignature = await lawyer.signMessage(lawyerChallenge.body.message);
  const lawyerSession = await request.post('/api/auth/verify')
    .send({ address: lawyer.address, signature: lawyerSignature });
  assert.equal(lawyerSession.status, 200);

  const sessionProbe = await request
    .get(`/api/lawyer-applications/by-wallet/${lawyer.address}`)
    .set('Authorization', `Bearer ${lawyerSession.body.token}`);
  assert.equal(sessionProbe.status, 200);
  assert.equal(typeof lawyerSession.body.token, 'string');

  const denied = await request
    .get(`/api/documents/${uploaded.body.documentId}`)
    .set('Authorization', `Bearer ${lawyerSession.body.token}`);
  assert.equal(denied.status, 403);
});

test(
  'assignment rejects a wallet not registered as an on-chain lawyer',
  { skip: !process.env.RPC_INTEGRATION_URL },
  async () => {
  const admin = Wallet.createRandom();
  process.env.ADMIN_ADDRESS = admin.address.toLowerCase();

  const adminChallenge = await request.post('/api/auth/challenge').send({ address: admin.address });
  const adminSignature = await admin.signMessage(adminChallenge.body.message);
  const adminSession = await request.post('/api/auth/verify')
    .send({ address: admin.address, signature: adminSignature });

  const owner = Wallet.createRandom();
  const ownerChallenge = await request.post('/api/auth/challenge').send({ address: owner.address });
  const ownerSignature = await owner.signMessage(ownerChallenge.body.message);
  const ownerSession = await request.post('/api/auth/verify')
    .send({ address: owner.address, signature: ownerSignature });

  const uploaded = await request.post('/api/files/upload')
    .set('Authorization', `Bearer ${ownerSession.body.token}`)
    .attach('file', await testPdf(), {
      filename: 'assigned.pdf',
      contentType: 'application/pdf',
    })
    .field('propertyId', 'PLOT-A');
  assert.equal(uploaded.status, 201);

  const lawyer = Wallet.createRandom();
  const assigned = await request.post('/api/documents/assignments')
    .set('Authorization', `Bearer ${adminSession.body.token}`)
    .send({ lawyerWallet: lawyer.address, propertyId: 'PLOT-A' });
  assert.equal([409, 503].includes(assigned.status), true);

  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
  },
);

test('unauthenticated assignment attempt is rejected', async () => {
  const response = await request.post('/api/documents/assignments')
    .send({ lawyerWallet: '0x0000000000000000000000000000000000000099', propertyId: 'PLOT-A' });
  assert.equal(response.status, 401);
});

test('ownership policy distinguishes uploader, previous owner, new owner, lawyer, and administrator', async () => {
  const { documentOwnershipPolicy } = await import('../server');
  const document = {
    id: '11111111-1111-4111-8111-111111111111',
    storageFilename: '1234567890123-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pdf',
    applicationId: null,
    propertyId: 'PLOT-A',
    ownerWallet: '0x0000000000000000000000000000000000000001',
    uploaderWallet: '0x0000000000000000000000000000000000000002',
    contentHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
    originalName: 'deed.pdf',
    sizeBytes: 100,
    mimeType: 'application/pdf',
    uploadedAt: new Date().toISOString(),
  };

  assert.equal(documentOwnershipPolicy(document.uploaderWallet, document, '0x0000000000000000000000000000000000000003', false, false).reason, 'uploader');
  assert.equal(documentOwnershipPolicy('0x0000000000000000000000000000000000000001', document, '0x0000000000000000000000000000000000000003', false, false).allowed, false);
  assert.equal(documentOwnershipPolicy('0x0000000000000000000000000000000000000003', document, '0x0000000000000000000000000000000000000003', false, false).reason, 'current_owner');
  assert.equal(documentOwnershipPolicy('0x0000000000000000000000000000000000000004', document, '0x0000000000000000000000000000000000000003', false, true).reason, 'assigned_lawyer');
  assert.equal(documentOwnershipPolicy('0x0000000000000000000000000000000000000005', document, null, true, false).reason, 'administrator');
});

test('assignment requires exactly one valid target', async () => {
  const admin = Wallet.createRandom();
  process.env.ADMIN_ADDRESS = admin.address.toLowerCase();
  const challenge = await request.post('/api/auth/challenge').send({ address: admin.address });
  const signature = await admin.signMessage(challenge.body.message);
  const session = await request.post('/api/auth/verify')
    .send({ address: admin.address, signature });

  const neither = await request.post('/api/documents/assignments')
    .set('Authorization', `Bearer ${session.body.token}`)
    .send({ lawyerWallet: '0x0000000000000000000000000000000000000099' });
  assert.equal(neither.status, 400);

  const both = await request.post('/api/documents/assignments')
    .set('Authorization', `Bearer ${session.body.token}`)
    .send({
      lawyerWallet: '0x0000000000000000000000000000000000000099',
      applicationId: 'missing',
      propertyId: 'PLOT-A',
    });
  assert.equal(both.status, 400);
  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
});
