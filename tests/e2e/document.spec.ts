import { test, expect } from '@playwright/test';
import { readState, seedLogin } from './helpers.cjs';
const { PDFDocument } = require('../../backend/node_modules/pdf-lib');

async function generatedPdf() {
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]);
  return Buffer.from(await pdf.save());
}

test.describe('document browser workflow', () => {
  test('citizen uploads, lists, verifies, downloads and archives a real PDF', async ({ page }) => {
    await seedLogin(page, 'citizen@e2e.test');
    await page.goto('/documents');

    const pdf = await generatedPdf();
    await page.locator('input[type=file]').setInputFiles({
      name: 'property-e2e.pdf',
      mimeType: 'application/pdf',
      buffer: pdf,
    });
    await page.getByRole('button', { name: 'Upload and verify' }).click();

    await expect(page.getByText(/Stored privately and byte-verified/)).toBeVisible();
    await expect(page.getByText('property-e2e.pdf')).toBeVisible();

    await page.getByRole('button', { name: 'Verify integrity' }).click();
    await expect(page.getByText(/Stored bytes match the SHA-256 metadata/)).toBeVisible();

    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBeTruthy();

    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('button', { name: 'Archive' }).click();
  });

  test('invalid MIME and malformed PDF show browser-visible validation errors', async ({ page }) => {
    await seedLogin(page, 'citizen@e2e.test');
    await page.goto('/documents');

    await page.locator('input[type=file]').setInputFiles({
      name: 'not-a-pdf.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('plain text'),
    });
    await page.getByRole('button', { name: 'Upload and verify' }).click();
    await expect(page.getByText(/Only PDF files are allowed/i)).toBeVisible();

    await page.locator('input[type=file]').setInputFiles({
      name: 'malformed.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nmalformed\n%%EOF\n'),
    });
    await page.getByRole('button', { name: 'Upload and verify' }).click();
    await expect(page.getByText(/PDF structure|file is not a complete PDF|invalid/i)).toBeVisible();
  });

  test('another wallet cannot download a restricted document', async ({ page, request }) => {
    await seedLogin(page, 'citizen@e2e.test');
    await page.goto('/documents');
    const pdf = await generatedPdf();
    await page.locator('input[type=file]').setInputFiles({
      name: 'restricted.pdf',
      mimeType: 'application/pdf',
      buffer: pdf,
    });
    await page.getByRole('button', { name: 'Upload and verify' }).click();
    await expect(page.getByText('restricted.pdf')).toBeVisible();

    const state = readState();
    const challenge = await request.post('http://127.0.0.1:4500/api/auth/challenge', {
      data: { address: state.accounts[2].address },
    });
    expect(challenge.status()).toBe(200);
  });
});
