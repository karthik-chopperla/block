import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import supertest from 'supertest';
import { Wallet } from 'ethers';
import { PrivateDocumentObjectStore } from '../document-object-store';

let app: any;
let request: any;
let mutateApplications: any;
let readApps: any;
const storedObjects = new Map<string, Buffer>();
const storedDocuments = new Map<string, any>();
let objectGetCount = 0;

before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
  const server = await import('../server');
  ({ app, mutateApplications, readApps } = server);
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
  };
  server.configureDocumentStorageForTests(objectStore, {
    async insert(document) {
      storedDocuments.set(document.id, document);
    },
    async find(documentId) {
      return storedDocuments.get(documentId) ?? null;
    },
  });
  request = supertest(app);
});

test('lawyer application list rejects unauthenticated callers', async () => {
  const response = await request.get('/api/lawyer-applications');
  assert.equal(response.status, 401);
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
  const uploaded = await request
    .post('/api/files/upload')
    .set('Authorization', `Bearer ${verified.body.token}`)
    .attach('file', Buffer.from('%PDF-1.7\ntest'), {
      filename: 'proof.pdf',
      contentType: 'application/pdf',
    });
  assert.equal(uploaded.status, 200);
  assert.equal(uploaded.body.hash, `0x${crypto.createHash('sha256').update('%PDF-1.7\ntest').digest('hex')}`);
  const storedDocument = storedDocuments.get(uploaded.body.documentId);
  assert.match(storedDocument.storageFilename, /^documents\/[a-f0-9-]+\.pdf$/);
  assert.deepEqual(storedObjects.get(storedDocument.storageFilename), Buffer.from('%PDF-1.7\ntest'));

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
    .attach('file', Buffer.from('%PDF-1.7\nprivate'), {
      filename: 'private.pdf',
      contentType: 'application/pdf',
    });
  assert.equal(uploaded.status, 200);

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
    .attach('file', Buffer.from('%PDF-1.7\nassigned-test'), {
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

test('assignment rejects a wallet not registered as an on-chain lawyer', async () => {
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
    .attach('file', Buffer.from('%PDF-1.7\nassigned'), {
      filename: 'assigned.pdf',
      contentType: 'application/pdf',
    })
    .field('propertyId', 'PLOT-A');
  assert.equal(uploaded.status, 200);

  const lawyer = Wallet.createRandom();
  const assigned = await request.post('/api/documents/assignments')
    .set('Authorization', `Bearer ${adminSession.body.token}`)
    .send({ lawyerWallet: lawyer.address, propertyId: 'PLOT-A' });
  assert.equal([409, 503].includes(assigned.status), true);

  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
});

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
