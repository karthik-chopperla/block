const fs = require('node:fs');
const path = require('node:path');

const backendDirectory = path.resolve(__dirname, '..');
const distDirectory = path.join(backendDirectory, 'dist');

function copyAndVerify(sourcePath, destinationPath) {
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  fs.copyFileSync(sourcePath, destinationPath);

  const source = fs.readFileSync(sourcePath);
  const destination = fs.readFileSync(destinationPath);
  if (!source.equals(destination)) {
    throw new Error(`Build artifact does not match source: ${destinationPath}`);
  }
}

copyAndVerify(
  path.join(backendDirectory, 'service.mjs'),
  path.join(distDirectory, 'service.mjs'),
);

copyAndVerify(
  path.join(backendDirectory, 'migrations', '001_round5_postgres.sql'),
  path.join(distDirectory, 'migrations', '001_round5_postgres.sql'),
);

copyAndVerify(
  path.join(backendDirectory, 'migrations', '002_backend_rpc_quota.sql'),
  path.join(distDirectory, 'migrations', '002_backend_rpc_quota.sql'),
);

copyAndVerify(
  path.join(backendDirectory, 'migrations', '003_auth_challenges.sql'),
  path.join(distDirectory, 'migrations', '003_auth_challenges.sql'),
);

copyAndVerify(
  path.join(backendDirectory, '..', 'frontend', 'src', 'assets', 'PropertyProof.json'),
  path.join(distDirectory, 'deployment', 'PropertyProof.json'),
);

const composerEntrypoint = path.join(distDirectory, 'composer-entry.js');
if (!fs.existsSync(composerEntrypoint)) {
  throw new Error(`Build artifact is missing Composer entrypoint: ${composerEntrypoint}`);
}
