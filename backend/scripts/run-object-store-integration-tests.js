const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const {
  CreateBucketCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  S3Client,
} = require('@aws-sdk/client-s3');

const expectedEndpoint = 'https://127.0.0.1:9443';
const expectedBucket = 'property-proof-object-store-test';
const expectedConfirmation = 'LOCAL_MINIO_OBJECT_STORE_TEST_ONLY';

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for local Object Store integration tests`);
  return value;
}

function validateStorageTarget() {
  if (required('OBJECT_STORE_TEST_CONFIRMATION') !== expectedConfirmation) {
    throw new Error('Refusing Object Store tests without explicit local-test confirmation');
  }
  const endpointText = required('OBJECT_STORE_TEST_ENDPOINT');
  let endpoint;
  try {
    endpoint = new URL(endpointText);
  } catch {
    throw new Error('OBJECT_STORE_TEST_ENDPOINT must be a valid HTTPS URL');
  }
  if (
    endpointText !== expectedEndpoint
    || endpoint.protocol !== 'https:'
    || endpoint.hostname !== '127.0.0.1'
    || endpoint.port !== '9443'
    || endpoint.pathname !== '/'
    || endpoint.username
    || endpoint.password
    || endpoint.search
    || endpoint.hash
  ) {
    throw new Error(`Refusing storage endpoint; expected exactly ${expectedEndpoint}`);
  }
  if (required('OBJECT_STORE_TEST_BUCKET') !== expectedBucket) {
    throw new Error(`Refusing storage bucket; expected exactly ${expectedBucket}`);
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('TLS certificate verification must remain enabled');
  }
  const accessKeyId = required('OBJECT_STORE_TEST_ACCESS_KEY');
  const secretAccessKey = required('OBJECT_STORE_TEST_SECRET_KEY');
  if (!accessKeyId.startsWith('pp_test_') || !secretAccessKey.startsWith('pp_test_')) {
    throw new Error('Object Store test credentials must use the dedicated pp_test_ prefix');
  }
  const caFile = path.resolve(required('OBJECT_STORE_TEST_CA_FILE'));
  if (!fs.statSync(caFile).isFile()) {
    throw new Error('OBJECT_STORE_TEST_CA_FILE must point to the local MinIO TLS certificate');
  }
  if (process.env.NODE_EXTRA_CA_CERTS !== caFile) {
    throw new Error('Start Node with NODE_EXTRA_CA_CERTS set to OBJECT_STORE_TEST_CA_FILE');
  }
  return { accessKeyId, secretAccessKey };
}

function validateDatabaseTarget() {
  const configuredUrl = required('POSTGRES_TEST_DATABASE_URL');
  if (process.env.DATABASE_URL) {
    throw new Error('Unset DATABASE_URL before Object Store tests; only POSTGRES_TEST_DATABASE_URL is allowed');
  }
  for (const name of [
    'COMPOSER_DB_URL',
    'PUBLIC_API_URL',
    'PUBLIC_FILE_ORIGIN',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_ENDPOINT_URL',
  ]) {
    if (process.env[name]) {
      throw new Error(`Unset ${name}; external service configuration is forbidden for local integration tests`);
    }
  }
  let url;
  try {
    url = new URL(configuredUrl);
  } catch {
    throw new Error('POSTGRES_TEST_DATABASE_URL must be a valid local test database URL');
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol)
    || url.hostname !== '127.0.0.1'
    || url.port !== '5433'
    || decodeURIComponent(url.pathname.slice(1)) !== 'propertyproof_test'
  ) {
    throw new Error('Refusing PostgreSQL target outside 127.0.0.1:5433/propertyproof_test');
  }
  return configuredUrl;
}

async function ensureBucketAndSnapshot(client) {
  try {
    await client.send(new HeadBucketCommand({ Bucket: expectedBucket }));
  } catch (error) {
    if (error?.$metadata?.httpStatusCode !== 404 && error?.name !== 'NotFound') {
      throw new Error(`Local MinIO is unavailable or the test bucket is inaccessible: ${error.message}`);
    }
    await client.send(new CreateBucketCommand({ Bucket: expectedBucket }));
    await client.send(new HeadBucketCommand({ Bucket: expectedBucket }));
    console.log(`Created dedicated test bucket ${expectedBucket}`);
  }

  const keys = [];
  let continuationToken;
  do {
    const page = await client.send(new ListObjectsV2Command({
      Bucket: expectedBucket,
      Prefix: 'documents/',
      MaxKeys: 1000,
      ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
    }));
    for (const object of page.Contents ?? []) {
      if (typeof object.Key === 'string') keys.push(object.Key);
    }
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);
  console.log(`Verified local MinIO bucket; existing documents/ objects left untouched: ${keys.length}`);
}

async function main() {
  const credentials = validateStorageTarget();
  const databaseUrl = validateDatabaseTarget();
  const storageClient = new S3Client({
    region: 'us-east-1',
    endpoint: expectedEndpoint,
    forcePathStyle: true,
    credentials,
  });
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000 });
  const schema = `pp_object_store_${randomUUID().replace(/-/g, '')}`;
  let schemaCreated = false;
  try {
    const identity = await pool.query(
      'SELECT current_database() AS database, version() AS version',
    );
    if (identity.rows[0]?.database !== 'propertyproof_test') {
      throw new Error('Connected database identity does not match propertyproof_test');
    }
    if (!/^PostgreSQL 17\.12\b/.test(String(identity.rows[0]?.version ?? ''))) {
      throw new Error('Expected the local PostgreSQL 17.12 test server');
    }
    await ensureBucketAndSnapshot(storageClient);

    await pool.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    const isolatedUrl = new URL(databaseUrl);
    isolatedUrl.searchParams.set('options', `-csearch_path=${schema}`);
    const childEnv = {
      ...process.env,
      DATABASE_URL: isolatedUrl.toString(),
      POSTGRES_TEST_DATABASE_URL: isolatedUrl.toString(),
      NODE_ENV: 'test',
      RPC_URL: 'http://127.0.0.1:1',
      OBJECT_STORE_TEST_RUN_ID: randomUUID(),
    };
    console.log(`Verified ${identity.rows[0].version}`);
    console.log(`Database schema is isolated: ${schema}`);

    const result = spawnSync(process.execPath, [
      '--test',
      '--test-concurrency=1',
      '--test-force-exit',
      '-r',
      'ts-node/register',
      'test/object-store.integration.ts',
    ], {
      cwd: path.resolve(__dirname, '..'),
      env: childEnv,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = result.status ?? 1;
  } finally {
    try {
      if (schemaCreated) {
        await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
        console.log(`Removed isolated test schema ${schema}`);
      }
    } finally {
      await storageClient.destroy();
      await pool.end();
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Object Store integration run failed');
  process.exitCode = 1;
});
