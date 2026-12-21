import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, ChildProcess } from 'node:child_process';
import { get } from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';

const backendDirectory = path.resolve(__dirname, '..');
const outputDirectory = path.join(backendDirectory, 'dist');

function testEnvironment(port?: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: '',
    COMPOSER_DB_URL: '',
    HOST: '127.0.0.1',
    PORT: port === undefined ? undefined : String(port),
  };
}

async function unusedPort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  if (!address || typeof address === 'string') {
    throw new Error('test server did not receive a TCP port');
  }
  await new Promise<void>((resolve, reject) => {
    listener.close((error) => error ? reject(error) : resolve());
  });
  return address.port;
}

function waitForOutput(
  child: ChildProcess,
  pattern: RegExp,
  timeoutMs = 10_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => {
      reject(new Error(`process did not become ready; output: ${output}`));
    }, timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      output += chunk;
      if (pattern.test(output)) {
        clearTimeout(timeout);
        resolve(output);
      }
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`process exited before readiness with code ${code}; output: ${output}`));
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
}

async function requestStatus(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = get(`http://127.0.0.1:${port}/`, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode ?? 0));
    });
    request.once('error', reject);
  });
}

test('importing server does not start the HTTP listener', async () => {
  const port = await unusedPort();
  const child = spawn(
    process.execPath,
    ['-e', "require('./dist/server.js')"],
    { cwd: backendDirectory, env: testEnvironment(port), stdio: ['ignore', 'pipe', 'pipe'] },
  );
  try {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await assert.rejects(requestStatus(port), { code: 'ECONNREFUSED' });
  } finally {
    await stopChild(child);
  }
});

for (const [description, entrypoint] of [
  ['direct local execution', 'server.ts'],
  ['Composer entrypoint', 'composer-entry.ts'],
] as const) {
  test(`${description} starts and keeps the HTTP server alive`, async () => {
    const port = await unusedPort();
    const child = spawn(
      process.execPath,
      [path.join(outputDirectory, entrypoint.replace(/\.ts$/, '.js'))],
      { cwd: backendDirectory, env: testEnvironment(port), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    try {
      const output = await waitForOutput(child, /listening on http:\/\/127\.0\.0\.1:/);
      assert.match(output, /property-proof-backend listening/);
      assert.equal(child.exitCode, null, 'server process exited after startup');
      assert.equal(await requestStatus(port), 404);
    } finally {
      await stopChild(child);
    }
  });
}

test('Composer entrypoint exits non-zero and logs when listener startup fails', async () => {
  const child = spawn(
    process.execPath,
    [path.join(outputDirectory, 'composer-entry.js')],
    { cwd: backendDirectory, env: testEnvironment(-1), stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('failed startup did not exit'));
    }, 10_000);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(timeout);
      resolve({ code, stderr });
    });
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /backend startup failed/);
});
