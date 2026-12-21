import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import supertest from 'supertest';
import { createDbDiagnosticHandler } from '../db-diagnostic';

function diagnosticRequest(queryDatabase: () => Promise<unknown>) {
  const app = express();
  app.post('/api/internal/db-check', createDbDiagnosticHandler(queryDatabase));
  return supertest(app);
}

test('DB_DIAGNOSTIC_TOKEN unset disables the diagnostic', async () => {
  delete process.env.DB_DIAGNOSTIC_TOKEN;
  const response = await diagnosticRequest(async () => undefined)
    .post('/api/internal/db-check');
  assert.equal(response.status, 404);
});

test('DB_DIAGNOSTIC_TOKEN containing only whitespace disables the diagnostic', async () => {
  process.env.DB_DIAGNOSTIC_TOKEN = ' \t ';
  const response = await diagnosticRequest(async () => undefined)
    .post('/api/internal/db-check');
  assert.equal(response.status, 404);
});

test('missing Authorization header is rejected', async () => {
  process.env.DB_DIAGNOSTIC_TOKEN = 'correct-token';
  const response = await diagnosticRequest(async () => undefined)
    .post('/api/internal/db-check');
  assert.equal(response.status, 401);
});

test('malformed Bearer header is rejected', async () => {
  process.env.DB_DIAGNOSTIC_TOKEN = 'correct-token';
  const malformedHeaders = [
    'Basic correct-token',
    'Bearer',
    'Bearer correct-token extra',
  ];
  for (const authorization of malformedHeaders) {
    const response = await diagnosticRequest(async () => undefined)
      .post('/api/internal/db-check')
      .set('Authorization', authorization);
    assert.equal(response.status, 401);
  }
});

test('incorrect token is rejected', async () => {
  process.env.DB_DIAGNOSTIC_TOKEN = 'correct-token';
  const response = await diagnosticRequest(async () => undefined)
    .post('/api/internal/db-check')
    .set('Authorization', 'Bearer incorrect-token');
  assert.equal(response.status, 401);
});

test('correct token reports successful query', async () => {
  process.env.DB_DIAGNOSTIC_TOKEN = 'correct-token';
  let queried = false;
  const response = await diagnosticRequest(async () => {
    queried = true;
  }).post('/api/internal/db-check')
    .set('Authorization', 'Bearer correct-token');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ok: true, database: 'connected' });
  assert.equal(queried, true);
});

test('database query failure reports generic unavailable result', async () => {
  process.env.DB_DIAGNOSTIC_TOKEN = 'correct-token';
  const response = await diagnosticRequest(async () => {
    throw new Error('sensitive database error');
  }).post('/api/internal/db-check')
    .set('Authorization', 'Bearer correct-token');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ok: false, database: 'unavailable' });
});
