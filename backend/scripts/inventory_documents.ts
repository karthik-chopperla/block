import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

interface InventoryRow {
  fileURL: string;
  status: 'migrated' | 'missing' | 'mismatched' | 'unresolved';
  storageFilename?: string;
  sha256?: string;
  reason: string;
}

const uploadsDir = process.env.UPLOADS_DIR
  ?? path.join(__dirname, '..', 'uploads');
const registryFile = process.env.DOCUMENT_INVENTORY_FILE
  ?? path.join(__dirname, '..', 'data', 'document-migration-inventory.json');
const inputFile = process.env.HISTORICAL_REFERENCES_FILE;

function extractFilename(fileURL: string): string | null {
  try {
    const url = new URL(fileURL);
    const match = /\/api\/files\/([^/?]+)$/.exec(url.pathname);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function sha256File(filePath: string): string {
  return '0x' + crypto.createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

async function main(): Promise<void> {
  if (!inputFile) throw new Error('HISTORICAL_REFERENCES_FILE is required');
  if (!fs.existsSync(inputFile)) throw new Error(`Input inventory missing: ${inputFile}`);
  const input = JSON.parse(fs.readFileSync(inputFile, 'utf-8'));
  if (!Array.isArray(input)) throw new Error('Historical references must be an array');

  const rows: InventoryRow[] = [];
  for (const entry of input) {
    const fileURL = typeof entry.fileURL === 'string' ? entry.fileURL : '';
    const filename = extractFilename(fileURL);
    if (!filename) {
      rows.push({ fileURL, status: 'unresolved', reason: 'not an /api/files/ reference' });
      continue;
    }
    if (!/^\d{13,}-[a-f0-9]{24}\.pdf$/.test(filename)) {
      rows.push({ fileURL, status: 'unresolved', storageFilename: filename, reason: 'unsafe or malformed filename' });
      continue;
    }
    const filePath = path.join(uploadsDir, path.basename(filename));
    if (!fs.existsSync(filePath)) {
      rows.push({ fileURL, status: 'missing', storageFilename: filename, reason: 'file not found' });
      continue;
    }
    const actualHash = sha256File(filePath);
    if (typeof entry.expectedHash === 'string' &&
        entry.expectedHash.toLowerCase() !== actualHash.toLowerCase()) {
      rows.push({
        fileURL,
        status: 'mismatched',
        storageFilename: filename,
        sha256: actualHash,
        reason: 'hash mismatch',
      });
      continue;
    }
    if (!entry.verifiedPropertyId || !entry.verifiedOwnerWallet) {
      rows.push({
        fileURL,
        status: 'unresolved',
        storageFilename: filename,
        sha256: actualHash,
        reason: 'verified property/owner mapping required',
      });
      continue;
    }
    rows.push({
      fileURL,
      status: 'unresolved',
      storageFilename: filename,
      sha256: actualHash,
      reason: 'verified mapping found but private registry migration not executed',
    });
  }

  fs.mkdirSync(path.dirname(registryFile), { recursive: true });
  fs.writeFileSync(registryFile, JSON.stringify(rows, null, 2), { mode: 0o600 });
  const counts = rows.reduce((result, row) => {
    result[row.status] = (result[row.status] ?? 0) + 1;
    return result;
  }, {} as Record<string, number>);
  console.log(JSON.stringify({ total: rows.length, counts, report: registryFile }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'inventory failed');
  process.exit(1);
});
