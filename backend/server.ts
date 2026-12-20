import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import multer from 'multer';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { Contract, getAddress, JsonRpcProvider, isAddress, keccak256, verifyMessage } from 'ethers';
import { z } from 'zod';
import { Pool, PoolClient } from 'pg';
import { Readable } from 'stream';
import { createS3DocumentObjectStore, DocumentObjectStore, ObjectStoreBinding } from './object-store';
import { initializeLocalStorage, isProductionRuntime } from './local-storage';
import {
  attachUploadCancellation,
  UploadConcurrencyLimiter,
  UploadLease,
} from './upload-concurrency';
import {
  OwnershipEventRecord,
  OwnershipStorage,
} from './ownership-storage';
import {
  PostgresWalletChallengeStore,
  WalletChallengeStore,
  walletChallengeMessage,
} from './challenge-storage';
import { requiredDatabaseTables } from './database-schema';
import { attachFrontendHosting } from './frontend-hosting';
import { checkReadiness } from './readiness';
import { createShutdownHandler } from './server-lifecycle';

interface ComposerRuntimeService {
  load(): { db: { url: string }; store?: ObjectStoreBinding };
  input(): {
    rpcUrl: { expose(): string };
    publicRpcUrl: string;
    chainId: number;
    contractAddress: string;
    runtimeBytecodeHash: string;
    deploymentBlock: string;
    publicApiUrl: string;
    publicFileOrigin: string;
    corsOrigins: string;
    tlsTermination: string;
  };
  port(): number;
}

// Composer bootstraps COMPOSER_DB_URL before loading the service entrypoint.
// Outside Composer, retain the environment-based and file-backed local modes.
const composerService: ComposerRuntimeService | null = process.env.COMPOSER_DB_URL
  ? require('./service.mjs').default as ComposerRuntimeService
  : null;
const composerConfig = composerService?.load();
const composerInput = composerService?.input();
const composer = composerConfig
  ? {
      dbUrl: composerConfig.db.url,
      store: composerConfig.store,
      port: composerService!.port(),
    }
  : {};
const PORT = composer.port ?? Number(process.env.PORT ?? 4500);
const CHAIN_ID = BigInt(composerInput?.chainId ?? process.env.CHAIN_ID ?? '31337');
const RPC_URL = composerInput?.rpcUrl.expose() ?? process.env.RPC_URL ?? 'http://127.0.0.1:8545';
const PUBLIC_SEPOLIA_RPC_URL = composerInput?.publicRpcUrl
  ?? process.env.PUBLIC_SEPOLIA_RPC_URL
  ?? RPC_URL;
const CONTRACT_DEPLOYMENT_BLOCK = Number(
  composerInput?.deploymentBlock ?? process.env.CONTRACT_DEPLOYMENT_BLOCK ?? '1',
);
const SEPOLIA_CHAIN_ID = 11155111n;
const ROOT = __dirname;
const contractMetadataPath = path.join(ROOT, '..', 'frontend', 'src', 'assets', 'PropertyProof.json');
const contractMetadata = fs.existsSync(contractMetadataPath)
  ? JSON.parse(fs.readFileSync(contractMetadataPath, 'utf-8')) as { address?: string; expectedAddress?: string; runtimeBytecodeHash?: string }
  : {};
const TRUSTED_CONTRACT_ADDRESS = composerInput?.contractAddress
  ?? process.env.TRUSTED_CONTRACT_ADDRESS
  ?? contractMetadata.expectedAddress
  ?? contractMetadata.address;
const CONTRACT_ADDRESS = composerInput?.contractAddress
  ?? process.env.CONTRACT_ADDRESS
  ?? TRUSTED_CONTRACT_ADDRESS;
const TRUSTED_RUNTIME_BYTECODE_HASH = composerInput?.runtimeBytecodeHash
  ?? process.env.TRUSTED_RUNTIME_BYTECODE_HASH
  ?? contractMetadata.runtimeBytecodeHash;
const PUBLIC_API_URL = composerInput?.publicApiUrl ?? process.env.PUBLIC_API_URL;
const PUBLIC_FILE_ORIGIN = composerInput?.publicFileOrigin ?? process.env.PUBLIC_FILE_ORIGIN;
const CORS_ORIGINS = composerInput?.corsOrigins ?? process.env.CORS_ORIGINS;
const TLS_TERMINATION = composerInput?.tlsTermination ?? process.env.TLS_TERMINATION;
const ADMIN_ADDRESS = process.env.ADMIN_ADDRESS?.toLowerCase();
const UPLOADS_DIR = path.join(ROOT, 'uploads');
const DATA_DIR = path.join(ROOT, 'data');
const APPS_FILE = path.join(DATA_DIR, 'lawyer-apps.json');
const DOCUMENTS_FILE = path.join(DATA_DIR, 'documents.json');
const OWNERSHIP_FILE = path.join(DATA_DIR, 'ownership-sync.json');
const ACCESS_ASSIGNMENTS_FILE = path.join(DATA_DIR, 'document-access.json');
const DATABASE_URL = composer.dbUrl ?? process.env.DATABASE_URL;
const DATABASE_SSL = composer.dbUrl !== undefined || process.env.DATABASE_SSL === 'true';
const DATABASE_SSL_REJECT_UNAUTHORIZED = composer.dbUrl !== undefined
  || process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false';
const NODE_ENV = process.env.NODE_ENV ?? 'development';
const IS_PRODUCTION = isProductionRuntime(
  process.env.NODE_ENV,
  composerService !== null,
  composer.port,
);
const HOST = process.env.HOST
  ?? (IS_PRODUCTION ? '0.0.0.0' : '127.0.0.1');

export function parseCorsOrigins(value: string, production: boolean): string[] {
  const origins = value.split(',').map((origin) => origin.trim()).filter(Boolean);
  if (origins.length === 0) throw new Error('CORS_ORIGINS must contain at least one origin');
  if (!production) return origins;
  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error('CORS_ORIGINS contains an invalid origin');
    }
    if (origin === '*' || parsed.protocol !== 'https:' || parsed.origin !== origin) {
      throw new Error('production CORS_ORIGINS must contain exact HTTPS origins');
    }
  }
  return origins;
}

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_SSL ? { rejectUnauthorized: DATABASE_SSL_REJECT_UNAUTHORIZED } : false,
      max: 5,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      statement_timeout: 30_000,
      query_timeout: 35_000,
    })
  : null;

function validateHttpsOrigin(value: string | undefined, name: string): void {
  if (!value) throw new Error(`${name} is required in production`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTPS origin`);
  }
  if (parsed.protocol !== 'https:'
    || parsed.origin !== value
    || parsed.hostname.endsWith('.invalid')
    || parsed.username
    || parsed.password) {
    throw new Error(`${name} must be an exact HTTPS origin`);
  }
}

function validateHttpsEndpoint(value: string, name: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTPS URL`);
  }
  if (parsed.protocol !== 'https:'
    || parsed.hostname.endsWith('.invalid')
    || parsed.username
    || parsed.password) {
    throw new Error(`${name} must be a valid HTTPS URL`);
  }
}

if (IS_PRODUCTION) {
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required in production');
  if (!DATABASE_SSL) throw new Error('DATABASE_SSL=true is required in production');
  if (!DATABASE_SSL_REJECT_UNAUTHORIZED) {
    throw new Error('DATABASE_SSL_REJECT_UNAUTHORIZED=true is required in production');
  }
  if (!TRUSTED_CONTRACT_ADDRESS || !TRUSTED_RUNTIME_BYTECODE_HASH) {
    throw new Error('trusted contract deployment configuration is required in production');
  }
  if (CHAIN_ID !== SEPOLIA_CHAIN_ID) {
    throw new Error('CHAIN_ID must be 11155111 for the configured Sepolia deployment');
  }
  if (!Number.isSafeInteger(CONTRACT_DEPLOYMENT_BLOCK) || CONTRACT_DEPLOYMENT_BLOCK < 1) {
    throw new Error('CONTRACT_DEPLOYMENT_BLOCK must be a positive safe integer in production');
  }
  validateHttpsEndpoint(RPC_URL, 'RPC_URL');
  validateHttpsEndpoint(PUBLIC_SEPOLIA_RPC_URL, 'PUBLIC_SEPOLIA_RPC_URL');
  if (TLS_TERMINATION !== 'reverse-proxy') {
    throw new Error('TLS_TERMINATION=reverse-proxy is required in production');
  }
  validateHttpsOrigin(PUBLIC_FILE_ORIGIN, 'PUBLIC_FILE_ORIGIN');
  validateHttpsOrigin(PUBLIC_API_URL, 'PUBLIC_API_URL');
  if (!CORS_ORIGINS) {
    throw new Error('CORS_ORIGINS is required in production');
  }
  if (!composer.store) throw new Error('Composer Object Store binding is required in production');
}

initializeLocalStorage({
  production: IS_PRODUCTION,
  uploadsDir: UPLOADS_DIR,
  dataDir: DATA_DIR,
  appsFile: APPS_FILE,
  documentsFile: DOCUMENTS_FILE,
  ownershipFile: OWNERSHIP_FILE,
  assignmentsFile: ACCESS_ASSIGNMENTS_FILE,
});
let documentObjectStore: DocumentObjectStore | null = composer.store
  ? createS3DocumentObjectStore(composer.store, IS_PRODUCTION)
  : null;
let ownershipStorage = new OwnershipStorage(pool, OWNERSHIP_FILE);

type AppStatus = 'pending' | 'approved' | 'rejected';

interface LawyerApp {
  id: string;
  fullName: string;
  email: string;
  walletAddress: string;
  barLicenseNumber: string;
  jurisdiction: string;
  reason: string;
  status: AppStatus;
  rejectReason?: string;
  submittedAt: string;
  resolvedAt?: string;
}

interface DocumentRecord {
  id: string;
  storageFilename: string;
  applicationId: string | null;
  propertyId: string | null;
  ownerWallet: string;
  uploaderWallet: string;
  contentHash: string;
  originalName: string;
  sizeBytes: number;
  mimeType: string;
  uploadedAt: string;
}

interface Session {
  address: string;
  expiresAt: number;
}

interface ApplicationsMutationResult<T> {
  value: T;
  status: number;
}

const challengeStore: WalletChallengeStore = new PostgresWalletChallengeStore(pool);
const sessionStore = new Map<string, Session>();

function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function createSession(token: string, address: string, expiresAt: number): Promise<void> {
  if (pool) {
    await pool.query(
      `INSERT INTO auth_sessions (token_hash, wallet_address, expires_at)
       VALUES ($1, $2, to_timestamp($3 / 1000.0))
       ON CONFLICT (token_hash) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
      [tokenHash(token), address, expiresAt],
    );
    return;
  }
  sessionStore.set(token, { address, expiresAt });
}

async function getSession(token: string): Promise<Session | undefined> {
  if (pool) {
    const result = await pool.query(
      `SELECT wallet_address, expires_at
         FROM auth_sessions
        WHERE token_hash = $1 AND expires_at > now()`,
      [tokenHash(token)],
    );
    if (!result.rows[0]) return undefined;
    return {
      address: result.rows[0].wallet_address,
      expiresAt: new Date(result.rows[0].expires_at).getTime(),
    };
  }
  return sessionStore.get(token);
}

async function revokeSession(token: string): Promise<void> {
  if (pool) {
    await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [tokenHash(token)]);
    return;
  }
  sessionStore.delete(token);
}

async function cleanupExpiredSessions(): Promise<void> {
  if (pool) {
    await pool.query('DELETE FROM auth_sessions WHERE expires_at <= now()');
  } else {
    for (const [token, session] of sessionStore) {
      if (session.expiresAt < Date.now()) sessionStore.delete(token);
    }
    await challengeStore.deleteExpired();
  }
}

function readApps(): LawyerApp[] {
  if (IS_PRODUCTION) throw new Error('JSON application storage is disabled in production');
  if (!fs.existsSync(APPS_FILE)) {
    throw new Error('application storage file missing');
  }
  let raw: string;
  try {
    raw = fs.readFileSync(APPS_FILE, 'utf-8');
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unknown';
    console.error('application storage read failed', code);
    throw new Error('application storage unreadable');
  }
  if (!raw.trim()) {
    throw new Error('application storage is empty');
  }
  let apps: unknown;
  try {
    apps = JSON.parse(raw);
  } catch (error) {
    console.error('application storage contains invalid JSON');
    throw new Error('application storage is corrupted');
  }
  if (!Array.isArray(apps)) {
    throw new Error('application storage is invalid');
  }
  return apps as LawyerApp[];
}

function readDocuments(): DocumentRecord[] {
  if (IS_PRODUCTION) throw new Error('JSON document storage is disabled in production');
  if (!fs.existsSync(DOCUMENTS_FILE)) throw new Error('document registry missing');
  let raw: string;
  try {
    raw = fs.readFileSync(DOCUMENTS_FILE, 'utf-8');
  } catch {
    throw new Error('document registry unreadable');
  }
  if (!raw.trim()) throw new Error('document registry empty');
  const docs = JSON.parse(raw);
  if (!Array.isArray(docs)) throw new Error('document registry invalid');
  return docs as DocumentRecord[];
}

async function renameWithRetry(source: string, destination: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rename(source, destination);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error
        ? String(error.code)
        : '';
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(code) || attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

async function writeDocuments(docs: DocumentRecord[]): Promise<void> {
  if (IS_PRODUCTION) throw new Error('JSON document storage is disabled in production');
  const tempFile = `${DOCUMENTS_FILE}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempFile, JSON.stringify(docs, null, 2), { encoding: 'utf-8', mode: 0o600 });
    await renameWithRetry(tempFile, DOCUMENTS_FILE);
    fs.chmodSync(DOCUMENTS_FILE, 0o600);
  } catch (error) {
    if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    throw error;
  }
}

async function createDocumentRecord(document: DocumentRecord): Promise<void> {
  if (pool) {
    await pool.query(
      `INSERT INTO documents
       (id, storage_filename, application_id, property_id, owner_wallet, uploader_wallet,
        content_hash, original_name, size_bytes, mime_type, uploaded_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        document.id,
        document.storageFilename,
        document.applicationId,
        document.propertyId,
        document.ownerWallet,
        document.uploaderWallet,
        document.contentHash,
        document.originalName,
        document.sizeBytes,
        document.mimeType,
        document.uploadedAt,
      ],
    );
    return;
  }
  const docs = readDocuments();
  docs.push(document);
  await writeDocuments(docs);
}

async function getDocumentRecord(documentId: string): Promise<DocumentRecord | null> {
  if (pool) {
    const result = await pool.query(
      `SELECT id, storage_filename, application_id, property_id, owner_wallet,
              uploader_wallet, content_hash, original_name, size_bytes, mime_type, uploaded_at
         FROM documents
        WHERE id = $1`,
      [documentId],
    );
    if (!result.rows[0]) return null;
    const row = result.rows[0];
    return {
      id: row.id,
      storageFilename: row.storage_filename,
      applicationId: row.application_id,
      propertyId: row.property_id,
      ownerWallet: row.owner_wallet,
      uploaderWallet: row.uploader_wallet,
      contentHash: row.content_hash,
      originalName: row.original_name,
      sizeBytes: Number(row.size_bytes),
      mimeType: row.mime_type,
      uploadedAt: row.uploaded_at.toISOString(),
    };
  }
  return readDocuments().find((document) => document.id === documentId) ?? null;
}

let persistDocumentRecord = createDocumentRecord;
let fetchDocumentRecord = getDocumentRecord;

export function configureDocumentStorageForTests(overrides: {
  objectStore?: DocumentObjectStore | null;
  persist?: typeof createDocumentRecord;
  fetch?: typeof getDocumentRecord;
}): () => void {
  if (NODE_ENV !== 'test') throw new Error('test storage configuration is only available in test mode');
  const previous = {
    objectStore: documentObjectStore,
    persist: persistDocumentRecord,
    fetch: fetchDocumentRecord,
  };
  if ('objectStore' in overrides) documentObjectStore = overrides.objectStore ?? null;
  if (overrides.persist) persistDocumentRecord = overrides.persist;
  if (overrides.fetch) fetchDocumentRecord = overrides.fetch;
  return () => {
    documentObjectStore = previous.objectStore;
    persistDocumentRecord = previous.persist;
    fetchDocumentRecord = previous.fetch;
  };
}

interface LawyerDocumentAssignment {
  lawyerWallet: string;
  applicationId?: string;
  propertyId?: string;
  grantedAt: string;
  grantedBy: string;
  revokedAt?: string;
}

function readDocumentAssignments(): LawyerDocumentAssignment[] {
  if (IS_PRODUCTION) throw new Error('JSON assignment storage is disabled in production');
  try {
    const raw = fs.readFileSync(ACCESS_ASSIGNMENTS_FILE, 'utf-8');
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value as LawyerDocumentAssignment[] : [];
  } catch {
    throw new Error('document assignment registry unavailable');
  }
}

async function isDocumentLawyerAssigned(
  lawyerWallet: string,
  document: DocumentRecord,
): Promise<boolean> {
  if (pool) {
    const result = await pool.query(
      `SELECT 1
         FROM document_access_assignments
        WHERE lower(lawyer_wallet) = lower($1)
          AND revoked_at IS NULL
          AND (
            ($2::varchar IS NOT NULL AND application_id = $2)
            OR ($3::varchar IS NOT NULL AND property_id = $3)
          )
        LIMIT 1`,
      [lawyerWallet, document.applicationId, document.propertyId],
    );
    return (result.rowCount ?? 0) > 0;
  }
  return readDocumentAssignments().some((assignment) =>
    !assignment.revokedAt &&
    assignment.lawyerWallet.toLowerCase() === lawyerWallet.toLowerCase() &&
    (
      (!!assignment.applicationId && assignment.applicationId === document.applicationId) ||
      (!!assignment.propertyId && assignment.propertyId === document.propertyId)
    ),
  );
}

function appRowToLawyerApp(row: any): LawyerApp {
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    walletAddress: row.wallet_address,
    barLicenseNumber: row.bar_license_number,
    jurisdiction: row.jurisdiction,
    reason: row.reason,
    status: row.status,
    rejectReason: row.reject_reason ?? undefined,
    submittedAt: row.submitted_at.toISOString(),
    resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : undefined,
  };
}

async function readAppsDatabase(): Promise<LawyerApp[]> {
  if (!pool) return readApps();
  const result = await pool.query(
    `SELECT id, full_name, email, wallet_address, bar_license_number, jurisdiction,
            reason, status, reject_reason, submitted_at, resolved_at
       FROM lawyer_applications
       ORDER BY submitted_at ASC`,
  );
  return result.rows.map(appRowToLawyerApp);
}

function createApplicationBackup(): string | null {
  if (!fs.existsSync(APPS_FILE)) return null;
  const backupDir = path.join(DATA_DIR, 'backups');
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const backupFile = path.join(
    backupDir,
    `lawyer-apps-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  );
  fs.copyFileSync(APPS_FILE, backupFile);
  fs.chmodSync(backupFile, 0o600);
  return backupFile;
}

let applicationsMutation = Promise.resolve();

async function atomicWriteApps(apps: LawyerApp[]): Promise<void> {
  try {
    createApplicationBackup();
  } catch {
    throw new Error('could not create application backup');
  }
  const tempFile = `${APPS_FILE}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempFile, JSON.stringify(apps, null, 2), { encoding: 'utf-8', mode: 0o600 });
    await renameWithRetry(tempFile, APPS_FILE);
    fs.chmodSync(APPS_FILE, 0o600);
  } catch (error) {
    try {
      if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    } catch {
      // Preserve the original write failure.
    }
    throw error;
  }
}

async function mutateApplications(
  mutation: (apps: LawyerApp[]) => { value: unknown; status: number } | Promise<{ value: unknown; status: number }>,
): Promise<ApplicationsMutationResult<unknown>> {
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('LOCK TABLE lawyer_applications IN SHARE ROW EXCLUSIVE MODE');
      const result = await client.query(
        `SELECT id, full_name, email, wallet_address, bar_license_number, jurisdiction,
                reason, status, reject_reason, submitted_at, resolved_at
           FROM lawyer_applications
           ORDER BY submitted_at ASC
           FOR UPDATE`,
      );
      const apps = result.rows.map(appRowToLawyerApp);
      const mutationResult = await mutation(apps);
      for (const app of apps) {
        await client.query(
          `INSERT INTO lawyer_applications
             (id, full_name, email, wallet_address, bar_license_number, jurisdiction,
              reason, status, reject_reason, submitted_at, resolved_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (id) DO UPDATE SET
             full_name=EXCLUDED.full_name,
             email=EXCLUDED.email,
             wallet_address=EXCLUDED.wallet_address,
             bar_license_number=EXCLUDED.bar_license_number,
             jurisdiction=EXCLUDED.jurisdiction,
             reason=EXCLUDED.reason,
             status=EXCLUDED.status,
             reject_reason=EXCLUDED.reject_reason,
             submitted_at=EXCLUDED.submitted_at,
             resolved_at=EXCLUDED.resolved_at`,
          [
            app.id,
            app.fullName,
            app.email,
            app.walletAddress,
            app.barLicenseNumber,
            app.jurisdiction,
            app.reason,
            app.status,
            app.rejectReason ?? null,
            app.submittedAt,
            app.resolvedAt ?? null,
          ],
        );
      }
      await client.query('COMMIT');
      return mutationResult;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  const operation = applicationsMutation.then(async () => {
    const apps = readApps();
    const result = await mutation(apps);
    await atomicWriteApps(apps);
    return result;
  });
  applicationsMutation = operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}

const MAX_CONCURRENT_UPLOADS = 2;
const uploadConcurrencyLimiter = new UploadConcurrencyLimiter(MAX_CONCURRENT_UPLOADS);
const uploadLeases = new WeakMap<Request, UploadLease>();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024,
    files: 1,
    fields: 2,
    fieldSize: 255,
    parts: 3,
  },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(null, false);
  },
});

function releaseUploadLease(req: Request): void {
  const lease = uploadLeases.get(req);
  if (!lease) return;
  lease.release();
  uploadLeases.delete(req);
}

function uploadConcurrencyGate(req: Request, res: Response, next: NextFunction): void {
  const lease = uploadConcurrencyLimiter.tryAcquire();
  if (!lease) {
    res.status(429).json({ error: 'too many concurrent uploads' });
    return;
  }
  uploadLeases.set(req, lease);
  attachUploadCancellation(lease, req, res);
  next();
}

export function activeUploadCountForTests(): number {
  if (NODE_ENV !== 'test') throw new Error('test upload metrics are only available in test mode');
  return uploadConcurrencyLimiter.activeCount;
}

export function configureOwnershipStorageForTests(storage: OwnershipStorage): () => void {
  if (NODE_ENV !== 'test') throw new Error('test ownership storage configuration is only available in test mode');
  const previous = ownershipStorage;
  ownershipStorage = storage;
  return () => { ownershipStorage = previous; };
}

function sha256OfBuffer(buffer: Buffer): string {
  return '0x' + crypto.createHash('sha256').update(buffer).digest('hex');
}

async function removeStoredDocument(storageFilename: string, localFilename: string): Promise<void> {
  try {
    if (documentObjectStore) {
      await documentObjectStore.delete(storageFilename, AbortSignal.timeout(5_000));
    } else {
      const filePath = path.join(UPLOADS_DIR, localFilename);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
  } catch {
    console.error('orphaned document cleanup failed');
  }
}

function normalizeAddress(address: string): string {
  if (!isAddress(address)) throw new Error('invalid wallet address');
  return getAddress(address).toLowerCase();
}

function getBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim() || null;
}

async function requireSession(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = getBearerToken(req);
  let session: Session | undefined;
  try {
    session = token ? await getSession(token) : undefined;
  } catch {
    res.status(503).json({ error: 'session storage unavailable' });
    return;
  }
  if (!token || !session || session.expiresAt < Date.now()) {
    if (token) await revokeSession(token).catch(() => undefined);
    res.status(401).json({ error: 'authentication required' });
    return;
  }
  (req as Request & { session: Session }).session = session;
  next();
}

async function isAdminAddress(address: string): Promise<boolean> {
  const runtimeAdminAddress = process.env.ADMIN_ADDRESS?.toLowerCase();
  if (runtimeAdminAddress) return address.toLowerCase() === runtimeAdminAddress;
  if (!CONTRACT_ADDRESS) return false;

  const provider = new JsonRpcProvider(RPC_URL, CHAIN_ID);
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) return false;
  if (!await isTrustedContractAddress(provider)) return false;
  const contract = new Contract(CONTRACT_ADDRESS, ['function superAdmin() view returns (address)'], provider);
  return String(await contract['superAdmin']()).toLowerCase() === address.toLowerCase();
}

async function isLawyerAddress(address: string): Promise<boolean> {
  if (!CONTRACT_ADDRESS) return false;
  const provider = new JsonRpcProvider(RPC_URL, CHAIN_ID);
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) return false;
  if (!await isTrustedContractAddress(provider)) return false;
  const contract = new Contract(CONTRACT_ADDRESS, ['function isLawyer(address) view returns (bool)'], provider);
  return Boolean(await contract['isLawyer'](address));
}

async function isTrustedContractAddress(provider: JsonRpcProvider): Promise<boolean> {
  if (!CONTRACT_ADDRESS || !TRUSTED_CONTRACT_ADDRESS || !TRUSTED_RUNTIME_BYTECODE_HASH) return false;
  if (!isAddress(CONTRACT_ADDRESS) || !isAddress(TRUSTED_CONTRACT_ADDRESS)) return false;
  if (getAddress(CONTRACT_ADDRESS).toLowerCase() !== getAddress(TRUSTED_CONTRACT_ADDRESS).toLowerCase()) return false;
  const code = await provider.getCode(TRUSTED_CONTRACT_ADDRESS);
  if (!code || code === '0x') return false;
  return keccak256(code).toLowerCase() === TRUSTED_RUNTIME_BYTECODE_HASH.toLowerCase();
}

async function getTrustedContractRead(): Promise<Contract | null> {
  if (!CONTRACT_ADDRESS || !TRUSTED_CONTRACT_ADDRESS || !TRUSTED_RUNTIME_BYTECODE_HASH) return null;
  const provider = new JsonRpcProvider(RPC_URL, CHAIN_ID);
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) return null;
  if (!await isTrustedContractAddress(provider)) return null;
  return new Contract(
    CONTRACT_ADDRESS,
    [
      'function currentOwner(string) view returns (address)',
      'event PropertyRegistered(string propertyId, bytes32 docHash, address recordedOwner, address submitter)',
      'event OwnershipTransferred(string propertyId, address indexed from, address indexed to)',
    ],
    provider,
  );
}

async function getVerifiedCurrentOwner(propertyId: string): Promise<string | null> {
  const contract = await getTrustedContractRead();
  if (!contract) return null;
  try {
    const owner = await contract['currentOwner'](propertyId);
    if (!isAddress(owner) || owner === '0x0000000000000000000000000000000000000000') {
      return null;
    }
    return getAddress(owner).toLowerCase();
  } catch {
    return null;
  }
}

async function reconcileOwnership(propertyIds: string[]): Promise<void> {
  const contract = await getTrustedContractRead();
  if (!contract) throw new Error('trusted contract unavailable');
  const state = await ownershipStorage.load();
  const updatedPropertyIds: string[] = [];
  for (const propertyId of propertyIds) {
    const owner = await contract['currentOwner'](propertyId);
    if (!isAddress(owner) || owner === '0x0000000000000000000000000000000000000000') {
      continue;
    }
    state.ownership[propertyId] = {
      owner: getAddress(owner).toLowerCase(),
      blockNumber: state.lastProcessedBlock,
      transactionHash: '0x0',
      logIndex: 0,
    };
    updatedPropertyIds.push(propertyId);
  }
  state.reconciledAt = new Date().toISOString();
  await ownershipStorage.saveReconciliation(state, updatedPropertyIds);
}

export interface OwnershipSyncResult {
  startBlock: number;
  finalizedBlock: number;
  processedEvents: number;
  reorganizationDetected: boolean;
}

export async function synchronizeOwnershipEvents(
  confirmationDepth: number = Number(process.env.OWNERSHIP_CONFIRMATION_DEPTH ?? 12),
  maxRange: number = Number(process.env.OWNERSHIP_SYNC_MAX_RANGE ?? 500),
): Promise<OwnershipSyncResult> {
  const contract = await getTrustedContractRead();
  if (!contract) throw new Error('trusted contract unavailable');
  const provider = contract.runner?.provider as JsonRpcProvider | undefined;
  if (!provider) throw new Error('RPC provider unavailable');
  const state = await ownershipStorage.load();
  const latest = await provider.getBlockNumber();
  const finalizedBlock = Math.max(0, latest - Math.max(1, confirmationDepth));
  if (state.lastProcessedBlock > 0) {
    const checkpoint = Math.min(state.lastProcessedBlock, latest);
    const canonicalCheckpoint = await provider.getBlock(checkpoint);
    if (!canonicalCheckpoint?.hash) throw new Error('canonical checkpoint unavailable');
    const storedCheckpointHash = state.canonicalBlockHashes[String(checkpoint)]
      ?? (checkpoint === state.lastProcessedBlock ? state.canonicalBlockHash : null);
    if (storedCheckpointHash
      && canonicalCheckpoint.hash !== storedCheckpointHash) {
      await ownershipStorage.rewind(state, checkpoint);
      return {
        startBlock: state.lastProcessedBlock + 1,
        finalizedBlock,
        processedEvents: 0,
        reorganizationDetected: true,
      };
    }
    if (state.lastProcessedBlock > latest) {
      await ownershipStorage.rewind(state, latest + 1);
      return {
        startBlock: latest + 1,
        finalizedBlock,
        processedEvents: 0,
        reorganizationDetected: true,
      };
    }
  }
  const startBlock = state.lastProcessedBlock + 1;
  if (startBlock > finalizedBlock) {
    return {
      startBlock,
      finalizedBlock,
      processedEvents: 0,
      reorganizationDetected: false,
    };
  }

  const endBlock = Math.min(finalizedBlock, startBlock + Math.max(1, maxRange) - 1);
  let reorganizationDetected = false;
  let processedEvents = 0;
  const canonicalBlocks: Array<{ blockNumber: number; blockHash: string }> = [];

  for (let blockNumber = startBlock; blockNumber <= endBlock; blockNumber++) {
    const canonicalBlock = await provider.getBlock(blockNumber);
    if (!canonicalBlock?.hash) {
      throw new Error(`canonical block unavailable: ${blockNumber}`);
    }
    canonicalBlocks.push({ blockNumber, blockHash: canonicalBlock.hash });
    const storedHash = state.canonicalBlockHashes[String(blockNumber)]
      ?? (blockNumber === state.lastProcessedBlock ? state.canonicalBlockHash : null);
    if (storedHash && canonicalBlock.hash !== storedHash) {
      reorganizationDetected = true;
      await ownershipStorage.rewind(state, blockNumber);
      break;
    }
  }

  if (!reorganizationDetected) {
    const registrationEvents = await contract.queryFilter(
      contract.filters['PropertyRegistered'](),
      startBlock,
      endBlock,
    );
    const eventFilter = contract.filters['OwnershipTransferred']();
    const transferEvents = await contract.queryFilter(eventFilter, startBlock, endBlock);
    const events = [
      ...registrationEvents.flatMap((event) => 'args' in event ? [{
        event,
        propertyId: String(event.args.propertyId),
        owner: String(event.args.recordedOwner),
      }] : []),
      ...transferEvents.flatMap((event) => 'args' in event ? [{
        event,
        propertyId: String(event.args.propertyId),
        owner: String(event.args.to),
      }] : []),
    ].sort((left, right) =>
      left.event.blockNumber - right.event.blockNumber
      || left.event.index - right.event.index,
    );
    const seen = new Set<string>();
    const ownershipEvents: OwnershipEventRecord[] = [];
    for (const { event, propertyId, owner: ownerValue } of events) {
      const log = {
        transactionHash: event.transactionHash,
        index: event.index,
        blockNumber: event.blockNumber,
      };
      const id = `${log.transactionHash}:${log.index}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const owner = getAddress(ownerValue).toLowerCase();
      const canonicalEventHash = state.canonicalBlockHashes[String(log.blockNumber)]
        ?? canonicalBlocks.find((block) => block.blockNumber === log.blockNumber)?.blockHash;
      if (!canonicalEventHash) throw new Error('canonical event block unavailable');
      state.ownership[propertyId] = {
        owner,
        blockNumber: log.blockNumber,
        transactionHash: log.transactionHash,
        logIndex: log.index,
      };
      ownershipEvents.push({
        propertyId,
        owner,
        blockNumber: log.blockNumber,
        transactionHash: log.transactionHash,
        logIndex: log.index,
        blockHash: canonicalEventHash,
      });
    }

    const canonicalEndBlock = await provider.getBlock(endBlock);
    if (!canonicalEndBlock?.hash) throw new Error('canonical end block unavailable');
    for (const block of canonicalBlocks) {
      state.canonicalBlockHashes[String(block.blockNumber)] = block.blockHash;
    }
    state.lastProcessedBlock = endBlock;
    state.canonicalBlockHash = canonicalEndBlock.hash;
    state.reconciledAt = new Date().toISOString();
    processedEvents = await ownershipStorage.saveBatch(state, ownershipEvents, canonicalBlocks);
  }

  return { startBlock, finalizedBlock, processedEvents, reorganizationDetected };
}

export function documentOwnershipPolicy(
  sessionAddress: string,
  document: DocumentRecord,
  currentOwner: string | null,
  administrator: boolean,
  assignedLawyer: boolean,
): {
  allowed: boolean;
  reason: 'uploader' | 'current_owner' | 'administrator' | 'assigned_lawyer' | 'denied';
} {
  const address = sessionAddress.toLowerCase();
  if (address === document.uploaderWallet.toLowerCase()) {
    return { allowed: true, reason: 'uploader' };
  }
  if (currentOwner && address === currentOwner.toLowerCase()) {
    return { allowed: true, reason: 'current_owner' };
  }
  if (administrator) return { allowed: true, reason: 'administrator' };
  if (assignedLawyer) return { allowed: true, reason: 'assigned_lawyer' };
  return { allowed: false, reason: 'denied' };
}

async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const session = (req as Request & { session: Session }).session;
  try {
    if (!await isAdminAddress(session.address)) {
      res.status(403).json({ error: 'administrator role required' });
      return;
    }
  } catch {
    res.status(503).json({ error: 'cannot verify administrator role' });
    return;
  }
  next();
}

const app = express();
const browserConnectOrigins = Array.from(new Set(
  [PUBLIC_SEPOLIA_RPC_URL, PUBLIC_API_URL]
    .filter((value): value is string => Boolean(value))
    .map((value) => new URL(value).origin),
));

app.disable('x-powered-by');
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'same-origin' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      connectSrc: ["'self'", ...browserConnectOrigins],
      imgSrc: ["'self'", 'data:', 'blob:'],
    },
  },
}));

const allowedOrigins = parseCorsOrigins(
  CORS_ORIGINS ?? 'http://localhost:4200,http://127.0.0.1:4200',
  IS_PRODUCTION,
);
if (IS_PRODUCTION
  && (PUBLIC_API_URL !== PUBLIC_FILE_ORIGIN
    || allowedOrigins.length !== 1
    || allowedOrigins[0] !== PUBLIC_FILE_ORIGIN)) {
  throw new Error('production API, frontend, and CORS must use the same exact HTTPS origin');
}
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !allowedOrigins.includes(origin)) {
    res.status(403).json({ error: 'origin not allowed' });
    return;
  }
  next();
});
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) callback(null, true);
    else callback(new Error('origin not allowed'));
  },
  methods: ['GET', 'POST'],
  allowedHeaders: ['Authorization', 'Content-Type'],
}));
app.use(express.json({ limit: '64kb' }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
});
app.use('/api', apiLimiter);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'property-proof-backend' });
});

app.get('/readyz', async (_req, res) => {
  try {
    await checkReadiness({
      pool,
      objectStore: documentObjectStore,
      rpcUrl: RPC_URL,
      expectedChainId: CHAIN_ID,
    });
    res.json({ ok: true, ready: true });
  } catch {
    res.status(503).json({ ok: false, ready: false });
  }
});

const challengeSchema = z.object({
  address: z.string().min(1).max(42),
});

app.post('/api/auth/challenge', authLimiter, async (req: Request, res: Response) => {
  const parsed = challengeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid wallet address' });

  let address: string;
  try {
    address = normalizeAddress(parsed.data.address);
  } catch {
    return res.status(400).json({ error: 'invalid wallet address' });
  }

  try {
    const challenge = await challengeStore.create(address, Date.now() + 5 * 60 * 1000);
    res.json({
      address,
      challengeId: challenge.id,
      nonce: challenge.nonce,
      message: walletChallengeMessage(challenge.id, challenge.nonce),
    });
  } catch {
    res.status(503).json({ error: 'authentication challenge unavailable' });
  }
});

const verifySchema = z.object({
  address: z.string().min(1).max(42),
  challengeId: z.string().uuid(),
  signature: z.string().min(1),
});

app.post('/api/auth/verify', authLimiter, async (req: Request, res: Response) => {
  const parsed = verifySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid authentication payload' });

  let address: string;
  try {
    address = normalizeAddress(parsed.data.address);
  } catch {
    return res.status(400).json({ error: 'invalid wallet address' });
  }

  let challenge;
  try {
    challenge = await challengeStore.find(parsed.data.challengeId, address);
  } catch {
    res.status(503).json({ error: 'authentication challenge unavailable' });
    return;
  }
  if (!challenge) return res.status(401).json({ error: 'challenge expired or missing' });

  let signer: string;
  try {
    signer = verifyMessage(
      walletChallengeMessage(challenge.id, challenge.nonce),
      parsed.data.signature,
    ).toLowerCase();
  } catch {
    return res.status(401).json({ error: 'invalid signature' });
  }
  if (signer !== address) return res.status(401).json({ error: 'signature does not match address' });

  try {
    if (!await challengeStore.consume(challenge)) {
      return res.status(401).json({ error: 'challenge expired or already used' });
    }
  } catch {
    res.status(503).json({ error: 'authentication challenge unavailable' });
    return;
  }
  const token = crypto.randomBytes(32).toString('base64url');
  try {
    await createSession(token, address, Date.now() + 60 * 60 * 1000);
  } catch {
    res.status(503).json({ error: 'session storage unavailable' });
    return;
  }
  res.json({ token, address, expiresIn: 3600 });
});

app.post('/api/auth/logout', authLimiter, async (req: Request, res: Response) => {
  const token = getBearerToken(req);
  if (token) {
    try {
      await revokeSession(token);
    } catch {
      res.status(503).json({ error: 'session storage unavailable' });
      return;
    }
  }
  res.json({ loggedOut: true });
});

app.post('/api/files/upload', requireSession, uploadConcurrencyGate, (req: Request, res: Response, next: NextFunction) => {
  upload.single('file')(req, res, (error) => {
    if (error instanceof multer.MulterError) {
      releaseUploadLease(req);
      res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'file exceeds 25 MB' : 'invalid upload' });
      return;
    }
    if (error) {
      releaseUploadLease(req);
      res.status(400).json({ error: 'only PDF files are allowed' });
      return;
    }
    const lease = uploadLeases.get(req);
    if (!lease?.canProcess()) {
      releaseUploadLease(req);
      return;
    }
    next();
  });
}, async (req: Request, res: Response) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'file required' });
    const buffer = req.file.buffer;
    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
      return res.status(400).json({ error: 'file is not a PDF' });
    }

    const lease = uploadLeases.get(req);
    if (lease?.signal.aborted) return;
    const hash = sha256OfBuffer(buffer);
    const session = (req as Request & { session: Session }).session;
    const documentId = crypto.randomUUID();
    const filename = `${Date.now()}-${crypto.randomBytes(12).toString('hex')}.pdf`;
    const storageFilename = documentObjectStore ? `documents/${filename}` : filename;
    const applicationId = typeof req.body?.applicationId === 'string'
      ? req.body.applicationId.slice(0, 255)
      : null;
    const propertyId = typeof req.body?.propertyId === 'string'
      ? req.body.propertyId.slice(0, 255)
      : null;
    const document: DocumentRecord = {
      id: documentId,
      storageFilename,
      applicationId,
      propertyId,
      ownerWallet: session.address,
      uploaderWallet: session.address,
      contentHash: hash,
      originalName: req.file.originalname.slice(0, 255),
      sizeBytes: req.file.size,
      mimeType: 'application/pdf',
      uploadedAt: new Date().toISOString(),
    };
    try {
      if (documentObjectStore) {
        const uploadTimeout = AbortSignal.timeout(45_000);
        const uploadSignal = lease
          ? AbortSignal.any([lease.signal, uploadTimeout])
          : uploadTimeout;
        await documentObjectStore.put(storageFilename, buffer, 'application/pdf', uploadSignal);
      } else {
        fs.writeFileSync(path.join(UPLOADS_DIR, filename), buffer, { mode: 0o600, flag: 'wx' });
      }
    } catch {
      await removeStoredDocument(storageFilename, filename);
      if (!res.destroyed) res.status(503).json({ error: 'document storage unavailable' });
      return;
    }
    if (lease?.signal.aborted) {
      await removeStoredDocument(storageFilename, filename);
      return;
    }
    try {
      await persistDocumentRecord(document);
      if (!res.destroyed) {
        res.json({
          filename,
          documentId,
          originalName: req.file.originalname,
          size: req.file.size,
          mimeType: 'application/pdf',
          hash,
          url: `/api/documents/${documentId}`,
        });
      }
    } catch {
      await removeStoredDocument(storageFilename, filename);
      if (!res.destroyed) res.status(503).json({ error: 'document registry unavailable' });
    }
  } finally {
    releaseUploadLease(req);
  }
});

app.get('/api/documents/:documentId', requireSession, async (req: Request, res: Response) => {
  let document: DocumentRecord | null;
  try {
    document = await fetchDocumentRecord(req.params.documentId);
  } catch {
    return res.status(503).json({ error: 'document registry unavailable' });
  }
  if (!document) return res.status(404).json({ error: 'not found' });

  const session = (req as Request & { session: Session }).session;
  let admin = false;
  try {
    admin = await isAdminAddress(session.address);
  } catch {
    return res.status(503).json({ error: 'authorization unavailable' });
  }
  let currentOwner: string | null = null;
  if (document.propertyId) {
    currentOwner = await getVerifiedCurrentOwner(document.propertyId);
  }
  const sessionAddress = session.address.toLowerCase();
  const currentOwnerAccess = !!document.propertyId &&
    !!currentOwner &&
    sessionAddress === currentOwner;
  const uploaderAccess = sessionAddress === document.uploaderWallet.toLowerCase();
  let assigned = false;
  try {
    assigned = await isDocumentLawyerAssigned(session.address, document);
  } catch {
    return res.status(503).json({ error: 'document authorization unavailable' });
  }
  const policy = documentOwnershipPolicy(
    session.address,
    document,
    currentOwner,
    admin,
    assigned,
  );
  const allowed = policy.allowed;
  if (!allowed) {
    if (pool) {
      await pool.query(
        `INSERT INTO document_access_events
         (document_id, wallet_address, action, allowed, reason)
         VALUES ($1,$2,'download',$3,$4)`,
        [document.id, session.address, false, assigned ? 'unauthorized_role' : 'not_assigned'],
      ).catch(() => undefined);
    }
    return res.status(403).json({ error: 'not authorized' });
  }
  if (pool) {
    await pool.query(
      `INSERT INTO document_access_events
       (document_id, wallet_address, action, allowed, reason)
       VALUES ($1,$2,'download',$3,$4)`,
      [
        document.id,
        session.address,
        true,
        policy.reason,
      ],
    ).catch(() => undefined);
  }

  let fileStream: Readable | null;
  try {
    if (documentObjectStore) {
      fileStream = await documentObjectStore.get(document.storageFilename);
    } else {
      const filePath = path.join(UPLOADS_DIR, path.basename(document.storageFilename));
      fileStream = fs.existsSync(filePath) ? fs.createReadStream(filePath) : null;
    }
  } catch {
    return res.status(503).json({ error: 'document storage unavailable' });
  }
  if (!fileStream) return res.status(404).json({ error: 'not found' });
  res.setHeader('Content-Type', document.mimeType);
  res.setHeader('Content-Disposition', `attachment; filename="${document.originalName.replace(/[^\w.-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  fileStream.on('error', () => {
    if (!res.headersSent) res.status(503).json({ error: 'document storage unavailable' });
    else res.destroy();
  });
  res.on('close', () => {
    if (!res.writableFinished) fileStream?.destroy();
  });
  fileStream.pipe(res);
});

app.get('/api/files/:filename', (_req, res) => {
  res.status(410).json({ error: 'public document access disabled' });
});

const assignmentSchema = z.object({
  lawyerWallet: z.string().min(1).max(42),
  applicationId: z.string().max(255).optional(),
  propertyId: z.string().max(255).optional(),
});

app.post('/api/documents/assignments', requireSession, requireAdmin, async (req: Request, res: Response) => {
  const parsed = assignmentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid assignment' });
  if ((!parsed.data.applicationId && !parsed.data.propertyId) ||
      (parsed.data.applicationId && parsed.data.propertyId)) {
    return res.status(400).json({ error: 'exactly one application or property is required' });
  }
  let lawyerWallet: string;
  try {
    lawyerWallet = normalizeAddress(parsed.data.lawyerWallet);
  } catch {
    return res.status(400).json({ error: 'invalid lawyer wallet' });
  }
  try {
    if (!await isLawyerAddress(lawyerWallet)) {
      return res.status(409).json({ error: 'wallet is not an authorized lawyer' });
    }
  } catch {
    return res.status(503).json({ error: 'lawyer authorization unavailable' });
  }
  if (parsed.data.applicationId) {
    const apps = pool ? await readAppsDatabase().catch(() => null) : readApps();
    if (!apps || !apps.some((app) => app.id === parsed.data.applicationId)) {
      return res.status(404).json({ error: 'application not found' });
    }
  }
  if (parsed.data.propertyId) {
    if (pool) {
      try {
        const contract = await getTrustedContractRead();
        if (!contract) return res.status(503).json({ error: 'contract authorization unavailable' });
        const owner = await contract['currentOwner'](parsed.data.propertyId);
        if (owner === '0x0000000000000000000000000000000000000000') {
          return res.status(404).json({ error: 'property not found' });
        }
      } catch {
        return res.status(503).json({ error: 'contract authorization unavailable' });
      }
    }
  }
  const session = (req as Request & { session: Session }).session;
  if (pool) {
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      const result = await client.query(
        `INSERT INTO document_access_assignments
         (lawyer_wallet, application_id, property_id, granted_by)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT DO NOTHING
         RETURNING lawyer_wallet`,
        [
          lawyerWallet,
          parsed.data.applicationId ?? null,
          parsed.data.propertyId ?? null,
          session.address,
        ],
      );
      await client.query('COMMIT');
      if (result.rowCount === 0) {
        return res.status(409).json({ error: 'assignment already exists' });
      }
    } catch {
      if (client) await client.query('ROLLBACK').catch(() => undefined);
      return res.status(503).json({ error: 'assignment storage unavailable' });
    } finally {
      client?.release();
    }
  } else {
    const assignments = readDocumentAssignments();
    const duplicate = assignments.some((assignment) =>
      !assignment.revokedAt &&
      assignment.lawyerWallet.toLowerCase() === lawyerWallet.toLowerCase() &&
      (
        (!!parsed.data.applicationId && assignment.applicationId === parsed.data.applicationId) ||
        (!!parsed.data.propertyId && assignment.propertyId === parsed.data.propertyId)
      ),
    );
    if (duplicate) return res.status(409).json({ error: 'assignment already exists' });
    assignments.push({
      lawyerWallet,
      applicationId: parsed.data.applicationId,
      propertyId: parsed.data.propertyId,
      grantedAt: new Date().toISOString(),
      grantedBy: session.address,
    });
    fs.writeFileSync(
      ACCESS_ASSIGNMENTS_FILE,
      JSON.stringify(assignments, null, 2),
      { mode: 0o600 },
    );
  }
  res.status(201).json({ lawyerWallet, applicationId: parsed.data.applicationId, propertyId: parsed.data.propertyId });
});

app.post('/api/documents/assignments/revoke', requireSession, requireAdmin, async (req: Request, res: Response) => {
  const parsed = assignmentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid assignment' });
  if ((!parsed.data.applicationId && !parsed.data.propertyId) ||
      (parsed.data.applicationId && parsed.data.propertyId)) {
    return res.status(400).json({ error: 'exactly one application or property is required' });
  }
  let lawyerWallet: string;
  try {
    lawyerWallet = normalizeAddress(parsed.data.lawyerWallet);
  } catch {
    return res.status(400).json({ error: 'invalid lawyer wallet' });
  }
  if (pool) {
    const result = await pool.query(
      `UPDATE document_access_assignments
          SET revoked_at = now()
        WHERE lower(lawyer_wallet) = lower($1)
          AND (($2::varchar IS NOT NULL AND application_id = $2)
            OR ($3::varchar IS NOT NULL AND property_id = $3))
          AND revoked_at IS NULL`,
      [lawyerWallet, parsed.data.applicationId ?? null, parsed.data.propertyId ?? null],
    );
    if ((result.rowCount ?? 0) === 0) {
      return res.status(404).json({ error: 'active assignment not found' });
    }
  } else {
    const assignments = readDocumentAssignments();
    for (const assignment of assignments) {
      if (assignment.lawyerWallet.toLowerCase() !== lawyerWallet.toLowerCase()) continue;
      if (parsed.data.applicationId && assignment.applicationId !== parsed.data.applicationId) continue;
      if (parsed.data.propertyId && assignment.propertyId !== parsed.data.propertyId) continue;
      assignment.revokedAt = new Date().toISOString();
    }
    fs.writeFileSync(
      ACCESS_ASSIGNMENTS_FILE,
      JSON.stringify(assignments, null, 2),
      { mode: 0o600 },
    );
  }
  res.json({ revoked: true });
});

app.post('/api/admin/ownership/reconcile', requireSession, requireAdmin, async (req: Request, res: Response) => {
  const propertyId = typeof req.body?.propertyId === 'string'
    ? req.body.propertyId.trim().slice(0, 255)
    : '';
  if (!propertyId) return res.status(400).json({ error: 'propertyId required' });
  try {
    await reconcileOwnership([propertyId]);
    res.json({ reconciled: true, propertyId });
  } catch {
    res.status(503).json({ error: 'ownership reconciliation unavailable' });
  }
});

const applicationSchema = z.object({
  fullName: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254),
  walletAddress: z.string().trim().min(1).max(42),
  barLicenseNumber: z.string().trim().min(1).max(100),
  jurisdiction: z.string().trim().min(1).max(150),
  reason: z.string().trim().max(1000).default(''),
});

app.get('/api/lawyer-applications', requireSession, requireAdmin, async (_req, res) => {
  try {
    res.json(await readAppsDatabase());
  } catch (error) {
    console.error(error instanceof Error ? 'application storage unavailable' : 'unknown storage error');
    res.status(503).json({ error: 'application storage unavailable' });
  }
});

app.get('/api/lawyer-applications/by-wallet/:address', requireSession, async (req: Request, res: Response) => {
  let address: string;
  try {
    address = normalizeAddress(req.params.address);
  } catch {
    return res.status(400).json({ error: 'invalid wallet address' });
  }
  const session = (req as Request & { session: Session }).session;
  const admin = await isAdminAddress(session.address);
  if (!admin && session.address !== address) {
    return res.status(403).json({ error: 'wallet ownership required' });
  }
  try {
    const apps = await readAppsDatabase();
    res.json(apps.filter((app) => app.walletAddress.toLowerCase() === address));
  } catch (error) {
    console.error(error instanceof Error ? 'application storage unavailable' : 'unknown storage error');
    res.status(503).json({ error: 'application storage unavailable' });
  }
});

app.post('/api/lawyer-applications', requireSession, async (req: Request, res: Response) => {
  const parsed = applicationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid application payload' });

  let walletAddress: string;
  try {
    walletAddress = normalizeAddress(parsed.data.walletAddress);
  } catch {
    return res.status(400).json({ error: 'invalid wallet address' });
  }
  const session = (req as Request & { session: Session }).session;
  if (session.address !== walletAddress) {
    return res.status(403).json({ error: 'wallet does not match authenticated address' });
  }

  try {
    const result = await mutateApplications((apps) => {
      const existing = apps.find(
        (application) =>
          application.walletAddress.toLowerCase() === walletAddress &&
          application.status !== 'rejected',
      );
      if (existing) {
        return {
          value: { error: 'an application already exists for this wallet', application: existing },
          status: 409,
        };
      }

      const application: LawyerApp = {
        id: crypto.randomUUID(),
        ...parsed.data,
        walletAddress,
        status: 'pending',
        submittedAt: new Date().toISOString(),
      };
      apps.push(application);
      return { value: application, status: 201 };
    });
    res.status(result.status).json(result.value);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'application write failed');
    res.status(500).json({ error: 'could not persist application' });
  }
});

app.post('/api/lawyer-applications/:id/mark-approved', requireSession, requireAdmin, async (req, res) => {
  try {
    const result = await mutateApplications(async (apps) => {
      const application = apps.find((app) => app.id === req.params.id);
      if (!application) return { value: { error: 'not found' }, status: 404 };
      if (application.status !== 'pending') {
        return { value: { error: 'application is no longer pending' }, status: 409 };
      }
      if (!await isLawyerAddress(normalizeAddress(application.walletAddress))) {
        return { value: { error: 'on-chain lawyer role is not granted' }, status: 409 };
      }
      application.status = 'approved';
      application.resolvedAt = new Date().toISOString();
      delete application.rejectReason;
      return { value: application, status: 200 };
    });
    res.status(result.status).json(result.value);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'application approval failed');
    res.status(503).json({ error: 'could not verify or persist application approval' });
  }
});

const rejectSchema = z.object({
  reason: z.string().trim().min(1).max(1000),
});

app.post('/api/lawyer-applications/:id/mark-rejected', requireSession, requireAdmin, async (req, res) => {
  const parsed = rejectSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'valid rejection reason required' });
  try {
    const result = await mutateApplications((apps) => {
      const application = apps.find((app) => app.id === req.params.id);
      if (!application) return { value: { error: 'not found' }, status: 404 };
      if (application.status !== 'pending') {
        return { value: { error: 'application is no longer pending' }, status: 409 };
      }
      application.status = 'rejected';
      application.rejectReason = parsed.data.reason;
      application.resolvedAt = new Date().toISOString();
      return { value: application, status: 200 };
    });
    res.status(result.status).json(result.value);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'application rejection failed');
    res.status(500).json({ error: 'could not persist application rejection' });
  }
});

attachFrontendHosting(
  app,
  path.join(ROOT, 'public'),
  () => ({
    apiBaseUrl: PUBLIC_API_URL ?? '',
    rpcUrl: PUBLIC_SEPOLIA_RPC_URL,
    chainId: Number(CHAIN_ID),
    contractAddress: TRUSTED_CONTRACT_ADDRESS ?? '',
    runtimeBytecodeHash: TRUSTED_RUNTIME_BYTECODE_HASH ?? '',
  }),
);

app.use((_req, res) => {
  res.status(404).json({ error: 'not found' });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(error instanceof Error ? error.message : 'unknown server error');
  res.status(500).json({ error: 'internal server error' });
});

export { app, mutateApplications, readApps, reconcileOwnership, getVerifiedCurrentOwner };

if (require.main === module || composer.port != null || process.env.PORT != null) {
  void (async () => {
    if (pool) {
      const migrationsDir = path.join(ROOT, 'migrations');
      const migrations = fs.readdirSync(migrationsDir)
        .filter((file) => file.endsWith('.sql'))
        .sort();
      for (const migrationFile of migrations) {
        await pool.query(fs.readFileSync(path.join(migrationsDir, migrationFile), 'utf-8'));
      }
      await ownershipStorage.initializeFreshCheckpoint(CONTRACT_DEPLOYMENT_BLOCK);
    }
    if (IS_PRODUCTION) await synchronizeOwnershipEvents();
    setInterval(() => {
      void cleanupExpiredSessions().catch(() => {
        console.error('expired authentication cleanup failed');
      });
    }, 60 * 60 * 1000).unref();
    if (IS_PRODUCTION) {
      let ownershipSyncRunning = false;
      setInterval(() => {
        if (ownershipSyncRunning) return;
        ownershipSyncRunning = true;
        void synchronizeOwnershipEvents()
          .catch(() => console.error('ownership event synchronization failed'))
          .finally(() => { ownershipSyncRunning = false; });
      }, 30_000).unref();
    }
    const server = app.listen(PORT, HOST, () => {
      const protocol = IS_PRODUCTION ? 'https' : 'http';
      console.log(`property-proof-backend listening on ${protocol}://${HOST}:${PORT}`);
    });
    server.requestTimeout = 55_000;
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 5_000;
    const shutdown = createShutdownHandler(server, pool, documentObjectStore, 50_000, 10_000);
    let shuttingDown = false;
    const handleSignal = (signal: NodeJS.Signals) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`received ${signal}; shutting down`);
      void shutdown().then(({ graceful }) => {
        process.exitCode = graceful ? 0 : 1;
      }).catch(() => {
        process.exitCode = 1;
      });
    };
    process.on('SIGTERM', handleSignal);
    process.on('SIGINT', handleSignal);
  })().catch((error) => {
    console.error(error instanceof Error ? 'database startup failed' : 'startup failed');
    process.exit(1);
  });
}
