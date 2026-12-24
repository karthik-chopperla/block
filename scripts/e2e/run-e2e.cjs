const { spawnSync } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');

const root = path.resolve(__dirname, '..', '..');

function runShell(commandLine, env = process.env) {
  const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', commandLine], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

runShell('npm run compile');
runShell('npm --prefix backend run build');
const playwrightArgs = process.argv.slice(2).join(' ');
runShell(`npx playwright test ${playwrightArgs}`.trim(), {
  ...process.env,
  NODE_EXTRA_CA_CERTS: path.join(os.tmpdir(), 'pp-minio-d9d721a8', 'public.crt'),
  NODE_TLS_REJECT_UNAUTHORIZED: '1',
});
