const fs = require('node:fs');
const os = require('node:os');

const stateFile = process.env.E2E_STATE_FILE
  || require('node:path').join(os.tmpdir(), 'property-proof-e2e-state.json');

function readState() {
  if (!fs.existsSync(stateFile)) throw new Error(`E2E state file missing: ${stateFile}`);
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
}

async function seedLogin(page, email) {
  const state = readState();
  const account = state.accounts.find((item) => item.email === email);
  if (!account) throw new Error(`E2E account missing: ${email}`);
  await page.addInitScript(({ account, accountsKey, password }) => {
    localStorage.setItem(accountsKey, JSON.stringify([account]));
  }, {
    account,
    accountsKey: 'propertyproof.accounts',
    password: state.password,
  });
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(state.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  const signerReady = await page.evaluate(async () => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        await window.__propertyProofAuthForTests?.getSigner?.().getAddress();
        return true;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  });
  if (!signerReady) {
    const details = await page.evaluate(() => ({
      alert: document.querySelector('.alert.err')?.textContent?.trim() ?? null,
      debug: window.__propertyProofAuthDebugForTests ?? [],
      sessionAddress: window.__propertyProofAuthForTests?.address() ?? null,
    }));
    throw new Error(`E2E local wallet signer unavailable after login: ${account.address}; ${JSON.stringify(details)}`);
  }
}

async function logout(page) {
  await page.getByRole('button', { name: 'Logout' }).click();
  await page.waitForURL(/\/login|\/$/);
}

module.exports = { readState, seedLogin, logout };
