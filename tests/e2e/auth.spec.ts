import { test, expect } from '@playwright/test';
import { readState, seedLogin, logout } from './helpers.cjs';

test.describe('wallet authentication and session restoration', () => {
  test('citizen can sign up, reload, logout and reject unauthorized API access', async ({ page, request }) => {
    const suffix = `${Date.now()}`;
    const email = `citizen-${suffix}@e2e.test`;
    const password = 'E2E-Citizen-Password-123!';

    await page.goto('/signup');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Create account' }).click();

    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('button', { name: 'Logout' })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('link', { name: 'Documents' })).toBeVisible();

    const direct = await request.get('http://127.0.0.1:4500/api/documents');
    expect(direct.status()).toBe(401);

    await logout(page);
    await page.goto('/documents');
    await expect(page).toHaveURL(/\/login/);
  });

  test('seeded citizen session restores from the HttpOnly cookie and reconnects server role', async ({ page }) => {
    await seedLogin(page, 'citizen@e2e.test');
    await expect(page.getByRole('button', { name: 'Logout' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('link', { name: 'Documents' })).toBeVisible();
  });

  test('admin and citizen direct route guards are enforced', async ({ page }) => {
    await seedLogin(page, 'citizen@e2e.test');
    await page.goto('/admin');
    await expect(page).not.toHaveURL(/\/admin$/);
  });
});
