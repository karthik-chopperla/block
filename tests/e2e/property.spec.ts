import { test, expect } from '@playwright/test';
import { readState, seedLogin } from './helpers.cjs';
const { PDFDocument } = require('../../backend/node_modules/pdf-lib');

async function generatedPdf(name: string) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  page.drawText(name);
  return Buffer.from(await pdf.save());
}

test.describe('property browser and local-chain workflow', () => {
  test('admin registers, lists, views, amends and transfers a property through local Hardhat', async ({ page }) => {
    await seedLogin(page, 'admin@e2e.test');
    const state = readState();
    const citizenAddress = state.accounts[1].address;
    const propertyId = `E2E-PROPERTY-${Date.now()}`;

    await page.getByRole('link', { name: 'Register property', exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/register$/);
    const signerAddress = await page.evaluate(async () =>
      window.__propertyProofAuthForTests?.getSigner()
        ? await window.__propertyProofAuthForTests.getSigner().getAddress()
        : null
    );
    expect(signerAddress?.toLowerCase()).toBe(state.accounts[0].address);
    await page.getByLabel('Property ID').fill(propertyId);
    await page.getByLabel('Note').fill('E2E browser registration');
    await page.getByLabel('Recorded owner address').fill(citizenAddress);
    await page.locator('input[type=file]').setInputFiles({
      name: 'registration.pdf',
      mimeType: 'application/pdf',
      buffer: await generatedPdf('E2E registration'),
    });
    await page.getByRole('button', { name: 'Register on-chain' }).click();
    await expect(page.getByText(/Registered and confirmed|Registration submitted/)).toBeVisible({ timeout: 30_000 });

    await page.getByRole('link', { name: 'Search', exact: true }).first().click();
    await page.getByPlaceholder(/Search property ID/).fill(propertyId);
    await page.getByRole('button', { name: 'Search' }).click();
    await expect(page).toHaveURL(new RegExp(`/property/${propertyId}`));
    await expect(page.getByText(propertyId)).toBeVisible();
    await expect(page.getByText(new RegExp(citizenAddress.slice(2), 'i')).first()).toBeVisible();
    await expect(page.locator('table tbody tr')).toHaveCount(1);

    await page.reload();
    await expect(page.getByText(propertyId)).toBeVisible();
    await expect(page.getByText(new RegExp(citizenAddress.slice(2), 'i')).first()).toBeVisible();

    await seedLogin(page, 'admin@e2e.test');
    await page.getByRole('link', { name: 'Amend property', exact: true }).click();
    await page.getByLabel('Property ID').fill(propertyId);
    await page.getByLabel('Note').fill('E2E browser amendment');
    await page.locator('input[type=file]').setInputFiles({
      name: 'amendment.pdf',
      mimeType: 'application/pdf',
      buffer: await generatedPdf('E2E amendment'),
    });
    await page.getByRole('button', { name: 'Submit amendment' }).click();
    await expect(page.getByText(/Amended|amendment|Transaction confirmed/)).toBeVisible({ timeout: 30_000 });

    await page.getByRole('link', { name: 'Transfer ownership', exact: true }).click();
    await page.getByLabel('Property ID').fill(propertyId);
    await page.getByLabel('New owner address').fill(state.accounts[2].address);
    await page.getByRole('button', { name: 'Transfer ownership' }).click();
    await expect(page.getByText(/Transferred|transfer|Transaction confirmed/)).toBeVisible({ timeout: 30_000 });

    await page.getByRole('link', { name: 'Search', exact: true }).first().click();
    await page.waitForFunction(async (expectedPropertyId) => {
      const response = await fetch(`http://127.0.0.1:4500/api/properties?search=${encodeURIComponent(expectedPropertyId)}`);
      if (!response.ok) return false;
      const result = await response.json() as { properties: Array<{ propertyId: string }> };
      return result.properties.some((property) => property.propertyId === expectedPropertyId);
    }, propertyId, { timeout: 30_000 });
    await page.goto(`/property/${propertyId}`);
    await expect(page.getByText(new RegExp(state.accounts[2].address.slice(2), 'i')).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('table tbody tr')).toHaveCount(2);
    await page.reload();
    await expect(page.getByText(new RegExp(state.accounts[2].address.slice(2), 'i')).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('table tbody tr')).toHaveCount(2);
  });

  test('duplicate property registration is rejected rather than reported as success', async ({ page }) => {
    await seedLogin(page, 'admin@e2e.test');
    const state = readState();
    const propertyId = `E2E-DUPLICATE-${Date.now()}`;

    await page.getByRole('link', { name: 'Register property', exact: true }).click();
    await page.getByLabel('Property ID').fill(propertyId);
    await page.getByLabel('Recorded owner address').fill(state.accounts[1].address);
    await page.locator('input[type=file]').setInputFiles({
      name: 'first.pdf',
      mimeType: 'application/pdf',
      buffer: await generatedPdf('First'),
    });
    await page.getByRole('button', { name: 'Register on-chain' }).click();
    await expect(page.getByText(/Registered and confirmed|Registration submitted/)).toBeVisible({ timeout: 30_000 });

    await page.getByRole('link', { name: 'Register property', exact: true }).click();
    await page.getByLabel('Property ID').fill(propertyId);
    await page.getByLabel('Recorded owner address').fill(state.accounts[1].address);
    await page.locator('input[type=file]').setInputFiles({
      name: 'duplicate.pdf',
      mimeType: 'application/pdf',
      buffer: await generatedPdf('Duplicate'),
    });
    await page.getByRole('button', { name: 'Register on-chain' }).click();
    await expect(page.locator('.status.err')).toBeVisible({ timeout: 30_000 });
  });

  test('citizen cannot open property administration routes', async ({ page }) => {
    await seedLogin(page, 'citizen@e2e.test');
    await page.goto('/admin/register');
    await expect(page).not.toHaveURL(/\/admin\/register$/);
    await page.goto('/admin/amend');
    await expect(page).not.toHaveURL(/\/admin\/amend$/);
    await page.goto('/admin/transfer');
    await expect(page).not.toHaveURL(/\/admin\/transfer$/);
  });
});
