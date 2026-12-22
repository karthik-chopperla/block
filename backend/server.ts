import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import multer from 'multer';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import type { Server } from 'http';
import { Contract, getAddress, JsonRpcProvider, isAddress, keccak256, verifyMessage } from 'ethers';
import { z } from 'zod';
import { Pool } from 'pg';
import { Readable } from 'stream';
import { initializeLocalStorage, isProductionRuntime } from './local-storage';
import {
  ComposerS3Binding,
  createS3DocumentObjectStore,
  documentObjectKey,
  ObjectCleanupFailure,
  PrivateDocumentObjectStore,
  uploadAndPersistDocument,
} from './document-object-store';
import {
  OwnershipSyncState,
  readPostgresOwnershipSyncState,
  reconcileOwnershipInPostgres,
  writePostgresOwnershipSyncState,
} from './ownership-sync-storage';

interface DocumentObjectGetDiagnostic {
  errorName: string;
  providerCode?: string;
  httpStatusCode?: number;
  objectBody?: 'missing' | 'unreadable';
}

const SAFE_S3_PROVIDER_CODES = new Set([
  'AccessDenied',
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'NoSuchKey',
  'NotFound',
  'NoSuchBucket',
  'SlowDown',
  'InternalError',
  'ServiceUnavailable',
  'RequestTimeout',
  'NetworkingError',
  'TimeoutError',
]);

function safeReadProperty(
  value: unknown,
  property: string,
): unknown {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return undefined;
  }
  try {
    return (value as Record<string, unknown>)[property];
  } catch {
    return undefined;
  }
}

export function documentObjectGetDiagnostic(error: unknown): DocumentObjectGetDiagnostic {
  const candidateName = safeReadProperty(error, 'name');
  const errorName = typeof candidateName === 'string'
    && /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(candidateName)
    ? candidateName
    : typeof safeReadProperty(error, 'message') === 'string' ? 'Error' : 'Unknown';

  let providerCode: string | undefined;
  const candidateCode = safeReadProperty(error, 'code') ?? safeReadProperty(error, 'Code');
  if (typeof candidateCode === 'string' && SAFE_S3_PROVIDER_CODES.has(candidateCode)) {
    providerCode = candidateCode;
  }

  let httpStatusCode: number | undefined;
  const metadata = safeReadProperty(error, '$metadata');
  if ((typeof metadata === 'object' && metadata !== null) || typeof metadata === 'function') {
    const candidateStatus = safeReadProperty(metadata, 'httpStatusCode');
    if (
      typeof candidateStatus === 'number'
      && Number.isInteger(candidateStatus)
      && candidateStatus >= 100
      && candidateStatus <= 599
    ) {
      httpStatusCode = candidateStatus;
    }
  }

  let objectBody: 'missing' | 'unreadable' | undefined;
  const errorMessage = safeReadProperty(error, 'message');
  if (typeof errorMessage === 'string') {
    if (errorMessage === 'Object Store response did not contain a body') {
      objectBody = 'missing';
    } else if (errorMessage === 'Object Store returned an unreadable body') {
      objectBody = 'unreadable';
    }
  }

  return {
    errorName,
    ...(providerCode ? { providerCode } : {}),
    ...(httpStatusCode ? { httpStatusCode } : {}),
    ...(objectBody ? { objectBody } : {}),
  };
}

const PORT = Number(process.env.PORT ?? 4500);
const CHAIN_ID = BigInt(process.env.CHAIN_ID ?? '31337');
const RPC_URL = process.env.RPC_URL ?? 'http://127.0.0.1:8545';
const ROOT = __dirname;
const contractMetadataPath = path.join(ROOT, '..', 'frontend', 'src', 'assets', 'PropertyProof.json');
const contractMetadata = fs.existsSync(contractMetadataPath)
  ? JSON.parse(fs.readFileSync(contractMetadataPath, 'utf-8')) as { address?: string; expectedAddress?: string; runtimeBytecodeHash?: string }
  : {};
const TRUSTED_CONTRACT_ADDRESS = process.env.TRUSTED_CONTRACT_ADDRESS
  ?? contractMetadata.expectedAddress
  ?? contractMetadata.address;
const CONTRACT_ADDRESS = process.env.CONTRACT_ADDRESS ?? TRUSTED_CONTRACT_ADDRESS;
const TRUSTED_RUNTIME_BYTECODE_HASH = process.env.TRUSTED_RUNTIME_BYTECODE_HASH
  ?? contractMetadata.runtimeBytecodeHash;
const ADMIN_ADDRESS = process.env.ADMIN_ADDRESS?.toLowerCase();
const UPLOADS_DIR = path.join(ROOT, 'uploads');
const DATA_DIR = path.join(ROOT, 'data');
const APPS_FILE = path.join(DATA_DIR, 'lawyer-apps.json');
const DOCUMENTS_FILE = path.join(DATA_DIR, 'documents.json');
const OWNERSHIP_FILE = path.join(DATA_DIR, 'ownership-sync.json');
const ACCESS_ASSIGNMENTS_FILE = path.join(DATA_DIR, 'document-access.json');
const DATABASE_URL = process.env.DATABASE_URL;
const NODE_ENV = process.env.NODE_ENV ?? 'development';
const IS_PRODUCTION = isProductionRuntime(process.env.NODE_ENV, process.env.COMPOSER_DB_URL);
const HOST = process.env.HOST
  ?? (NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: process.env.DATABASE_SSL === 'true'
        ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' }
        : false,
    })
  : null;

if (NODE_ENV === 'production') {
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required in production');
  if (process.env.DATABASE_SSL !== 'true') throw new Error('DATABASE_SSL=true is required in production');
  if (process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'true') {
    throw new Error('DATABASE_SSL_REJECT_UNAUTHORIZED=true is required in production');
  }
  if (!process.env.TRUSTED_CONTRACT_ADDRESS || !process.env.TRUSTED_RUNTIME_BYTECODE_HASH) {
    throw new Error('trusted contract deployment configuration is required in production');
  }
  if (!RPC_URL.startsWith('https://')) throw new Error('HTTPS RPC_URL is required in production');
  if (process.env.TLS_TERMINATION !== 'reverse-proxy') {
    throw new Error('TLS_TERMINATION=reverse-proxy is required in production');
  }
  if (!process.env.PUBLIC_FILE_ORIGIN?.startsWith('https://')) {
    throw new Error('PUBLIC_FILE_ORIGIN must use HTTPS in production');
  }
  if (!process.env.PUBLIC_API_URL?.startsWith('https://')) {
    throw new Error('PUBLIC_API_URL must use HTTPS in production');
  }
  if (process.env.CORS_ORIGINS?.split(',').some((origin) => origin.trim() === '*')) {
    throw new Error('wildcard CORS is forbidden in production');
  }
  if (!process.env.CORS_ORIGINS) {
    throw new Error('CORS_ORIGINS is required in production');
  }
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

interface DocumentMetadataRepository {
  insert(document: DocumentRecord): Promise<void>;
  find(documentId: string): Promise<DocumentRecord | null>;
}

interface ComposerBackendService {
  load(): { store: ComposerS3Binding };
}

let documentMetadataRepositoryForTests: DocumentMetadataRepository | null = null;
let documentObjectStore: PrivateDocumentObjectStore | null = NODE_ENV === 'test'
  ? null
  : createS3DocumentObjectStore(
    (require('./service.mjs') as { default: ComposerBackendService }).default.load().store,
  );
if (NODE_ENV !== 'test' && !pool) {
  throw new Error('DATABASE_URL is required for Composer document metadata');
}

export function configureDocumentStorageForTests(
  store: PrivateDocumentObjectStore,
  repository: DocumentMetadataRepository,
): () => void {
  if (NODE_ENV !== 'test') throw new Error('test storage configuration is only available in tests');
  const previousStore = documentObjectStore;
  const previousRepository = documentMetadataRepositoryForTests;
  documentObjectStore = store;
  documentMetadataRepositoryForTests = repository;
  return () => {
    documentObjectStore = previousStore;
    documentMetadataRepositoryForTests = previousRepository;
  };
}

interface Session {
  address: string;
  expiresAt: number;
}

interface ApplicationsMutationResult<T> {
  value: T;
  status: number;
}

const challengeStore = new Map<string, { nonce: string; expiresAt: number }>();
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
  }
}

function readApps(): LawyerApp[] {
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

function writeDocuments(docs: DocumentRecord[]): void {
  const tempFile = `${DOCUMENTS_FILE}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempFile, JSON.stringify(docs, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tempFile, DOCUMENTS_FILE);
    fs.chmodSync(DOCUMENTS_FILE, 0o600);
  } catch (error) {
    if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    throw error;
  }
}

async function createDocumentRecord(document: DocumentRecord): Promise<void> {
  if (documentMetadataRepositoryForTests) {
    await documentMetadataRepositoryForTests.insert(document);
    return;
  }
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
  writeDocuments(docs);
}

async function getDocumentRecord(documentId: string): Promise<DocumentRecord | null> {
  if (documentMetadataRepositoryForTests) {
    return documentMetadataRepositoryForTests.find(documentId);
  }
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

interface LawyerDocumentAssignment {
  lawyerWallet: string;
  applicationId?: string;
  propertyId?: string;
  grantedAt: string;
  grantedBy: string;
  revokedAt?: string;
}

function readDocumentAssignments(): LawyerDocumentAssignment[] {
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

function atomicWriteApps(apps: LawyerApp[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let backupFile: string | null = null;
    try {
      backupFile = createApplicationBackup();
    } catch (error) {
      reject(new Error('could not create application backup'));
      return;
    }
    const tempFile = `${APPS_FILE}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tempFile, JSON.stringify(apps, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tempFile, APPS_FILE);
      fs.chmodSync(APPS_FILE, 0o600);
      resolve();
    } catch (error) {
      try {
        if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
      } catch {
        // Preserve the original write failure.
      }
      reject(error);
    }
  });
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

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(null, false);
  },
});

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
    ['function currentOwner(string) view returns (address)'],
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

function readLocalOwnershipSyncState(): OwnershipSyncState {
  try {
    const raw = fs.readFileSync(OWNERSHIP_FILE, 'utf-8');
    const value = JSON.parse(raw);
    if (!value || typeof value.ownership !== 'object') {
      throw new Error('invalid ownership sync state');
    }
    if (!value.canonicalBlockHashes || typeof value.canonicalBlockHashes !== 'object') {
      value.canonicalBlockHashes = {};
    }
    if (!value.canonicalBlockHash) value.canonicalBlockHash = null;
    return value as OwnershipSyncState;
  } catch {
    throw new Error('ownership synchronization unavailable');
  }
}

async function readOwnershipSyncState(): Promise<OwnershipSyncState> {
  if (pool) return readPostgresOwnershipSyncState(pool);
  if (IS_PRODUCTION) {
    throw new Error('PostgreSQL ownership synchronization is required in production');
  }
  return readLocalOwnershipSyncState();
}

async function writeOwnershipSyncState(state: OwnershipSyncState): Promise<void> {
  if (pool) {
    await writePostgresOwnershipSyncState(pool, state);
    return;
  }
  if (IS_PRODUCTION) {
    throw new Error('PostgreSQL ownership synchronization is required in production');
  }
  fs.writeFileSync(OWNERSHIP_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
}

async function reconcileOwnership(propertyIds: string[]): Promise<void> {
  const contract = await getTrustedContractRead();
  if (!contract) throw new Error('trusted contract unavailable');
  const readCurrentOwner = async (propertyId: string): Promise<string | null> => {
    const owner = await contract['currentOwner'](propertyId);
    if (!isAddress(owner) || owner === '0x0000000000000000000000000000000000000000') {
      return null;
    }
    return getAddress(owner).toLowerCase();
  };
  if (pool) {
    await reconcileOwnershipInPostgres(pool, propertyIds, readCurrentOwner);
    return;
  }

  const state = await readOwnershipSyncState();
  for (const propertyId of propertyIds) {
    const owner = await readCurrentOwner(propertyId);
    if (!owner) continue;
    state.ownership[propertyId] = {
      owner,
      blockNumber: state.lastProcessedBlock,
      source: 'reconciliation',
    };
  }
  state.reconciledAt = new Date().toISOString();
  await writeOwnershipSyncState(state);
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
  const state = await readOwnershipSyncState();
  const latest = await provider.getBlockNumber();
  const finalizedBlock = Math.max(0, latest - Math.max(1, confirmationDepth));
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

  for (let blockNumber = startBlock; blockNumber <= endBlock; blockNumber++) {
    const canonicalBlock = await provider.getBlock(blockNumber);
    if (!canonicalBlock?.hash) {
      throw new Error(`canonical block unavailable: ${blockNumber}`);
    }
    const storedHash = state.canonicalBlockHashes[String(blockNumber)]
      ?? (blockNumber === state.lastProcessedBlock ? state.canonicalBlockHash : null);
    if (storedHash && canonicalBlock.hash !== storedHash) {
      reorganizationDetected = true;
      state.lastProcessedBlock = Math.max(0, blockNumber - 1);
      state.canonicalBlockHash = null;
      await writeOwnershipSyncState(state);
      break;
    }
  }

  if (!reorganizationDetected) {
    const eventFilter = contract.filters['OwnershipTransferred']();
    const events = await contract.queryFilter(eventFilter, startBlock, endBlock);
    const seen = new Set<string>();
    for (const event of events) {
      const typedEvent = event as unknown as {
        args?: { propertyId?: unknown; to?: unknown };
        log?: { transactionHash: string; index: number; blockNumber: number };
        transactionHash?: string;
        logIndex?: number;
        blockNumber?: number;
      };
      const log = typedEvent.log ?? {
        transactionHash: typedEvent.transactionHash ?? '',
        index: typedEvent.logIndex ?? 0,
        blockNumber: typedEvent.blockNumber ?? 0,
      };
      const id = `${log.transactionHash}:${log.index}`;
      if (seen.has(id)) continue;
      seen.add(id);
      if (!typedEvent.args) continue;
      const propertyId = String(typedEvent.args.propertyId);
      const owner = getAddress(String(typedEvent.args.to)).toLowerCase();
      const canonicalEventBlock = await provider.getBlock(log.blockNumber);
      const canonicalEventHash = canonicalEventBlock?.hash ?? '0x0';
      state.ownership[propertyId] = {
        owner,
        blockNumber: log.blockNumber,
        source: 'event',
        transactionHash: log.transactionHash,
        logIndex: log.index,
      };
      if (pool) {
        await pool.query(
          `INSERT INTO ownership_event_dedup
           (transaction_hash, log_index, block_number, property_id, owner_wallet, block_hash)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (transaction_hash, log_index) DO NOTHING`,
          [
            log.transactionHash,
            log.index,
            log.blockNumber,
            propertyId,
            owner,
            canonicalEventHash,
          ],
        ).catch(() => undefined);
      }
      processedEvents++;
    }

    const canonicalEndBlock = await provider.getBlock(endBlock);
    state.canonicalBlockHashes[String(endBlock)] = canonicalEndBlock?.hash ?? '0x0';
    state.lastProcessedBlock = endBlock;
    state.canonicalBlockHash = canonicalEndBlock?.hash ?? null;
    state.reconciledAt = new Date().toISOString();
    await writeOwnershipSyncState(state);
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

app.disable('x-powered-by');
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'same-origin' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
    },
  },
}));

const allowedOrigins = (process.env.CORS_ORIGINS ?? 'http://localhost:4200,http://127.0.0.1:4200')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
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

const challengeSchema = z.object({
  address: z.string().min(1).max(42),
});

app.post('/api/auth/challenge', authLimiter, (req: Request, res: Response) => {
  const parsed = challengeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid wallet address' });

  let address: string;
  try {
    address = normalizeAddress(parsed.data.address);
  } catch {
    return res.status(400).json({ error: 'invalid wallet address' });
  }

  const nonce = crypto.randomBytes(32).toString('hex');
  challengeStore.set(address, { nonce, expiresAt: Date.now() + 5 * 60 * 1000 });
  res.json({ address, nonce, message: `PropertyProof login nonce: ${nonce}` });
});

const verifySchema = z.object({
  address: z.string().min(1).max(42),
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

  const challenge = challengeStore.get(address);
  if (!challenge || challenge.expiresAt < Date.now()) {
    if (challenge) challengeStore.delete(address);
    return res.status(401).json({ error: 'challenge expired or missing' });
  }

  let signer: string;
  try {
    signer = verifyMessage(`PropertyProof login nonce: ${challenge.nonce}`, parsed.data.signature).toLowerCase();
  } catch {
    return res.status(401).json({ error: 'invalid signature' });
  }
  if (signer !== address) return res.status(401).json({ error: 'signature does not match address' });

  challengeStore.delete(address);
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

app.post('/api/files/upload', requireSession, (req: Request, res: Response, next: NextFunction) => {
  upload.single('file')(req, res, (error) => {
    if (error instanceof multer.MulterError) {
      res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'file exceeds 25 MB' : 'invalid upload' });
      return;
    }
    if (error) {
      res.status(400).json({ error: 'only PDF files are allowed' });
      return;
    }
    next();
  });
}, async (req: Request, res: Response) => {
  if (!req.file) return res.status(400).json({ error: 'file required' });
  const buffer = req.file.buffer;
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return res.status(400).json({ error: 'file is not a PDF' });
  }

  const hash = '0x' + crypto.createHash('sha256').update(buffer).digest('hex');
  const session = (req as Request & { session: Session }).session;
  const documentId = crypto.randomUUID();
  const applicationId = typeof req.body?.applicationId === 'string'
    ? req.body.applicationId.slice(0, 255)
    : null;
  const propertyId = typeof req.body?.propertyId === 'string'
    ? req.body.propertyId.slice(0, 255)
    : null;
  const document: DocumentRecord = {
    id: documentId,
    storageFilename: documentObjectKey(documentId),
    applicationId,
    propertyId,
    ownerWallet: session.address,
    uploaderWallet: session.address,
    contentHash: hash,
    originalName: req.file.originalname,
    sizeBytes: req.file.size,
    mimeType: 'application/pdf',
    uploadedAt: new Date().toISOString(),
  };
  if (!documentObjectStore) {
    return res.status(503).json({ error: 'document storage unavailable' });
  }
  try {
    await uploadAndPersistDocument(
      documentObjectStore,
      document.storageFilename,
      buffer,
      () => createDocumentRecord(document),
    );
  } catch (error) {
    console.error(
      error instanceof ObjectCleanupFailure
        ? 'document metadata persistence and object cleanup failed'
        : 'document upload or metadata persistence failed',
    );
    return res.status(503).json({ error: 'document storage unavailable' });
  }
  return res.json({
    filename: documentId,
    documentId,
    originalName: req.file.originalname,
    size: req.file.size,
    mimeType: 'application/pdf',
    hash,
    url: `/api/documents/${documentId}`,
  });
});

app.get('/api/documents/:documentId', requireSession, async (req: Request, res: Response) => {
  let document: DocumentRecord | null;
  try {
    document = await getDocumentRecord(req.params.documentId);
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

  if (!documentObjectStore) {
    return res.status(503).json({ error: 'document storage unavailable' });
  }
  let documentStream: Readable | null;
  try {
    documentStream = await documentObjectStore.get(document.storageFilename);
  } catch (error) {
    console.error('document object retrieval failed', documentObjectGetDiagnostic(error));
    return res.status(503).json({ error: 'document storage unavailable' });
  }
  if (!documentStream) return res.status(404).json({ error: 'not found' });
  res.setHeader('Content-Disposition', `attachment; filename="${document.originalName.replace(/[^\w.-]/g, '_')}"`);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  documentStream.on('error', () => {
    console.error('document object stream failed');
    if (res.headersSent) res.destroy();
    else res.status(503).json({ error: 'document storage unavailable' });
  });
  documentStream.pipe(res);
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
  if (!await isLawyerAddress(lawyerWallet)) {
    return res.status(409).json({ error: 'wallet is not an authorized lawyer' });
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
    const client = await pool.connect();
    try {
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
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
      return res.status(503).json({ error: 'assignment storage unavailable' });
    } finally {
      if (client) client.release();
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

app.use((_req, res) => {
  res.status(404).json({ error: 'not found' });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(error instanceof Error ? error.message : 'unknown server error');
  res.status(500).json({ error: 'internal server error' });
});

export { app, mutateApplications, readApps, reconcileOwnership, getVerifiedCurrentOwner };

function handleStartupFailure(error: unknown): never {
  console.error(error instanceof Error ? 'backend startup failed' : 'startup failed');
  process.exit(1);
}

export async function startServer(port = PORT, host = HOST): Promise<Server> {
  if (pool) {
    const migration = fs.readFileSync(
      path.join(__dirname, 'migrations', '001_round5_postgres.sql'),
      'utf-8',
    );
    await pool.query(migration);
  }
  setInterval(() => {
    void cleanupExpiredSessions();
  }, 60 * 60 * 1000).unref();

  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      server.removeListener('error', reject);
      const protocol = NODE_ENV === 'production' ? 'https' : 'http';
      console.log(`property-proof-backend listening on ${protocol}://${host}:${port}`);
      resolve(server);
    });
    server.once('error', reject);
  });
}

if (require.main === module) {
  void startServer().catch(handleStartupFailure);
}
