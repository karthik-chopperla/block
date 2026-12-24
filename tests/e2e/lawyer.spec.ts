import { test, expect } from '@playwright/test';
import { seedLogin, logout } from './helpers.cjs';

test.describe('lawyer and administrator browser workflow', () => {
  test('lawyer application, pending status, admin approval and lawyer role restoration', async ({ page }) => {
    const suffix = `${Date.now()}`;
    const email = `lawyer-${suffix}@e2e.test`;
    const password = 'E2E-Lawyer-Password-123!';
    let lawyerAccount: unknown | null = null;

    await page.goto('/signup');
    await page.getByRole('button', { name: 'Lawyer' }).click();
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(password);
    await page.getByLabel('Full name').fill('Browser E2E Lawyer');
    await page.getByLabel('Bar license number').fill(`BAR-E2E-${suffix}`);
    await page.getByLabel('Jurisdiction').fill('Local E2E');
    await page.getByLabel(/Why should the registrar/).fill('Browser end-to-end application');
    await page.getByRole('button', { name: 'Submit application' }).click();

    await expect(page).toHaveURL(/\/pending-approval/, { timeout: 30_000 });
    await expect(page.getByText(/pending|waiting|review/i).first()).toBeVisible();
    lawyerAccount = await page.evaluate(({ email }) => {
      const accounts = JSON.parse(localStorage.getItem('propertyproof.accounts') ?? '[]') as Array<{ email: string }>;
      return accounts.find((account) => account.email === email) ?? null;
    }, { email });
    if (!lawyerAccount) {
      throw new Error(`Dynamic lawyer account was not created in browser storage: ${email}`);
    }

    await page.reload();
    await expect(page).toHaveURL(/\/pending-approval/);

    await logout(page);
    await seedLogin(page, 'admin@e2e.test');
    await page.reload();
    await page.goto('/login');
    await seedLogin(page, 'admin@e2e.test');
    await page.getByRole('link', { name: 'Lawyer applications', exact: true }).click();
    await expect(page.getByText('Browser E2E Lawyer')).toBeVisible();
    const signerState = await page.evaluate(async () => {
      const auth = window.__propertyProofAuthForTests;
      if (!auth) return { auth: false };
      let signerAddress: string | null = null;
      let signerError: string | null = null;
      try {
        signerAddress = await auth.getSigner().getAddress();
      } catch (error) {
        signerError = error instanceof Error ? error.message : String(error);
      }
      const response = await fetch('http://127.0.0.1:4500/api/auth/session', { credentials: 'include' });
      return {
        auth: true,
        sessionAddress: auth.address(),
        signerAddress,
        signerError,
        sessionStatus: response.status,
        sessionBody: await response.text(),
        debug: window.__propertyProofAuthDebugForTests ?? [],
      };
    });
    if (!signerState.signerAddress) {
      throw new Error(`Administrator signer unavailable: ${JSON.stringify(signerState)}`);
    }
    expect(signerState.signerAddress?.toLowerCase()).toBe('0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266');
    await page.getByText('Browser E2E Lawyer').locator('xpath=ancestor::div[contains(@class,"app-card")]')
      .getByRole('button', { name: 'Approve' }).click();

    await expect(page.getByText(/APPROVED/i)).toBeVisible();

    await logout(page);
    await page.goto('/login');
    await page.evaluate((account) => {
      localStorage.setItem('propertyproof.accounts', JSON.stringify(account ? [account] : []));
    }, lawyerAccount);
    const lawyerAccountRegistered = await page.evaluate(
      ({ email }) => window.__propertyProofAuthForTests?.emailIsRegistered(email) ?? false,
      { email },
    );
    expect(lawyerAccountRegistered).toBe(true);
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/lawyer$/);
    await expect(page.getByRole('heading', { name: 'My submissions' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Documents available to review' })).toBeVisible();
  });

  test('citizen cannot navigate to admin or lawyer-only routes', async ({ page }) => {
    await seedLogin(page, 'citizen@e2e.test');
    await page.goto('/lawyer');
    await expect(page).not.toHaveURL(/\/lawyer$/);
    await page.goto('/admin/lawyer-applications');
    await expect(page).not.toHaveURL(/\/admin\/lawyer-applications$/);
  });

  test('approved lawyer document assignment, review, and administrator decision', async ({ page }) => {
    const suffix = `${Date.now()}`;
    const email = `review-lawyer-${suffix}@e2e.test`;
    const password = 'E2E-Review-Lawyer-Password-123!';

    await page.goto('/signup');
    await page.getByRole('button', { name: 'Lawyer' }).click();
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(password);
    await page.getByLabel('Full name').fill('Browser Review Lawyer');
    await page.getByLabel('Bar license number').fill(`BAR-REVIEW-${suffix}`);
    await page.getByLabel('Jurisdiction').fill('Local E2E');
    await page.getByLabel(/Why should the registrar/).fill('Document review browser workflow');
    await page.getByRole('button', { name: 'Submit application' }).click();
    await expect(page).toHaveURL(/\/pending-approval/, { timeout: 30_000 });

    const lawyerAccount = await page.evaluate(({ email }) => {
      const accounts = JSON.parse(localStorage.getItem('propertyproof.accounts') ?? '[]') as Array<{
        email: string;
        address: string;
        encryptedJson: string;
      }>;
      return accounts.find((account) => account.email === email) ?? null;
    }, { email });
    if (!lawyerAccount) throw new Error(`Review lawyer account missing: ${email}`);

    const applicationId = await page.evaluate(async (address) => {
      const response = await fetch(`http://127.0.0.1:4500/api/lawyer-applications/by-wallet/${address}`, {
        credentials: 'include',
      });
      if (!response.ok) throw new Error(`lawyer application lookup failed: ${response.status}`);
      const applications = await response.json() as Array<{ id: string }>;
      if (!applications.length) throw new Error('lawyer application was not persisted');
      return applications[0].id;
    }, lawyerAccount.address);

    await logout(page);
    await seedLogin(page, 'admin@e2e.test');
    await page.reload();
    await page.goto('/login');
    await seedLogin(page, 'admin@e2e.test');
    await page.getByRole('link', { name: 'Lawyer applications', exact: true }).click();
    await expect(page.getByText('Browser Review Lawyer')).toBeVisible();
    await page.getByText('Browser Review Lawyer').locator('xpath=ancestor::div[contains(@class,"app-card")]')
      .getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByText(/APPROVED/i)).toBeVisible({ timeout: 30_000 });

    await page.getByRole('link', { name: 'Assignments & reviews', exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/assignments$/);
    const eligibleWalletValue = await page.locator('select[name="lawyerWallet"] option').nth(1).getAttribute('value');
    expect(eligibleWalletValue).toBeTruthy();
    await page.locator('select[name="lawyerWallet"]').selectOption(eligibleWalletValue!);
    await page.locator('select[name="target"]').selectOption('application');
    await page.locator('input[name="targetId"]').fill(applicationId);
    await page.getByRole('button', { name: 'Create assignment' }).click();
    await expect(page.getByText('Assignment created.')).toBeVisible();

    await logout(page);
    await page.goto('/login');
    await page.evaluate((account) => {
      localStorage.setItem('propertyproof.accounts', JSON.stringify([account]));
    }, lawyerAccount);
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/lawyer$/, { timeout: 30_000 });

    await page.goto('/documents');
    await page.locator('input[type=file]').setInputFiles({
      name: 'review-document.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(
        '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
        + '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'
        + '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n'
        + 'xref\n0 4\n0000000000 65535 f \n'
        + 'trailer\n<< /Size 4 /Root 1 0 R >>\n%%EOF\n',
      ),
    });
    await page.getByLabel(/Application ID/).fill(applicationId);
    await page.getByRole('button', { name: 'Upload and verify' }).click();
    await expect(page.getByText(/Stored privately and byte-verified/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('review-document.pdf')).toBeVisible();

    await page.goto('/lawyer/reviews');
    await expect(page).toHaveURL(/\/lawyer\/reviews$/);
    await page.locator('select[name="assignmentId"]').selectOption({ label: `Application ${applicationId}` });
    await page.locator('select[name="recommendation"]').selectOption('approve');
    await page.locator('textarea[name="content"]').fill('Browser review: documents are consistent and suitable for approval.');
    await page.getByRole('button', { name: 'Submit review' }).click();
    await expect(page.getByText(/Review .* was submitted and is awaiting administrator review/i)).toBeVisible();

    await logout(page);
    await seedLogin(page, 'admin@e2e.test');
    await page.goto('/admin/assignments');
    await expect(page.getByText(/documents are consistent/i)).toBeVisible({ timeout: 30_000 });
    await page.locator('textarea[name="decisionNote"], textarea').first().fill('Accepted after browser review');
    await page.getByText(/documents are consistent/i).locator('xpath=ancestor::article')
      .getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(page.getByText(/Review marked accepted/i)).toBeVisible();

    await logout(page);
    await page.goto('/login');
    await page.evaluate((account) => {
      localStorage.setItem('propertyproof.accounts', JSON.stringify([account]));
    }, lawyerAccount);
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/lawyer$/);
    await page.goto('/lawyer/reviews');
    await expect(page.getByText(/accepted/i).first()).toBeVisible({ timeout: 30_000 });
  });
});
