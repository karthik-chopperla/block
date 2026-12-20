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
  composerServiceLoaded: boolean,
  composerPort: number | undefined,
): boolean {
  return nodeEnvironment === 'production' || composerServiceLoaded || composerPort != null;
}

export function initializeLocalStorage(paths: LocalStoragePaths): void {
  if (paths.production) return;

  fs.mkdirSync(paths.uploadsDir, { recursive: true });
  fs.mkdirSync(paths.dataDir, { recursive: true });
  for (const file of [paths.appsFile, paths.documentsFile, paths.assignmentsFile]) {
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
