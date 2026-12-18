import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import supertest from 'supertest';
import { Wallet } from 'ethers';

let app: any;
let request: any;

before(async () => {
  process.env.ADMIN_ADDRESS = '0x0000000000000000000000000000000000000001';
  ({ app } = await import('../server'));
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

test('PDF uploads are accepted and served with attachment headers', async () => {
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

  const downloaded = await request.get(
    `/api/files/${uploaded.body.filename}`,
  );
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers['content-disposition'], /attachment/);
  assert.equal(downloaded.headers['x-content-type-options'], 'nosniff');
});
