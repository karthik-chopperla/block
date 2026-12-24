import fs from 'fs';

export interface LocalStoragePaths {
  production: boolean;
  uploadsDir: string;
  dataDir: string;
  appsFile: string;
  documentsFile: string;
  ownershipFile: string;
  assignmentsFile: string;
}

export function isProductionRuntime(
  nodeEnvironment: string | undefined,
  composerDbUrl: string | undefined,
): boolean {
  return nodeEnvironment === 'production' || Boolean(composerDbUrl);
}

export function initializeLocalStorage(paths: LocalStoragePaths): void {
  if (paths.production) return;

  fs.mkdirSync(paths.uploadsDir, { recursive: true });
  fs.mkdirSync(paths.dataDir, { recursive: true });
  if (!fs.existsSync(paths.appsFile)) fs.writeFileSync(paths.appsFile, '[]');
  for (const file of [paths.documentsFile, paths.assignmentsFile]) {
    if (!fs.existsSync(file)) fs.writeFileSync(file, '[]', { mode: 0o600 });
  }
  if (!fs.existsSync(paths.ownershipFile)) {
    fs.writeFileSync(
      paths.ownershipFile,
      JSON.stringify({ lastProcessedBlock: 0, reconciledAt: null, ownership: {} }, null, 2),
      { mode: 0o600 },
    );
  }
}
