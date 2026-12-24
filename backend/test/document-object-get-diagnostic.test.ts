import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
delete process.env.DATABASE_URL;
delete process.env.DATABASE_SSL;
delete process.env.COMPOSER_DB_URL;

test('GetObject diagnostic includes an explicitly allowed provider code', async () => {
  const { documentObjectGetDiagnostic } = await import('../server');
  const error = Object.assign(new Error('provider failure'), {
    name: 'S3ServiceException',
    code: 'AccessDenied',
    $metadata: { httpStatusCode: 403 },
  });

  assert.deepEqual(documentObjectGetDiagnostic(error), {
    errorName: 'S3ServiceException',
    providerCode: 'AccessDenied',
    httpStatusCode: 403,
  });
});

test('GetObject diagnostic omits unknown regex-valid provider codes', async () => {
  const { documentObjectGetDiagnostic } = await import('../server');
  const error = Object.assign(new Error('private details'), {
    name: 'ProviderName',
    code: 'ProviderSpecificCode',
    $metadata: { httpStatusCode: 503 },
  });

  assert.deepEqual(documentObjectGetDiagnostic(error), {
    errorName: 'ProviderName',
    httpStatusCode: 503,
  });
});

test('GetObject diagnostic handles missing and malformed properties', async () => {
  const { documentObjectGetDiagnostic } = await import('../server');

  assert.deepEqual(documentObjectGetDiagnostic({ name: 42, code: {}, $metadata: null }), {
    errorName: 'Unknown',
  });
  assert.deepEqual(
    documentObjectGetDiagnostic({
      name: 'Malformed',
      code: 'NoSuchKey',
      $metadata: { httpStatusCode: 999 },
    }),
    { errorName: 'Malformed', providerCode: 'NoSuchKey' },
  );
});

test('GetObject diagnostic handles null, primitives, and throwing getters safely', async () => {
  const throwing = {};
  Object.defineProperty(throwing, 'name', {
    get() {
      throw new Error('unsafe getter');
    },
  });
  const { documentObjectGetDiagnostic } = await import('../server');
  assert.deepEqual(documentObjectGetDiagnostic(null), { errorName: 'Unknown' });
  assert.deepEqual(documentObjectGetDiagnostic('primitive'), { errorName: 'Unknown' });
  assert.deepEqual(documentObjectGetDiagnostic(42), { errorName: 'Unknown' });
  assert.deepEqual(documentObjectGetDiagnostic(throwing), { errorName: 'Unknown' });
});

test('GetObject diagnostic identifies missing and unreadable object bodies', async () => {
  const { documentObjectGetDiagnostic } = await import('../server');

  assert.deepEqual(
    documentObjectGetDiagnostic(new Error('Object Store response did not contain a body')),
    { errorName: 'Error', objectBody: 'missing' },
  );
  assert.deepEqual(
    documentObjectGetDiagnostic(new Error('Object Store returned an unreadable body')),
    { errorName: 'Error', objectBody: 'unreadable' },
  );
});
