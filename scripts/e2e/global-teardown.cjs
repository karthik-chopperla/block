const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Pool } = require('pg');
const {
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} = require('../../backend/node_modules/@aws-sdk/client-s3');

async function main() {
  const stateFile = process.env.E2E_STATE_FILE
    || path.join(os.tmpdir(), 'property-proof-e2e-state.json');
  if (!fs.existsSync(stateFile)) return;
  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return;
  }
  if (state.assetPath && state.originalAsset !== undefined) {
    fs.writeFileSync(state.assetPath, state.originalAsset);
  }
  if (state.backendPid) {
    try { process.kill(state.backendPid, 'SIGTERM'); } catch {}
  }
  if (state.hardhatPid) {
    try { process.kill(state.hardhatPid, 'SIGTERM'); } catch {}
  }
  if (state.bucket && state.minioEndpoint && state.minioAccessKey && state.minioSecretKey) {
    const s3 = new S3Client({
      region: 'us-east-1',
      endpoint: state.minioEndpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: state.minioAccessKey,
        secretAccessKey: state.minioSecretKey,
      },
    });
    let continuationToken;
    try {
      do {
        const page = await s3.send(new ListObjectsV2Command({
          Bucket: state.bucket,
          MaxKeys: 1000,
          ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        }));
        const keys = (page.Contents ?? []).map((object) => object.Key).filter(Boolean);
        if (keys.length) {
          await s3.send(new DeleteObjectsCommand({
            Bucket: state.bucket,
            Delete: { Objects: keys.map((Key) => ({ Key })) },
          }));
        }
        continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (continuationToken);
      await s3.send(new DeleteBucketCommand({ Bucket: state.bucket }));
    } finally {
      await s3.destroy();
    }
  }
  if (state.databaseUrl && state.schema) {
    const pool = new Pool({ connectionString: state.databaseUrl, max: 1, connectionTimeoutMillis: 5000 });
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${state.schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  }
  fs.unlinkSync(stateFile);
}

module.exports = async () => {
  await main();
};
