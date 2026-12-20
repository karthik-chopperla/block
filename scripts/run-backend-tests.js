const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const backend = path.join(root, 'backend');
const port = 18545;
const rpcUrl = `http://127.0.0.1:${port}`;
const hardhatCli = path.join(root, 'node_modules', 'hardhat', 'internal', 'cli', 'bootstrap.js');
const npmCli = process.env.npm_execpath;

function waitForRpc(node) {
  const deadline = Date.now() + 30000;

  return new Promise((resolve, reject) => {
    node.once('error', (error) => reject(new Error(`Could not start Hardhat node: ${error.message}`)));

    function probe() {
      if (node.exitCode !== null) {
        reject(new Error(`Hardhat node exited with code ${node.exitCode}`));
        return;
      }

      const request = http.request(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, (response) => {
        response.resume();
        if (response.statusCode === 200) {
          resolve();
        } else {
          retry(new Error(`Hardhat RPC returned HTTP ${response.statusCode}`));
        }
      });

      request.on('error', retry);
      request.setTimeout(2000, () => request.destroy(new Error('RPC readiness request timed out')));
      request.end(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_chainId',
        params: [],
      }));

      function retry(error) {
        if (Date.now() >= deadline) {
          reject(new Error(`Hardhat RPC did not become ready: ${error.message}`));
        } else {
          setTimeout(probe, 250);
        }
      }
    }

    probe();
  });
}

async function main() {
  if (!npmCli) throw new Error('npm test must run this backend test runner');
  const node = spawn(process.execPath, [hardhatCli, 'node', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: root,
    stdio: 'ignore',
    windowsHide: true,
  });

  try {
    await waitForRpc(node);
    const result = await new Promise((resolve, reject) => {
      const runner = spawn(process.execPath, [npmCli, '--prefix', backend, 'test'], {
        cwd: root,
        env: { ...process.env, RPC_URL: rpcUrl },
        stdio: 'inherit',
        windowsHide: true,
      });

      runner.on('error', reject);
      runner.on('exit', (code, signal) => {
        if (signal) reject(new Error(`Backend tests terminated by ${signal}`));
        else resolve(code ?? 1);
      });
    });

    if (result !== 0) process.exitCode = result;
  } finally {
    node.kill();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Backend test runner failed');
  process.exitCode = 1;
});
