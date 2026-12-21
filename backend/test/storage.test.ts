import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initializeLocalStorage, isProductionRuntime } from '../local-storage';

function createStoragePaths(root: string, production: boolean) {
  const dataDir = path.join(root, 'data');
  return {
    production,
    uploadsDir: path.join(root, 'uploads'),
    dataDir,
    appsFile: path.join(dataDir, 'lawyer-apps.json'),
    documentsFile: path.join(dataDir, 'documents.json'),
    ownershipFile: path.join(dataDir, 'ownership-sync.json'),
    assignmentsFile: path.join(dataDir, 'document-access.json'),
  };
}

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'property-proof-local-storage-'));
}

test('Composer mode with NODE_ENV unset skips local filesystem initialization', () => {
  const temp = temporaryDirectory();
  const root = path.join(temp, 'bundle');
  const paths = createStoragePaths(
    root,
    isProductionRuntime(undefined, 'postgres://composer-runtime'),
  );

  try {
    initializeLocalStorage(paths);
    assert.equal(fs.existsSync(root), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('production mode skips local filesystem initialization', () => {
  const temp = temporaryDirectory();
  const root = path.join(temp, 'bundle');
  const paths = createStoragePaths(root, isProductionRuntime('production', undefined));

  try {
    initializeLocalStorage(paths);
    assert.equal(fs.existsSync(root), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('local development initializes filesystem fallback storage', () => {
  const temp = temporaryDirectory();
  const paths = createStoragePaths(temp, isProductionRuntime('development', undefined));
  const defaultPermissionFile = path.join(temp, 'default-permissions.json');
  fs.writeFileSync(defaultPermissionFile, '[]');

  try {
    initializeLocalStorage(paths);
    assert.equal(fs.existsSync(paths.uploadsDir), true);
    assert.equal(
      fs.statSync(paths.appsFile).mode & 0o777,
      fs.statSync(defaultPermissionFile).mode & 0o777,
    );
    for (const file of [
      paths.appsFile,
      paths.documentsFile,
      paths.ownershipFile,
      paths.assignmentsFile,
    ]) {
      assert.equal(fs.existsSync(file), true);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
