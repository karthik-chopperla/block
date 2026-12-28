import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import supertest from 'supertest';
import { Wallet } from 'ethers';
import { Pool } from 'pg';
import { assertPostgres17TestTarget, isolatedPostgresTestUrl } from './postgres-test-config';

const databaseUrl = isolatedPostgresTestUrl();

test('isolated PostgreSQL + Express acceptance: wallet sessions, lawyer application review, and audit history', {
  skip: !databaseUrl,
}, async () => {
  assert.ok(databaseUrl);
  const previousEnvironment = {
    nodeEnv: process.env.NODE_ENV,
    databaseUrl: process.env.DATABASE_URL,
    databaseSsl: process.env.DATABASE_SSL,
    composerDbUrl: process.env.COMPOSER_DB_URL,
    rpcUrl: process.env.RPC_URL,
    adminAddress: process.env.ADMIN_ADDRESS,
  };
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = databaseUrl;
  delete process.env.DATABASE_SSL;
  delete process.env.COMPOSER_DB_URL;
  process.env.RPC_URL = 'http://127.0.0.1:1';

  const pool = new Pool({ connectionString: databaseUrl });
  const migration = readFileSync(
    path.join(__dirname, '..', 'migrations', '001_round5_postgres.sql'),
    'utf8',
  );
  const authChallengeMigration = readFileSync(
    path.join(__dirname, '..', 'migrations', '003_auth_challenges.sql'),
    'utf8',
  );
  const admin = Wallet.createRandom();
  const applicant = Wallet.createRandom();
  const approvedLawyer = Wallet.createRandom();
  const concurrentApplicant = Wallet.createRandom();
  const origin = 'http://127.0.0.1:4200';
  const applicationIds: string[] = [];
  let adminCookie = '';
  let applicantCookie = '';
  let approvedLawyerCookie = '';
  let concurrentApplicantCookie = '';
  let closeServerPool: (() => Promise<void>) | undefined;
  try {
    await assertPostgres17TestTarget(pool);
    await pool.query(migration);
    await pool.query(authChallengeMigration);
    const server = await import('../server');
    const onChainLawyers = new Set([
      approvedLawyer.address.toLowerCase(),
      concurrentApplicant.address.toLowerCase(),
    ]);
    server.configureLawyerRoleVerifierForTests(async (address) =>
      onChainLawyers.has(address.toLowerCase())
    );
    closeServerPool = server.closePostgresPoolForTests;
    process.env.ADMIN_ADDRESS = admin.address.toLowerCase();
    const request = supertest(server.app);

    const browserLogin = async (
      wallet: Pick<Wallet, 'address' | 'signMessage'>,
    ): Promise<string> => {
      const challenge = await request
        .post('/api/auth/challenge')
        .set('Origin', origin)
        .send({ address: wallet.address });
      assert.equal(challenge.status, 200);
      const signature = await wallet.signMessage(challenge.body.message);
      const verified = await request
        .post('/api/auth/verify')
        .set('Origin', origin)
        .send({ address: wallet.address, signature });
      assert.equal(verified.status, 200);
      assert.equal('token' in verified.body, false);
      return String(verified.headers['set-cookie'][0]).split(';')[0];
    };

    applicantCookie = await browserLogin(applicant);
    const submitted = await request
      .post('/api/lawyer-applications')
      .set('Origin', origin)
      .set('Cookie', applicantCookie)
      .send({
        fullName: 'Isolated Integration Applicant',
        email: `${applicant.address.slice(2, 14)}@example.test`,
        walletAddress: applicant.address,
        barLicenseNumber: `BAR-${applicant.address.slice(2, 10)}`,
        jurisdiction: 'Isolated Integration',
        reason: 'Database-backed acceptance workflow',
      });
    assert.equal(submitted.status, 201);
      applicationIds.push(submitted.body.id);
      const applicantApplicationId = submitted.body.id;

    const restoredPendingSession = await request
      .get('/api/auth/session')
      .set('Origin', origin)
      .set('Cookie', applicantCookie);
    assert.equal(restoredPendingSession.status, 200);
    assert.equal(restoredPendingSession.body.role, 'pending-lawyer');

    adminCookie = await browserLogin(admin);
    const resolved = await request
      .post(`/api/lawyer-applications/${applicantApplicationId}/mark-rejected`)
      .set('Origin', origin)
      .set('Cookie', adminCookie)
      .send({ reason: 'Integration test decision' });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.status, 'rejected');

    const history = await request
      .get(`/api/lawyer-applications/${applicantApplicationId}/history`)
      .set('Origin', origin)
      .set('Cookie', adminCookie);
    assert.equal(history.status, 200);
    assert.equal(history.body.length, 1);
    assert.equal(history.body[0].newStatus, 'rejected');
    assert.equal(history.body[0].reason, 'Integration test decision');

    const restoredCitizenSession = await request
      .get('/api/auth/session')
      .set('Origin', origin)
      .set('Cookie', applicantCookie);
    assert.equal(restoredCitizenSession.status, 200);
    assert.equal(restoredCitizenSession.body.role, 'citizen');

    const anonymousDecision = await request
      .post(`/api/lawyer-applications/${applicantApplicationId}/mark-rejected`)
      .send({ reason: 'must be rejected' });
    assert.equal(anonymousDecision.status, 401);

    approvedLawyerCookie = await browserLogin(approvedLawyer);
    const secondApplication = await request
      .post('/api/lawyer-applications')
      .set('Origin', origin)
      .set('Cookie', approvedLawyerCookie)
      .send({
        fullName: 'Isolated Integration Approved Lawyer',
        email: `${approvedLawyer.address.slice(2, 14)}@example.test`,
        walletAddress: approvedLawyer.address,
        barLicenseNumber: `BAR-${approvedLawyer.address.slice(2, 10)}`,
        jurisdiction: 'Isolated Integration',
        reason: 'Approval lifecycle',
      });
    assert.equal(secondApplication.status, 201);
    applicationIds.push(secondApplication.body.id);

    const approved = await request
      .post(`/api/lawyer-applications/${secondApplication.body.id}/mark-approved`)
      .set('Origin', origin)
      .set('Cookie', adminCookie);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.status, 'approved');
    const restoredLawyerSession = await request
      .get('/api/auth/session')
      .set('Origin', origin)
      .set('Cookie', approvedLawyerCookie);
    assert.equal(restoredLawyerSession.status, 200);
    assert.equal(restoredLawyerSession.body.role, 'lawyer');

    concurrentApplicantCookie = await browserLogin(concurrentApplicant);
    const concurrentApplication = await request
      .post('/api/lawyer-applications')
      .set('Origin', origin)
      .set('Cookie', concurrentApplicantCookie)
      .send({
        fullName: 'Concurrent Decision Applicant',
        email: `${concurrentApplicant.address.slice(2, 14)}@example.test`,
        walletAddress: concurrentApplicant.address,
        barLicenseNumber: `BAR-${concurrentApplicant.address.slice(2, 10)}`,
        jurisdiction: 'Isolated Integration',
        reason: 'Concurrent decision lifecycle',
      });
    assert.equal(concurrentApplication.status, 201);
    applicationIds.push(concurrentApplication.body.id);

    const simultaneousDecisions = await Promise.all([
      request
        .post(`/api/lawyer-applications/${concurrentApplication.body.id}/mark-approved`)
        .set('Origin', origin)
        .set('Cookie', adminCookie),
      request
        .post(`/api/lawyer-applications/${concurrentApplication.body.id}/mark-rejected`)
        .set('Origin', origin)
        .set('Cookie', adminCookie)
        .send({ reason: 'Concurrent competing decision' }),
    ]);
    assert.deepEqual(
      simultaneousDecisions.map((response) => response.status).sort(),
      [200, 409],
    );
    const concurrentHistory = await request
      .get(`/api/lawyer-applications/${concurrentApplication.body.id}/history`)
      .set('Origin', origin)
      .set('Cookie', adminCookie);
    assert.equal(concurrentHistory.status, 200);
    assert.equal(concurrentHistory.body.length, 1);
    const concurrentFinal = await pool.query(
      'SELECT status FROM lawyer_applications WHERE id = $1',
      [concurrentApplication.body.id],
    );
    assert.ok(['approved', 'rejected'].includes(concurrentFinal.rows[0].status));
  } finally {
    try {
      if (adminCookie) {
        await supertest((await import('../server')).app)
          .post('/api/auth/logout')
          .set('Origin', origin)
          .set('Cookie', adminCookie);
      }
      if (applicantCookie) {
        await supertest((await import('../server')).app)
          .post('/api/auth/logout')
          .set('Origin', origin)
          .set('Cookie', applicantCookie);
      }
      if (approvedLawyerCookie) {
        await supertest((await import('../server')).app)
          .post('/api/auth/logout')
          .set('Origin', origin)
          .set('Cookie', approvedLawyerCookie);
      }
      if (concurrentApplicantCookie) {
        await supertest((await import('../server')).app)
          .post('/api/auth/logout')
          .set('Origin', origin)
          .set('Cookie', concurrentApplicantCookie);
      }
    } finally {
      try {
        for (const applicationId of applicationIds) {
          await pool.query(
            'DELETE FROM lawyer_application_decisions WHERE application_id = $1',
            [applicationId],
          );
          await pool.query('DELETE FROM lawyer_applications WHERE id = $1', [applicationId]);
        }
      } finally {
        try {
          if (closeServerPool) await closeServerPool();
        } finally {
          await pool.end();
          if (previousEnvironment.nodeEnv === undefined) delete process.env.NODE_ENV;
          else process.env.NODE_ENV = previousEnvironment.nodeEnv;
          if (previousEnvironment.databaseUrl === undefined) delete process.env.DATABASE_URL;
          else process.env.DATABASE_URL = previousEnvironment.databaseUrl;
          if (previousEnvironment.databaseSsl === undefined) delete process.env.DATABASE_SSL;
          else process.env.DATABASE_SSL = previousEnvironment.databaseSsl;
          if (previousEnvironment.composerDbUrl === undefined) delete process.env.COMPOSER_DB_URL;
          else process.env.COMPOSER_DB_URL = previousEnvironment.composerDbUrl;
          if (previousEnvironment.rpcUrl === undefined) delete process.env.RPC_URL;
          else process.env.RPC_URL = previousEnvironment.rpcUrl;
          if (previousEnvironment.adminAddress === undefined) delete process.env.ADMIN_ADDRESS;
          else process.env.ADMIN_ADDRESS = previousEnvironment.adminAddress;
        }
      }
    }
  }
});
