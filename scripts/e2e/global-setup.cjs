const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ethers } = require('ethers');
const { Pool } = require('pg');
const {
  CreateBucketCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
  HeadBucketCommand,
  DeleteBucketCommand,
} = require('../../backend/node_modules/@aws-sdk/client-s3');

const root = path.resolve(__dirname, '..', '..');
const stateFile = process.env.E2E_STATE_FILE
  || path.join(os.tmpdir(), 'property-proof-e2e-state.json');
process.env.E2E_STATE_FILE = stateFile;

const databaseUrl = 'postgresql://propertyproof_test:local_test_only_123@127.0.0.1:5433/propertyproof_test';
const minioSettingsFile = path.join(os.tmpdir(), 'pp-minio-d9d721a8', 'settings.json');
const password = 'E2E-Test-Password-123!';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitHttp(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`Timed out waiting for local service: ${url}`);
}

async function waitRpc(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      });
      if (response.ok) {
        const result = await response.json();
        if (result.result) return;
      }
    } catch {}
    await sleep(500);
  }
  throw new Error(`Timed out waiting for local Hardhat RPC: ${url}`);
}

async function main() {
  if (!fs.existsSync(minioSettingsFile)) {
    throw new Error(`Local MinIO test settings are missing: ${minioSettingsFile}`);
  }
  const minio = JSON.parse(fs.readFileSync(minioSettingsFile, 'utf8'));
  if (
    minio.endpoint !== 'https://127.0.0.1:9443'
    || minio.bucket !== 'property-proof-object-store-test'
  ) {
    throw new Error('Refusing unexpected local MinIO test settings');
  }
  const caFile = path.join(os.tmpdir(), 'pp-minio-d9d721a8', 'public.crt');
  if (!fs.existsSync(caFile)) throw new Error(`Local MinIO CA certificate is missing: ${caFile}`);
  process.env.NODE_EXTRA_CA_CERTS = caFile;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';

  const basePool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 5000 });
  const identity = await basePool.query('SELECT current_database() AS database, version() AS version');
  if (identity.rows[0]?.database !== 'propertyproof_test') throw new Error('Refusing unexpected PostgreSQL database');
  if (!/^PostgreSQL 17\.12\b/.test(String(identity.rows[0]?.version))) {
    throw new Error('Expected PostgreSQL 17.12');
  }

  const schema = `pp_e2e_${randomUUID().replace(/-/g, '')}`;
  await basePool.query(`CREATE SCHEMA "${schema}"`);
  const isolatedUrl = new URL(databaseUrl);
  isolatedUrl.searchParams.set('options', `-csearch_path=${schema}`);
  const migration = fs.readFileSync(path.join(root, 'backend', 'migrations', '001_round5_postgres.sql'), 'utf8');
  const migrationPool = new Pool({ connectionString: isolatedUrl.toString(), max: 2 });
  await migrationPool.query(migration);

  const bucket = `property-proof-e2e-${randomUUID()}`;
  const s3 = new S3Client({
    region: 'us-east-1',
    endpoint: minio.endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: minio.accessKey,
      secretAccessKey: minio.secretKey,
    },
  });
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  await s3.send(new HeadBucketCommand({ Bucket: bucket }));

  const hardhat = spawn(process.execPath, [
    path.join(root, 'node_modules', 'hardhat', 'internal', 'cli', 'cli.js'),
    'node',
    '--hostname',
    '127.0.0.1',
    '--port',
    '8545',
  ], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let hardhatOutput = '';
  hardhat.stdout.on('data', (chunk) => { hardhatOutput += chunk.toString(); });
  hardhat.stderr.on('data', (chunk) => { hardhatOutput += chunk.toString(); });
  await waitRpc('http://127.0.0.1:8545');

  const deploy = spawnSync(
    'node',
    [
      '-e',
      [
        "const { ethers }=require('ethers');",
        "const fs=require('fs');",
        "const artifact=JSON.parse(fs.readFileSync('artifacts/contracts/PropertyProof.sol/PropertyProof.json','utf8'));",
        "(async()=>{",
        "const provider=new ethers.JsonRpcProvider('http://127.0.0.1:8545',31337);",
        "const signer=await provider.getSigner(0);",
        "const factory=new ethers.ContractFactory(artifact.abi,artifact.bytecode,signer);",
        "const contract=await factory.deploy();await contract.waitForDeployment();",
        "const address=await contract.getAddress();",
        "const runtime=await provider.getCode(address);",
        "console.log(JSON.stringify({address,abi:artifact.abi,runtimeBytecodeHash:ethers.keccak256(runtime),chainId:31337}));",
        "})().catch(e=>{console.error(e);process.exit(1)});",
      ].join(''),
    ],
    { cwd: root, encoding: 'utf8', windowsHide: true },
  );
  if (deploy.status !== 0) throw new Error(`Local contract deployment failed:\n${deploy.stderr}`);
  const deployed = JSON.parse(deploy.stdout.trim().split(/\r?\n/).pop());

  const assetPath = path.join(root, 'frontend', 'src', 'assets', 'PropertyProof.json');
  const originalAsset = fs.readFileSync(assetPath, 'utf8');
  fs.writeFileSync(assetPath, JSON.stringify({
    address: deployed.address,
    expectedAddress: deployed.address,
    abi: deployed.abi,
    runtimeBytecodeHash: deployed.runtimeBytecodeHash,
    runtimeBytecodeLength: (await (async () => {
      const runtime = await new ethers.JsonRpcProvider('http://127.0.0.1:8545', 31337)
        .getCode(deployed.address);
      return (runtime.length - 2) / 2;
    })()),
    chainId: 31337,
    network: 'hardhat-local-e2e',
  }, null, 2));

  const accountPrivateKeys = [
    '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  ];
  accountPrivateKeys.push(ethers.Wallet.createRandom().privateKey);
  accountPrivateKeys.push(ethers.Wallet.createRandom().privateKey);
  const accounts = [];
  for (let index = 0; index < accountPrivateKeys.length; index += 1) {
    const wallet = new ethers.Wallet(accountPrivateKeys[index]);
    accounts.push({
      email: ['admin@e2e.test', 'citizen@e2e.test', 'lawyer@e2e.test'][index],
      address: wallet.address.toLowerCase(),
      encryptedJson: await wallet.encrypt(password),
    });
  }

  const backendEnv = {
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: isolatedUrl.toString(),
    POSTGRES_TEST_DATABASE_URL: isolatedUrl.toString(),
    DATABASE_SSL: 'false',
    RPC_URL: 'http://127.0.0.1:8545',
    CHAIN_ID: '31337',
    PORT: '4500',
    HOST: '127.0.0.1',
    ADMIN_ADDRESS: accounts[0].address,
    TRUSTED_CONTRACT_ADDRESS: deployed.address,
    CONTRACT_ADDRESS: deployed.address,
    TRUSTED_RUNTIME_BYTECODE_HASH: deployed.runtimeBytecodeHash,
    OBJECT_STORE_TEST_ENDPOINT: minio.endpoint,
    OBJECT_STORE_TEST_BUCKET: bucket,
    OBJECT_STORE_TEST_ACCESS_KEY: minio.accessKey,
    OBJECT_STORE_TEST_SECRET_KEY: minio.secretKey,
  };
  const backend = spawn(process.execPath, ['backend/dist/server.js'], {
    cwd: root,
    env: backendEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let backendOutput = '';
  backend.stdout.on('data', (chunk) => { backendOutput += chunk.toString(); });
  backend.stderr.on('data', (chunk) => { backendOutput += chunk.toString(); });
  await waitHttp('http://127.0.0.1:4500/api/properties?limit=1');

  const state = {
    stateFile,
    schema,
    databaseUrl,
    isolatedUrl: isolatedUrl.toString(),
    bucket,
    minioEndpoint: minio.endpoint,
    minioAccessKey: minio.accessKey,
    minioSecretKey: minio.secretKey,
    caFile,
    originalAsset,
    assetPath,
    hardhatPid: hardhat.pid,
    backendPid: backend.pid,
    contractAddress: deployed.address,
    runtimeBytecodeHash: deployed.runtimeBytecodeHash,
    password,
    accounts,
  };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  await s3.destroy();
  await migrationPool.end();
  await basePool.end();
  module.exports = undefined;
}

module.exports = async () => {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    fs.writeFileSync(stateFile, JSON.stringify({
      setupError: error instanceof Error ? error.message : String(error),
    }, null, 2));
    throw error;
  }
};
