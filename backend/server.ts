import express, { Express, NextFunction, Request, Response } from 'express';
import cors from 'cors';
import multer from 'multer';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import type { Server } from 'http';
import { Contract, getAddress, JsonRpcProvider, isAddress, keccak256, verifyMessage } from 'ethers';
import { RateLimitedJsonRpcProvider } from './rate-limited-json-rpc-provider';
import { runWithPostgresRpcGate } from './shared-rpc-gate';
import {
  STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK,
  withPostgresAdvisoryTransactionLock,
} from './postgres-advisory-lock';
import { verifyRpcChainId } from './network-identity';
import {
  parseRpcQuotaConfig,
  RpcRequestCharge,
  RpcQuotaLimitError,
  runWithRpcSynchronization,
} from './rpc-quota';
import { z } from 'zod';
import { Pool, PoolClient } from 'pg';
import { Readable } from 'stream';
import { applyBackendMigrations } from './database-migrations';
import {
  logStartupFailure,
  runStartupStage,
} from './startup-diagnostics';
import {
  ContractMetadata,
  hasTrustedDeploymentConfiguration as validateTrustedDeploymentConfiguration,
  loadContractMetadata,
} from './trusted-deployment';
import {
  AuthChallenge,
  AuthChallengeStore,
  createPostgresAuthChallengeStore,
} from './auth-challenges';
import { initializeLocalStorage, isProductionRuntime } from './local-storage';
import {
  ComposerS3Binding,
  createS3DocumentObjectStore,
  documentObjectKey,
  formatObjectStoreError,
  PrivateDocumentObjectStore,
} from './document-object-store';
import {
  classifyBlockchainDocumentVerification,
  DOCUMENT_CATEGORIES,
  DocumentCategory,
  DocumentLifecycleStatus,
  documentArchiveAllowed,
  MAX_DOCUMENT_BYTES,
  readDocumentStream,
  hasValidPdfStructure,
  sha256Document,
  validatePdfUpload,
  verifyDocumentBytes,
} from './document-lifecycle';
import {
  OwnershipSyncState,
  readPostgresOwnershipSyncState,
  reconcileOwnershipInPostgres,
  writePostgresOwnershipSyncState,
} from './ownership-sync-storage';
import {
  classifyPropertyReceipt,
} from './property-transaction-lifecycle';
import {
  canonicalPropertyEventsFromBlock,
  findFirstReorganizedPropertyBlock,
  orderPropertyEvents,
  PropertyBlockFingerprint,
  PropertyEventIdentity,
  PropertyOwnershipReplayEvent,
  PropertyChainRevision,
  propertyEventLogIndex,
  propertySyncRunEndBlock,
  queryEventsInBlockBatches,
  reconstructPropertyOwnership,
  PropertyRevisionEvent,
  replayPropertyOwnersFromCanonicalEvents,
  reconstructPropertyRevision,
} from './property-event-sync';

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
const NODE_ENV = process.env.NODE_ENV ?? 'development';
const IS_PRODUCTION = isProductionRuntime(process.env.NODE_ENV, process.env.COMPOSER_DB_URL);
const configuredChainId = process.env.CHAIN_ID;
const CHAIN_ID = configuredChainId
  ? BigInt(configuredChainId)
  : IS_PRODUCTION ? null : 31337n;
const PROPERTY_CONFIRMATION_DEPTH = 12;
const RPC_URL = process.env.RPC_URL
  ?? (IS_PRODUCTION ? '' : 'http://127.0.0.1:8545');
const configuredRpcInterval = process.env.RPC_MIN_INTERVAL_MS;
const parsedRpcInterval = configuredRpcInterval === undefined
  ? 2_000
  : Number(configuredRpcInterval);
if (
  !Number.isSafeInteger(parsedRpcInterval)
  || parsedRpcInterval < 2_000
  || parsedRpcInterval > 24 * 60 * 60 * 1_000
) {
  throw new Error('RPC_MIN_INTERVAL_MS must be between 2000 and 86400000');
}
const RPC_MIN_INTERVAL_MS = parsedRpcInterval;
const RPC_QUOTA_CONFIG = parseRpcQuotaConfig(process.env);
const ROOT = __dirname;
const contractMetadata: ContractMetadata = loadContractMetadata(ROOT, IS_PRODUCTION);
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
const DOCUMENT_EVENTS_FILE = path.join(DATA_DIR, 'document-lifecycle.jsonl');
const OWNERSHIP_FILE = path.join(DATA_DIR, 'ownership-sync.json');
const ACCESS_ASSIGNMENTS_FILE = path.join(DATA_DIR, 'document-access.json');
const DATABASE_URL = process.env.DATABASE_URL;
const POSTGRES_CONNECTION_TIMEOUT_MS = 5_000;
const POSTGRES_STATEMENT_TIMEOUT_MS = 15_000;
const AUTH_ROLE_RPC_TIMEOUT_MS = 5_000;
const AUTH_SESSION_ROLE_LOOKUP_TIMEOUT_MS = 35_000;
const HOST = process.env.HOST
  ?? (NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      connectionTimeoutMillis: POSTGRES_CONNECTION_TIMEOUT_MS,
      statement_timeout: POSTGRES_STATEMENT_TIMEOUT_MS,
      ssl: process.env.DATABASE_SSL === 'true'
        ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' }
        : false,
    })
  : null;
const postgresAuthChallengeStore = pool
  ? createPostgresAuthChallengeStore(pool)
  : null;

if (IS_PRODUCTION) {
  if (CHAIN_ID === null) throw new Error('CHAIN_ID is required in production');
  if (!RPC_URL.startsWith('https://')) throw new Error('HTTPS RPC_URL is required in production');
  if (!hasTrustedDeploymentConfiguration()) {
    throw new Error('trusted contract metadata does not match the configured chain');
  }
}

if (NODE_ENV === 'production') {
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required in production');
  if (process.env.DATABASE_SSL !== 'true') throw new Error('DATABASE_SSL=true is required in production');
  if (process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'true') {
    throw new Error('DATABASE_SSL_REJECT_UNAUTHORIZED=true is required in production');
  }
  if (!process.env.TRUSTED_CONTRACT_ADDRESS || !process.env.TRUSTED_RUNTIME_BYTECODE_HASH) {
    throw new Error('trusted contract deployment configuration is required in production');
  }
  if (!TRUSTED_CONTRACT_ADDRESS || !TRUSTED_RUNTIME_BYTECODE_HASH) {
    throw new Error('trusted contract deployment configuration is required in production');
  }
  if (CHAIN_ID === null) throw new Error('CHAIN_ID is required in production');
  if (
    !Number.isSafeInteger(contractMetadata.chainId)
    || BigInt(contractMetadata.chainId!) !== CHAIN_ID
    || !contractMetadata.expectedAddress
    || !isAddress(contractMetadata.expectedAddress)
    || !isAddress(TRUSTED_CONTRACT_ADDRESS)
    || getAddress(contractMetadata.expectedAddress).toLowerCase()
      !== getAddress(TRUSTED_CONTRACT_ADDRESS).toLowerCase()
    || !contractMetadata.runtimeBytecodeHash
    || !/^0x[0-9a-f]{64}$/i.test(TRUSTED_RUNTIME_BYTECODE_HASH)
    || contractMetadata.runtimeBytecodeHash.toLowerCase()
      !== TRUSTED_RUNTIME_BYTECODE_HASH.toLowerCase()
    || !CONTRACT_ADDRESS
    || !isAddress(CONTRACT_ADDRESS)
    || getAddress(CONTRACT_ADDRESS).toLowerCase()
      !== getAddress(TRUSTED_CONTRACT_ADDRESS).toLowerCase()
  ) {
    throw new Error('trusted contract metadata does not match the configured chain');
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

const sharedRpcRequestGate = <T>(
  charge: RpcRequestCharge,
  request: () => Promise<T>,
): Promise<T> => {
  if (!pool) {
    if (IS_PRODUCTION) throw new Error('shared RPC request coordination unavailable');
    return request();
  }
  return runWithPostgresRpcGate(pool, RPC_MIN_INTERVAL_MS, RPC_QUOTA_CONFIG, charge, request);
};
const rpcProvider = new RateLimitedJsonRpcProvider(
  RPC_URL,
  RPC_MIN_INTERVAL_MS,
  sharedRpcRequestGate,
);
// Role checks explicitly verify eth_chainId before contract access.
const authRoleRpcProvider = new RateLimitedJsonRpcProvider(
  RPC_URL,
  RPC_MIN_INTERVAL_MS,
  sharedRpcRequestGate,
  CHAIN_ID ?? 31337n,
  AUTH_ROLE_RPC_TIMEOUT_MS,
);

initializeLocalStorage({
  production: IS_PRODUCTION,
  uploadsDir: UPLOADS_DIR,
  dataDir: DATA_DIR,
  appsFile: APPS_FILE,
  documentsFile: DOCUMENTS_FILE,
  ownershipFile: OWNERSHIP_FILE,
  assignmentsFile: ACCESS_ASSIGNMENTS_FILE,
});

type AppStatus = 'pending' | 'approved' | 'rejected' | 'revoked';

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
  category?: DocumentCategory;
  lifecycleStatus?: DocumentLifecycleStatus;
  integrityVerifiedAt?: string | null;
  archivedAt?: string | null;
  archiveReason?: string | null;
}

interface DocumentLifecycleEvent {
  documentId: string;
  actorWallet: string | null;
  action: string;
  previousStatus: string | null;
  newStatus: string | null;
  details: Record<string, unknown>;
}

interface DocumentMetadataRepository {
  insert(document: DocumentRecord): Promise<void>;
  updateLifecycle(
    documentId: string,
    patch: Partial<Pick<DocumentRecord,
      'lifecycleStatus' | 'integrityVerifiedAt' | 'archivedAt' | 'archiveReason'>>,
  ): Promise<void>;
  addLifecycleEvent(event: DocumentLifecycleEvent): Promise<void>;
  find(documentId: string): Promise<DocumentRecord | null>;
  list?(): Promise<DocumentRecord[]>;
  listEvents?(documentId: string): Promise<DocumentLifecycleEvent[]>;
}

interface ComposerBackendService {
  load(): { store: ComposerS3Binding };
}

let documentMetadataRepositoryForTests: DocumentMetadataRepository | null = null;
let adminRoleVerifierForTests: ((address: string) => Promise<boolean | 'verified-admin' | 'verified-not-admin' | 'unknown'>) | null = null;
let lawyerRoleVerifierForTests: ((address: string) => Promise<boolean>) | null = null;
let readAppsDatabaseVerifierForTests: (() => Promise<LawyerApp[]>) | null = null;
let persistSessionForTests: ((tokenHash: string, address: string, expiresAt: number) => Promise<void>) | null = null;
let authChallengeStoreForTests: AuthChallengeStore | null = null;
let documentObjectStore: PrivateDocumentObjectStore | null = null;
let sessionRoleLookupTimeoutOverrideForTests: number | null = null;

if (NODE_ENV === 'test') {
  const testEndpoint = process.env.OBJECT_STORE_TEST_ENDPOINT;
  const testBucket = process.env.OBJECT_STORE_TEST_BUCKET;
  const testAccessKeyId = process.env.OBJECT_STORE_TEST_ACCESS_KEY;
  const testSecretAccessKey = process.env.OBJECT_STORE_TEST_SECRET_KEY;
  if (testEndpoint || testBucket || testAccessKeyId || testSecretAccessKey) {
    let endpoint: URL;
    try {
      endpoint = new URL(testEndpoint ?? '');
    } catch {
      throw new Error('local test Object Store endpoint is invalid');
    }
    if (
      endpoint.protocol !== 'https:'
      || endpoint.hostname !== '127.0.0.1'
      || endpoint.port !== '9443'
      || !testBucket
      || !/^property-proof-e2e-[0-9a-f-]{36}$/.test(testBucket)
      || !testAccessKeyId?.startsWith('pp_test_')
      || !testSecretAccessKey?.startsWith('pp_test_')
    ) {
      throw new Error('refusing untrusted Object Store test configuration');
    }
    documentObjectStore = createS3DocumentObjectStore({
      url: testEndpoint!,
      bucket: testBucket,
      accessKeyId: testAccessKeyId,
      secretAccessKey: testSecretAccessKey,
    });
  }
} else {
  documentObjectStore = createS3DocumentObjectStore(
    (require('./service.mjs') as { default: ComposerBackendService }).default.load().store,
  );
}
if (NODE_ENV !== 'test' && !pool) {
  throw new Error('DATABASE_URL is required for Composer document metadata');
}

export function configureDocumentStorageForTests(
  store: PrivateDocumentObjectStore,
  repository: DocumentMetadataRepository | null,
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

export function configureLawyerRoleVerifierForTests(
  verifier: (address: string) => Promise<boolean>,
): () => void {
  if (NODE_ENV !== 'test') throw new Error('test role verification is only available in tests');
  const previousVerifier = lawyerRoleVerifierForTests;
  lawyerRoleVerifierForTests = verifier;
  return () => {
    lawyerRoleVerifierForTests = previousVerifier;
  };
}

export function configureRoleLookupForTests(
  verifiers: {
    admin?: (address: string) => Promise<boolean | 'verified-admin' | 'verified-not-admin' | 'unknown'>;
    lawyer?: (address: string) => Promise<boolean>;
    applications?: () => Promise<LawyerApp[]>;
  },
): () => void {
  if (NODE_ENV !== 'test') throw new Error('test role verification is only available in tests');
  const previousAdmin = adminRoleVerifierForTests;
  const previousLawyer = lawyerRoleVerifierForTests;
  const previousApplications = readAppsDatabaseVerifierForTests;
  adminRoleVerifierForTests = verifiers.admin ?? null;
  lawyerRoleVerifierForTests = verifiers.lawyer ?? null;
  readAppsDatabaseVerifierForTests = verifiers.applications ?? null;
  return () => {
    adminRoleVerifierForTests = previousAdmin;
    lawyerRoleVerifierForTests = previousLawyer;
    readAppsDatabaseVerifierForTests = previousApplications;
  };
}

export function configureSessionRoleLookupTimeoutForTests(timeoutMs: number): () => void {
  if (NODE_ENV !== 'test') throw new Error('test role timeout configuration is only available in tests');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error('invalid test role lookup timeout');
  }
  const previousTimeout = sessionRoleLookupTimeoutOverrideForTests;
  sessionRoleLookupTimeoutOverrideForTests = timeoutMs;
  return () => {
    sessionRoleLookupTimeoutOverrideForTests = previousTimeout;
  };
}

export function configureSessionPersistenceForTests(
  persist: (tokenHash: string, address: string, expiresAt: number) => Promise<void>,
): () => void {
  if (NODE_ENV !== 'test') throw new Error('test session persistence is only available in tests');
  const previousPersistence = persistSessionForTests;
  persistSessionForTests = persist;
  return () => {
    persistSessionForTests = previousPersistence;
  };
}

export function configureAuthChallengeStoreForTests(
  store: AuthChallengeStore,
): () => void {
  if (NODE_ENV !== 'test') throw new Error('test challenge storage is only available in tests');
  const previousStore = authChallengeStoreForTests;
  authChallengeStoreForTests = store;
  return () => {
    authChallengeStoreForTests = previousStore;
  };
}

export async function closePostgresPoolForTests(): Promise<void> {
  if (NODE_ENV !== 'test') throw new Error('test database shutdown is only available in tests');
  await pool?.end();
}

interface Session {
  address: string;
  expiresAt: number;
}

interface ApplicationsMutationResult<T> {
  value: T;
  status: number;
}

const sessionStore = new Map<string, Session>();

function getAuthChallengeStore(): AuthChallengeStore {
  if (authChallengeStoreForTests) return authChallengeStoreForTests;
  if (postgresAuthChallengeStore) return postgresAuthChallengeStore;
  throw new Error('shared authentication challenge storage unavailable');
}

function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function createSession(token: string, address: string, expiresAt: number): Promise<void> {
  if (persistSessionForTests) {
    await persistSessionForTests(tokenHash(token), address, expiresAt);
  } else if (pool) {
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
      address: String(result.rows[0].wallet_address).trim().toLowerCase(),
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

class DuplicateDocumentUploadError extends Error {
  constructor() {
    super('identical document already exists in this scope');
    this.name = 'DuplicateDocumentUploadError';
  }
}

function documentScopeKey(document: DocumentRecord): string {
  return [
    document.uploaderWallet.toLowerCase(),
    document.propertyId ?? '',
    document.applicationId ?? '',
    document.contentHash.toLowerCase(),
  ].join('|');
}

async function reserveDocumentRecord(document: DocumentRecord): Promise<void> {
  if (documentMetadataRepositoryForTests) {
    const records = await documentMetadataRepositoryForTests.list?.() ?? [];
    if (records.some((record) =>
      ['uploading', 'active'].includes(record.lifecycleStatus ?? 'active')
      && documentScopeKey(record) === documentScopeKey(document)
    )) {
      throw new DuplicateDocumentUploadError();
    }
    await documentMetadataRepositoryForTests.insert(document);
    await documentMetadataRepositoryForTests.addLifecycleEvent({
      documentId: document.id,
      actorWallet: document.uploaderWallet,
      action: 'upload_reserved',
      previousStatus: null,
      newStatus: 'uploading',
      details: { category: document.category },
    });
    return;
  }
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [documentScopeKey(document)],
      );
      const duplicate = await client.query(
        `SELECT 1 FROM documents
          WHERE lower(uploader_wallet) = lower($1)
            AND property_id IS NOT DISTINCT FROM $2::varchar
            AND application_id IS NOT DISTINCT FROM $3::varchar
            AND lower(content_hash) = lower($4)
            AND lifecycle_status IN ('uploading', 'active')
          LIMIT 1`,
        [
          document.uploaderWallet,
          document.propertyId,
          document.applicationId,
          document.contentHash,
        ],
      );
      if (duplicate.rows[0]) throw new DuplicateDocumentUploadError();
      await client.query(
        `INSERT INTO documents
         (id, storage_filename, application_id, property_id, owner_wallet, uploader_wallet,
          content_hash, original_name, size_bytes, mime_type, uploaded_at, category,
          lifecycle_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'uploading')`,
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
          document.category ?? 'other',
        ],
      );
      await client.query(
        `INSERT INTO document_lifecycle_events
           (document_id, actor_wallet, action, new_status, details)
         VALUES ($1,$2,'upload_reserved','uploading',$3::jsonb)`,
        [document.id, document.uploaderWallet, JSON.stringify({ category: document.category ?? 'other' })],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return;
  }
  const docs = readDocuments();
  if (docs.some((record) =>
    ['uploading', 'active'].includes(record.lifecycleStatus ?? 'active')
    && documentScopeKey(record) === documentScopeKey(document)
  )) {
    throw new DuplicateDocumentUploadError();
  }
  docs.push(document);
  writeDocuments(docs);
}

async function updateDocumentLifecycle(
  documentId: string,
  status: DocumentLifecycleStatus,
  actorWallet: string | null,
  action: string,
  details: Record<string, unknown> = {},
  archiveReason: string | null = null,
): Promise<void> {
  const verifiedAt = status === 'active' ? new Date().toISOString() : null;
  const archivedAt = status === 'archived' ? new Date().toISOString() : null;
  if (documentMetadataRepositoryForTests) {
    const document = await documentMetadataRepositoryForTests.find(documentId);
    if (!document) throw new Error('document not found');
    await documentMetadataRepositoryForTests.updateLifecycle(documentId, {
      lifecycleStatus: status,
      ...(status === 'active' ? { integrityVerifiedAt: verifiedAt } : {}),
      ...(status === 'archived' ? { archivedAt, archiveReason } : {}),
    });
    await documentMetadataRepositoryForTests.addLifecycleEvent({
      documentId,
      actorWallet,
      action,
      previousStatus: document.lifecycleStatus ?? 'active',
      newStatus: status,
      details,
    });
    return;
  }
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const previous = await client.query(
        `SELECT lifecycle_status FROM documents WHERE id = $1 FOR UPDATE`,
        [documentId],
      );
      if (!previous.rows[0]) throw new Error('document not found');
      await client.query(
        `UPDATE documents
            SET lifecycle_status = $2::varchar,
                integrity_verified_at = CASE
                  WHEN $2::varchar IN ('active', 'archived') THEN $3
                  ELSE integrity_verified_at
                END,
                archived_at = CASE
                  WHEN $2::varchar = 'archived' THEN COALESCE(archived_at, $4)
                  WHEN $2::varchar = 'active' THEN NULL
                  ELSE archived_at
                END,
                archive_reason = CASE
                  WHEN $2::varchar = 'archived' THEN COALESCE($5, archive_reason)
                  WHEN $2::varchar = 'active' THEN NULL
                  ELSE archive_reason
                END
          WHERE id = $1`,
        [documentId, status, verifiedAt, archivedAt, archiveReason],
      );
      await client.query(
        `INSERT INTO document_lifecycle_events
           (document_id, actor_wallet, action, previous_status, new_status, details)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
        [
          documentId,
          actorWallet,
          action,
          previous.rows[0].lifecycle_status,
          status,
          JSON.stringify(details),
        ],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return;
  }
  const documents = readDocuments();
  const index = documents.findIndex((document) => document.id === documentId);
  if (index < 0) throw new Error('document not found');
  const previousStatus = documents[index].lifecycleStatus ?? 'active';
  documents[index] = {
    ...documents[index],
    lifecycleStatus: status,
    ...(status === 'active' ? { integrityVerifiedAt: verifiedAt, archivedAt: null, archiveReason: null } : {}),
    ...(status === 'archived' ? {
      archivedAt: documents[index].archivedAt ?? archivedAt,
      archiveReason: archiveReason ?? documents[index].archiveReason ?? null,
    } : {}),
  };
  writeDocuments(documents);
  fs.appendFileSync(
    DOCUMENT_EVENTS_FILE,
    `${JSON.stringify({
      documentId,
      actorWallet,
      action,
      previousStatus,
      newStatus: status,
      details,
      occurredAt: new Date().toISOString(),
    })}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
}

async function getDocumentRecord(documentId: string): Promise<DocumentRecord | null> {
  if (documentMetadataRepositoryForTests) {
    const document = await documentMetadataRepositoryForTests.find(documentId);
    return document ? normalizeDocumentRecord(document) : null;
  }
  if (pool) {
    const result = await pool.query(
      `SELECT id, storage_filename, application_id, property_id, owner_wallet,
              uploader_wallet, content_hash, original_name, size_bytes, mime_type, uploaded_at,
              category, lifecycle_status, integrity_verified_at, archived_at, archive_reason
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
      category: row.category,
      lifecycleStatus: row.lifecycle_status,
      integrityVerifiedAt: row.integrity_verified_at?.toISOString() ?? null,
      archivedAt: row.archived_at?.toISOString() ?? null,
      archiveReason: row.archive_reason,
    };
  }
  const document = readDocuments().find((record) => record.id === documentId);
  return document ? normalizeDocumentRecord(document) : null;
}

function normalizeDocumentRecord(document: DocumentRecord): DocumentRecord {
  return {
    ...document,
    category: DOCUMENT_CATEGORIES.includes(document.category as DocumentCategory)
      ? document.category
      : 'other',
    lifecycleStatus: document.lifecycleStatus ?? 'active',
    integrityVerifiedAt: document.integrityVerifiedAt ?? null,
    archivedAt: document.archivedAt ?? null,
    archiveReason: document.archiveReason ?? null,
  };
}

interface DocumentListFilters {
  search?: string;
  propertyId?: string;
  applicationId?: string;
  category?: DocumentCategory;
  status: DocumentLifecycleStatus | 'all';
  uploaderWallet?: string;
}

async function listDocumentRecords(
  address: string,
  administrator: boolean,
  allowAssignedLawyer: boolean,
  limit: number,
  offset: number,
  criteria: DocumentListFilters,
): Promise<{
  documents: DocumentRecord[];
  total: number;
}> {
  if (documentMetadataRepositoryForTests?.list) {
    const documents = await documentMetadataRepositoryForTests.list();
    documents.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
    const filtered = documents.filter((document) => {
      const status = document.lifecycleStatus ?? 'active';
      if (criteria.status !== 'all' && status !== criteria.status) return false;
      if (criteria.uploaderWallet && document.uploaderWallet.toLowerCase() !== criteria.uploaderWallet.toLowerCase()) return false;
      if (criteria.propertyId && document.propertyId !== criteria.propertyId) return false;
      if (criteria.applicationId && document.applicationId !== criteria.applicationId) return false;
      if (criteria.category && (document.category ?? 'other') !== criteria.category) return false;
      if (criteria.search) {
        const haystack = `${document.originalName} ${document.propertyId ?? ''} ${document.applicationId ?? ''}`.toLowerCase();
        if (!haystack.includes(criteria.search.toLowerCase())) return false;
      }
      return true;
    });
    return {
      documents: filtered,
      total: filtered.length,
    };
  }
  if (pool) {
    const values: unknown[] = administrator ? [] : [address];
    const where = administrator
      ? 'TRUE'
      : `(
          lower(d.uploader_wallet) = lower($1)
          OR EXISTS (
            SELECT 1 FROM lawyer_applications la
             WHERE la.id::text = d.application_id
               AND lower(la.wallet_address) = lower($1)
          )
          OR EXISTS (
            SELECT 1 FROM property_ownership po
             WHERE po.property_id = d.property_id
               AND lower(po.owner_wallet) = lower($1)
          )
          OR EXISTS (
            SELECT 1 FROM ownership_reconciled_state ors
             WHERE ors.property_id = d.property_id
               AND lower(ors.owner_wallet) = lower($1)
          )
          ${allowAssignedLawyer ? `OR EXISTS (
            SELECT 1 FROM document_access_assignments daa
             WHERE lower(daa.lawyer_wallet) = lower($1)
               AND daa.revoked_at IS NULL
               AND (
                 (daa.application_id IS NOT NULL AND daa.application_id = d.application_id)
                 OR (daa.property_id IS NOT NULL AND daa.property_id = d.property_id)
               )
          )` : ''}
        )`;
    let sqlFilters = '';
    if (criteria.status !== 'all') {
      values.push(criteria.status);
      sqlFilters += ` AND d.lifecycle_status = $${values.length}`;
    }
    if (criteria.search) {
      values.push(criteria.search);
      sqlFilters += ` AND (d.original_name ILIKE '%' || $${values.length} || '%' OR d.property_id::text ILIKE '%' || $${values.length} || '%' OR d.application_id::text ILIKE '%' || $${values.length} || '%')`;
    }
    if (criteria.propertyId) {
      values.push(criteria.propertyId);
      sqlFilters += ` AND d.property_id = $${values.length}`;
    }
    if (criteria.applicationId) {
      values.push(criteria.applicationId);
      sqlFilters += ` AND d.application_id = $${values.length}`;
    }
    if (criteria.category) {
      values.push(criteria.category);
      sqlFilters += ` AND d.category = $${values.length}`;
    }
    if (criteria.uploaderWallet) {
      values.push(criteria.uploaderWallet);
      sqlFilters += ` AND lower(d.uploader_wallet) = lower($${values.length})`;
    }
    const countResult = await pool.query(
      `SELECT count(*)::int AS count
         FROM documents d
        WHERE ${where}${sqlFilters}`,
      values,
    );
    values.push(limit, offset);
    const rowsResult = await pool.query(
      `SELECT id, storage_filename, application_id, property_id, owner_wallet,
              uploader_wallet, content_hash, original_name, size_bytes, mime_type, uploaded_at,
              category, lifecycle_status, integrity_verified_at, archived_at, archive_reason
         FROM documents d
        WHERE ${where}${sqlFilters}
        ORDER BY d.uploaded_at DESC
        LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );
    return {
      total: Number(countResult.rows[0]?.count ?? 0),
      documents: rowsResult.rows.map((row) => ({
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
        category: row.category,
        lifecycleStatus: row.lifecycle_status,
        integrityVerifiedAt: row.integrity_verified_at?.toISOString() ?? null,
        archivedAt: row.archived_at?.toISOString() ?? null,
        archiveReason: row.archive_reason,
      })),
    };
  }

  const documents = readDocuments();
  documents.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  const filtered = documents.filter((document) => {
    const status = document.lifecycleStatus ?? 'active';
    if (criteria.status !== 'all' && status !== criteria.status) return false;
    if (criteria.uploaderWallet && document.uploaderWallet.toLowerCase() !== criteria.uploaderWallet.toLowerCase()) return false;
    if (criteria.propertyId && document.propertyId !== criteria.propertyId) return false;
    if (criteria.applicationId && document.applicationId !== criteria.applicationId) return false;
    if (criteria.category && (document.category ?? 'other') !== criteria.category) return false;
    if (criteria.search) {
      const haystack = `${document.originalName} ${document.propertyId ?? ''} ${document.applicationId ?? ''}`.toLowerCase();
      if (!haystack.includes(criteria.search.toLowerCase())) return false;
    }
    return true;
  });
  return {
    total: filtered.length,
    documents: filtered,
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
  try {
    const raw = fs.readFileSync(ACCESS_ASSIGNMENTS_FILE, 'utf-8');
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value as LawyerDocumentAssignment[] : [];
  } catch {
    throw new Error('document assignment registry unavailable');
  }
}

async function isActiveAuthorizedLawyer(lawyerWallet: string): Promise<boolean> {
  if (!pool) return false;
  const application = await pool.query(
    `SELECT 1 FROM lawyer_applications
      WHERE lower(wallet_address) = lower($1) AND status = 'approved'
      LIMIT 1`,
    [lawyerWallet],
  );
  if (!application.rows[0]) return false;
  const contract = await getTrustedContractRead();
  if (!contract) throw new Error('lawyer role verification unavailable');
  try {
    return Boolean(await contract['isLawyer'](lawyerWallet));
  } catch {
    throw new Error('lawyer role verification unavailable');
  }
}

async function canListAssignedDocuments(lawyerWallet: string): Promise<boolean> {
  if (!pool) return false;
  const assignment = await pool.query(
    `SELECT 1 FROM document_access_assignments
      WHERE lower(lawyer_wallet) = lower($1) AND revoked_at IS NULL
      LIMIT 1`,
    [lawyerWallet],
  );
  return assignment.rows[0] ? await isActiveAuthorizedLawyer(lawyerWallet) : false;
}

async function isDocumentLawyerAssigned(
  lawyerWallet: string,
  document: DocumentRecord,
): Promise<boolean> {
  let assigned = false;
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
    assigned = (result.rowCount ?? 0) > 0;
  } else {
    assigned = readDocumentAssignments().some((assignment) =>
      !assignment.revokedAt &&
      assignment.lawyerWallet.toLowerCase() === lawyerWallet.toLowerCase() &&
      (
        (!!assignment.applicationId && assignment.applicationId === document.applicationId) ||
        (!!assignment.propertyId && assignment.propertyId === document.propertyId)
      ),
    );
  }
  if (!assigned) return false;
  return await isActiveAuthorizedLawyer(lawyerWallet);
}

function appRowToLawyerApp(row: any): LawyerApp {
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    walletAddress: String(row.wallet_address).trim(),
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
  if (NODE_ENV === 'test' && readAppsDatabaseVerifierForTests) {
    return readAppsDatabaseVerifierForTests();
  }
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
  actorAddress?: string,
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
      const previousStatuses = new Map(apps.map((app) => [app.id, app.status]));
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
      if (actorAddress) {
        for (const app of apps) {
          const previousStatus = previousStatuses.get(app.id);
          if (previousStatus && previousStatus !== app.status) {
            await client.query(
              `INSERT INTO lawyer_application_decisions
                 (application_id, actor_wallet, previous_status, new_status, reason)
               VALUES ($1,$2,$3,$4,$5)`,
              [
                app.id,
                actorAddress,
                previousStatus,
                app.status,
                app.rejectReason ?? null,
              ],
            );
          }
        }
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
  limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1 },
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

const SESSION_COOKIE_NAME = IS_PRODUCTION
  ? '__Host-propertyproof_session'
  : 'propertyproof_session';

function getSessionCookie(req: Request): string | null {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== SESSION_COOKIE_NAME) continue;
    const value = part.slice(separator + 1).trim();
    return value || null;
  }
  return null;
}

function getSessionToken(req: Request): string | null {
  return getBearerToken(req) ?? getSessionCookie(req);
}

export function sessionCookieSameSite(production = IS_PRODUCTION): 'Lax' | 'None' {
  return production ? 'None' : 'Lax';
}

function sessionCookie(token: string, expiresAt: number): string {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  return [
    `${SESSION_COOKIE_NAME}=${token}`,
    'Path=/',
    `Max-Age=${maxAge}`,
    'HttpOnly',
    `SameSite=${sessionCookieSameSite()}`,
    ...(IS_PRODUCTION ? ['Secure'] : []),
  ].join('; ');
}

function clearedSessionCookie(): string {
  return [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    `SameSite=${sessionCookieSameSite()}`,
    ...(IS_PRODUCTION ? ['Secure'] : []),
  ].join('; ');
}

async function requireSession(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = getSessionToken(req);
  let session: Session | undefined;
  try {
    session = token ? await getSession(token) : undefined;
  } catch (error) {
    console.error('authentication session lookup failed', formatSessionStorageError(error));
    res.status(503).json({ error: 'session storage unavailable' });
    return;
  }
  if (!token || !session || session.expiresAt < Date.now()) {
    if (token) await revokeSession(token).catch(() => undefined);
    if (getSessionCookie(req)) res.setHeader('Set-Cookie', clearedSessionCookie());
    res.status(401).json({ error: 'authentication required' });
    return;
  }
  session.address = String(session.address).trim().toLowerCase();
  (req as Request & { session: Session }).session = session;
  next();
}

export type AdminAddressStatus =
  | 'verified-admin'
  | 'verified-not-admin'
  | 'unknown';

async function getAdminAddressStatus(address: string): Promise<AdminAddressStatus> {
  if (NODE_ENV === 'test' && adminRoleVerifierForTests) {
    const result = await adminRoleVerifierForTests(address);
    if (result === 'verified-admin' || result === 'verified-not-admin' || result === 'unknown') {
      return result;
    }
    return result ? 'verified-admin' : 'verified-not-admin';
  }

  const runtimeAdminAddress = process.env.ADMIN_ADDRESS?.trim();
  if (runtimeAdminAddress) {
    if (!isAddress(runtimeAdminAddress) || !isAddress(address)) {
      throw new Error('administrator address verification unavailable');
    }
    return getAddress(address).toLowerCase() === getAddress(runtimeAdminAddress).toLowerCase()
      ? 'verified-admin'
      : 'verified-not-admin';
  }

  if (!CONTRACT_ADDRESS || !TRUSTED_CONTRACT_ADDRESS || !TRUSTED_RUNTIME_BYTECODE_HASH) {
    throw new Error('trusted contract configuration unavailable');
  }

  await assertExpectedRpcChain(authRoleRpcProvider);
  if (!await isTrustedContractAddress(authRoleRpcProvider)) {
    throw new Error('trusted contract verification unavailable');
  }

  const contract = new Contract(
    CONTRACT_ADDRESS,
    ['function superAdmin() view returns (address)'],
    authRoleRpcProvider,
  );
  const superAdmin = await contract['superAdmin']();
  if (!isAddress(String(superAdmin))) throw new Error('administrator registry returned invalid address');
  return getAddress(String(superAdmin)).toLowerCase() === getAddress(address).toLowerCase()
    ? 'verified-admin'
    : 'verified-not-admin';
}

async function isAdminAddress(address: string): Promise<boolean> {
  const status = await getAdminAddressStatus(address);
  if (status === 'unknown') throw new Error('administrator role verification unavailable');
  return status === 'verified-admin';
}

async function isLawyerAddress(address: string): Promise<boolean> {
  if (NODE_ENV === 'test' && lawyerRoleVerifierForTests) {
    return lawyerRoleVerifierForTests(address);
  }
  if (!CONTRACT_ADDRESS || !TRUSTED_CONTRACT_ADDRESS || !TRUSTED_RUNTIME_BYTECODE_HASH) {
    throw new Error('trusted contract configuration unavailable');
  }
  await assertExpectedRpcChain(authRoleRpcProvider);
  if (!await isTrustedContractAddress(authRoleRpcProvider)) {
    throw new Error('trusted contract verification unavailable');
  }
  const contract = new Contract(
    CONTRACT_ADDRESS,
    ['function isLawyer(address) view returns (bool)'],
    authRoleRpcProvider,
  );
  return Boolean(await contract['isLawyer'](address));
}

function hasTrustedDeploymentConfiguration(): boolean {
  return validateTrustedDeploymentConfiguration({
    chainId: CHAIN_ID,
    contractAddress: CONTRACT_ADDRESS,
    trustedContractAddress: TRUSTED_CONTRACT_ADDRESS,
    trustedRuntimeBytecodeHash: TRUSTED_RUNTIME_BYTECODE_HASH,
    metadata: contractMetadata,
  });
}

async function assertExpectedRpcChain(provider: JsonRpcProvider = rpcProvider): Promise<bigint> {
  if (CHAIN_ID === null || !hasTrustedDeploymentConfiguration()) {
    throw new Error('trusted chain and contract configuration unavailable');
  }
  return verifyRpcChainId(CHAIN_ID, () => provider.send('eth_chainId', []));
}

async function isTrustedContractAddress(
  provider: JsonRpcProvider = rpcProvider,
): Promise<boolean> {
  if (!CONTRACT_ADDRESS || !TRUSTED_CONTRACT_ADDRESS || !TRUSTED_RUNTIME_BYTECODE_HASH) return false;
  if (!hasTrustedDeploymentConfiguration()) return false;
  const trustedAddress = TRUSTED_CONTRACT_ADDRESS;
  const trustedRuntimeHash = TRUSTED_RUNTIME_BYTECODE_HASH;
  const code = await provider.getCode(trustedAddress);
  if (!code || code === '0x') return false;
  return keccak256(code).toLowerCase() === trustedRuntimeHash.toLowerCase();
}

async function getTrustedContractRead(): Promise<Contract | null> {
  if (!hasTrustedDeploymentConfiguration()) return null;
  const contractAddress = CONTRACT_ADDRESS;
  if (!contractAddress) return null;
  await assertExpectedRpcChain();
  if (!await isTrustedContractAddress()) return null;
  return new Contract(
    contractAddress,
    [
      'function currentOwner(string) view returns (address)',
      'function isLawyer(address) view returns (bool)',
      'function verify(string,bytes32) view returns (bool exists,bool isCurrent,uint256 revisionIndex)',
      'function getHistory(string) view returns ((bytes32 docHash,address recordedOwner,uint64 timestamp,string note,address submitter,string fileURL)[])',
      'event PropertyRegistered(string indexed propertyId,bytes32 docHash,address recordedOwner,address submitter)',
      'event PropertyAmended(string indexed propertyId,bytes32 docHash,uint256 revisionIndex,address submitter)',
      'event OwnershipTransferred(string indexed propertyId,address indexed from,address indexed to)',
    ],
    rpcProvider,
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
    const events = await queryEventsInBlockBatches(startBlock, endBlock, (from, to) =>
      contract.queryFilter(eventFilter, from, to));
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

export function configureReverseProxyTrust(
  application: Express,
  nodeEnvironment = NODE_ENV,
  tlsTermination = process.env.TLS_TERMINATION,
): void {
  if (nodeEnvironment === 'production' && tlsTermination === 'reverse-proxy') {
    application.set('trust proxy', 1);
  }
}

configureReverseProxyTrust(app);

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
app.use('/api', (req, res, next) => {
  const cookieToken = getSessionCookie(req);
  const methodCanMutate = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (
    cookieToken
    && !getBearerToken(req)
    && methodCanMutate
    && (!req.headers.origin || !allowedOrigins.includes(req.headers.origin))
  ) {
    res.status(403).json({ error: 'trusted origin required for cookie-authenticated requests' });
    return;
  }
  next();
});
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) callback(null, true);
    else callback(new Error('origin not allowed'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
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

const READINESS_DEPENDENCY_TIMEOUT_MS = 2_000;

function withReadinessTimeout<T>(check: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(
      () => reject(new Error('readiness dependency check timed out')),
      READINESS_DEPENDENCY_TIMEOUT_MS,
    );
  });
  return Promise.race([check, timeoutPromise]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'property-proof-backend' });
});

app.get('/api/ready', async (_req, res) => {
  if (!pool || !documentObjectStore) {
    res.status(503).json({ ready: false, service: 'property-proof-backend' });
    return;
  }

  try {
    await withReadinessTimeout(pool.query('SELECT 1'));
  } catch (error) {
    console.warn('backend database readiness check failed', formatSessionStorageError(error));
    res.status(503).json({ ready: false, service: 'property-proof-backend' });
    return;
  }

  try {
    await withReadinessTimeout(
      documentObjectStore.checkAvailability(READINESS_DEPENDENCY_TIMEOUT_MS),
    );
  } catch (error) {
    console.warn('backend object store readiness check failed', {
      operation: 'ListObjectsV2Command',
      ...formatObjectStoreError(error),
    });
    res.status(503).json({ ready: false, service: 'property-proof-backend' });
    return;
  }

  res.json({ ready: true, service: 'property-proof-backend' });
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

  const nonce = crypto.randomBytes(32).toString('hex');
  try {
    await getAuthChallengeStore().create(address, nonce, 5 * 60 * 1000);
  } catch (error) {
    console.error('authentication challenge persistence failed', formatSessionStorageError(error));
    res.status(503).json({ error: 'authentication challenge storage unavailable' });
    return;
  }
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

  let challenge: AuthChallenge | null;
  try {
    challenge = await getAuthChallengeStore().get(address);
  } catch (error) {
    console.error('authentication challenge lookup failed', formatSessionStorageError(error));
    res.status(503).json({ error: 'authentication challenge storage unavailable' });
    return;
  }
  if (!challenge) {
    return res.status(401).json({ error: 'challenge expired or missing' });
  }

  let signer: string;
  try {
    signer = verifyMessage(`PropertyProof login nonce: ${challenge.nonce}`, parsed.data.signature).toLowerCase();
  } catch {
    return res.status(401).json({ error: 'invalid signature' });
  }
  if (signer !== address) return res.status(401).json({ error: 'signature does not match address' });

  try {
    if (!await getAuthChallengeStore().consume(address, challenge.nonce)) {
      return res.status(401).json({ error: 'challenge expired or missing' });
    }
  } catch (error) {
    console.error('authentication challenge consumption failed', formatSessionStorageError(error));
    res.status(503).json({ error: 'authentication challenge storage unavailable' });
    return;
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + 60 * 60 * 1000;
  try {
    await createSession(token, address, expiresAt);
  } catch (error) {
    console.error('session persistence failed', formatSessionStorageError(error));
    res.status(503).json({ error: 'session storage unavailable' });
    return;
  }
  res.setHeader('Set-Cookie', sessionCookie(token, expiresAt));
  res.json({
    ...(!req.headers.origin ? { token } : {}),
    address,
    expiresIn: 3600,
  });
});

app.post('/api/auth/logout', authLimiter, async (req: Request, res: Response) => {
  const token = getSessionToken(req);
  if (token) {
    try {
      await revokeSession(token);
    } catch {
      res.status(503).json({ error: 'session storage unavailable' });
      return;
    }
  }
  res.setHeader('Set-Cookie', clearedSessionCookie());
  res.json({ loggedOut: true });
});

type SessionRole = 'admin' | 'lawyer' | 'pending-lawyer' | 'citizen';
type SessionRoleLookupStage = 'admin' | 'lawyer' | 'applications';

class SessionRoleLookupTimeoutError extends Error {
  constructor(readonly stage: SessionRoleLookupStage) {
    super('authentication session role lookup timed out');
    this.name = 'TimeoutError';
  }
}

function withSessionRoleLookupTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  getStage: () => SessionRoleLookupStage,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(
      () => reject(new SessionRoleLookupTimeoutError(getStage())),
      timeoutMs,
    );
  });
  return Promise.race([operation, timeoutPromise]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

async function lookupSessionRole(
  address: string,
  setStage: (stage: SessionRoleLookupStage) => void,
): Promise<SessionRole> {
  setStage('admin');
  try {
    const adminStatus = await getAdminAddressStatus(address);
    if (adminStatus === 'unknown') {
      throw new Error('administrator role verification unavailable');
    }
    if (adminStatus === 'verified-admin') return 'admin';
  } catch (error) {
    console.error('admin role lookup failed', formatRoleLookupError(error));
    throw error;
  }

  setStage('lawyer');
  try {
    if (await isLawyerAddress(address)) return 'lawyer';
  } catch (error) {
    console.error('lawyer role lookup failed', formatRoleLookupError(error));
  }

  setStage('applications');
  try {
    const apps = await readAppsDatabase();
    return apps.some(
      (application) =>
        application.walletAddress.trim().toLowerCase() === address.toLowerCase()
        && application.status === 'pending',
    ) ? 'pending-lawyer' : 'citizen';
  } catch (error) {
    console.error('lawyer application role lookup failed', formatRoleLookupError(error));
    throw error;
  }
}

app.get('/api/auth/session', requireSession, async (req: Request, res: Response) => {
  const session = (req as Request & { session: Session }).session;
  session.address = String(session.address).trim().toLowerCase();
  let stage: SessionRoleLookupStage = 'admin';
  const timeoutMs = NODE_ENV === 'test' && sessionRoleLookupTimeoutOverrideForTests !== null
    ? sessionRoleLookupTimeoutOverrideForTests
    : AUTH_SESSION_ROLE_LOOKUP_TIMEOUT_MS;
  try {
    const role = await withSessionRoleLookupTimeout(
      lookupSessionRole(session.address, (currentStage) => { stage = currentStage; }),
      timeoutMs,
      () => stage,
    );
    res.json({
      address: session.address,
      expiresAt: session.expiresAt,
      role,
    });
  } catch (error) {
    if (error instanceof SessionRoleLookupTimeoutError) {
      console.error('authentication session role lookup timed out', {
        stage: error.stage,
        timeoutMs,
      });
    }
    res.status(503).json({ error: 'role lookup unavailable' });
  }
});

app.get('/api/properties/:propertyId', async (req: Request, res: Response) => {
  const propertyId = req.params.propertyId?.trim();
  if (!propertyId) return res.status(400).json({ error: 'propertyId required' });
  try {
    const contract = await getTrustedContractRead();
    if (!contract) return res.status(503).json({ error: 'property registry unavailable' });
    const [history, owner] = await Promise.all([
      contract['getHistory'](propertyId),
      contract['currentOwner'](propertyId),
    ]);
    if (!history || history.length === 0) {
      return res.status(404).json({ error: 'property not found' });
    }
    res.json({
      propertyId,
      currentOwner: owner,
      history: history.map((revision: unknown) => {
        const value = revision as {
          docHash?: unknown;
          recordedOwner?: unknown;
          timestamp?: { toNumber?: () => number } | bigint | number;
          note?: unknown;
          submitter?: unknown;
          fileURL?: unknown;
        };
        const timestampValue = value.timestamp;
        let timestamp: number;
        if (typeof timestampValue === 'bigint') {
          timestamp = Number(timestampValue);
        } else if (typeof timestampValue === 'number') {
          timestamp = timestampValue;
        } else if (timestampValue && typeof timestampValue.toNumber === 'function') {
          timestamp = timestampValue.toNumber();
        } else {
          timestamp = 0;
        }
        return {
          docHash: String(value.docHash ?? ''),
          recordedOwner: String(value.recordedOwner ?? ''),
          timestamp,
          note: String(value.note ?? ''),
          submitter: String(value.submitter ?? ''),
          fileURL: String(value.fileURL ?? ''),
        };
      }),
    });
  } catch {
    return res.status(503).json({ error: 'property registry unavailable' });
  }
});

app.get('/api/properties', async (req: Request, res: Response) => {
  if (!pool) return res.status(503).json({ error: 'property registry unavailable' });
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = Math.max(0, Number(req.query.offset ?? 0));
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)) {
    return res.status(400).json({ error: 'invalid pagination' });
  }
  try {
    const values: unknown[] = [];
    let filter = '';
    if (search) {
      values.push(search);
      filter = `WHERE property_id ILIKE '%' || $1 || '%'`;
    }
    values.push(limit, offset);
    const countValues = search ? [search] : [];
    const countResult = await pool.query(
      `SELECT count(*)::int AS count
         FROM property_projection
         ${search ? 'WHERE property_id ILIKE \'%\' || $1 || \'%\'' : ''}`,
      countValues,
    );
    const result = await pool.query(
      `SELECT property_id, current_owner, status, registered_at,
              last_transaction_hash, last_block_number, updated_at
         FROM property_projection
         ${filter}
         ORDER BY updated_at DESC
         LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );
    res.json({
      properties: result.rows,
      total: Number(countResult.rows[0]?.count ?? 0),
      limit,
      offset,
    });
  } catch {
    return res.status(503).json({ error: 'property registry unavailable' });
  }
});

app.post(
  '/api/properties/transactions/:transactionHash/reconcile',
  requireSession,
  requireAdmin,
  async (req: Request, res: Response) => {
    if (!pool) return res.status(503).json({ error: 'property reconciliation unavailable' });
    const transactionHash = req.params.transactionHash?.trim();
    const propertyId = typeof req.body?.propertyId === 'string'
      ? req.body.propertyId.trim().slice(0, 255)
      : '';
    const operation = typeof req.body?.operation === 'string'
      ? req.body.operation.trim()
      : '';
    if (!transactionHash || !/^0x[0-9a-fA-F]{64}$/.test(transactionHash)) {
      return res.status(400).json({ error: 'valid transactionHash required' });
    }
    if (!propertyId || !['register', 'amend', 'transfer'].includes(operation)) {
      return res.status(400).json({ error: 'valid propertyId and operation required' });
    }

    try {
      const contract = await getTrustedContractRead();
      if (!contract) return res.status(503).json({ error: 'property registry unavailable' });
      const provider = contract.runner?.provider as JsonRpcProvider | undefined;
      if (!provider) return res.status(503).json({ error: 'property registry unavailable' });
      const receipt = await provider.getTransactionReceipt(transactionHash);
      if (!receipt) return res.status(202).json({ status: 'pending', transactionHash });
      const latestBlock = await provider.getBlockNumber();
      if (receipt.blockNumber > latestBlock - PROPERTY_CONFIRMATION_DEPTH) {
        return res.status(202).json({ status: 'pending', transactionHash });
      }
      const canonicalReceiptBlock = await provider.getBlock(receipt.blockNumber);
      if (
        !canonicalReceiptBlock?.hash
        || !receipt.blockHash
        || canonicalReceiptBlock.hash.toLowerCase() !== receipt.blockHash.toLowerCase()
      ) {
        return res.status(202).json({ status: 'unavailable', transactionHash });
      }
      const receiptState = classifyPropertyReceipt(receipt);
      if (receiptState === 'reverted') {
        await pool.query(
          `UPDATE property_transactions
              SET status = 'reverted',
                  block_number = $2,
                  error_message = 'transaction reverted',
                  reconciled_at = now()
            WHERE transaction_hash = $1`,
          [transactionHash, receipt.blockNumber],
        );
        return res.status(422).json({ status: 'reverted', transactionHash });
      }
      if (receiptState === 'unavailable') {
        return res.status(202).json({ status: 'unavailable', transactionHash });
      }

      const session = (req as Request & { session: Session }).session;
      if (!receipt.from || receipt.from.toLowerCase() !== session.address.toLowerCase()) {
        return res.status(403).json({ error: 'transaction sender does not match session' });
      }

      let matched: { name: string; args: Record<string, unknown>; logIndex: number } | null = null;
      for (const log of receipt.logs) {
        if (
          !TRUSTED_CONTRACT_ADDRESS
          || log.address.toLowerCase() !== TRUSTED_CONTRACT_ADDRESS.toLowerCase()
        ) continue;
        try {
          const parsed = contract.interface.parseLog({
            topics: log.topics,
            data: log.data,
          });
          if (!parsed) continue;
          const args: Record<string, unknown> = {};
          parsed.fragment.inputs.forEach((input, index) => {
            args[input.name] = parsed.args[index];
          });
          if (String(args.propertyId ?? '') !== propertyId) continue;
          const supportedName =
            (operation === 'register' && parsed.name === 'PropertyRegistered')
            || (operation === 'amend' && parsed.name === 'PropertyAmended')
            || (operation === 'transfer' && parsed.name === 'OwnershipTransferred');
          if (supportedName) {
            matched = { name: parsed.name, args, logIndex: log.index };
            break;
          }
        } catch {
          continue;
        }
      }
      if (!matched) return res.status(422).json({ status: 'failed', transactionHash });

      const occurredAt = new Date(Number(canonicalReceiptBlock.timestamp) * 1000).toISOString();
      const history = await contract['getHistory'](propertyId);
      const latestRevision = Array.isArray(history) || history?.length
        ? history[history.length - 1]
        : null;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO property_transactions
             (transaction_hash, property_id, operation, status, from_wallet,
              submitted_wallet, block_number)
           VALUES ($1,$2,$3,'confirmed',$4,$4,$5)
           ON CONFLICT (transaction_hash) DO UPDATE SET
             property_id = EXCLUDED.property_id,
             operation = EXCLUDED.operation,
             status = 'confirmed',
             from_wallet = EXCLUDED.from_wallet,
             submitted_wallet = EXCLUDED.submitted_wallet,
             block_number = EXCLUDED.block_number,
             reconciled_at = now()`,
          [transactionHash, propertyId, operation, session.address, receipt.blockNumber],
        );

        if (operation === 'register') {
          await client.query(
            `INSERT INTO property_projection
               (property_id, current_owner, status, registered_at,
                last_transaction_hash, last_block_number)
             VALUES ($1,$2,'registered',$3,$4,$5)
             ON CONFLICT (property_id) DO UPDATE SET
               current_owner = EXCLUDED.current_owner,
               status = 'registered',
               registered_at = COALESCE(property_projection.registered_at, EXCLUDED.registered_at),
               last_transaction_hash = EXCLUDED.last_transaction_hash,
               last_block_number = EXCLUDED.last_block_number,
               updated_at = now()`,
            [
              propertyId,
              String(matched.args.recordedOwner),
              occurredAt,
              transactionHash,
              receipt.blockNumber,
            ],
          );
        } else if (operation === 'amend') {
          await client.query(
            `UPDATE property_projection
                SET last_transaction_hash = $1,
                    last_block_number = $2,
                    updated_at = now()
              WHERE property_id = $3`,
            [transactionHash, receipt.blockNumber, propertyId],
          );
        } else {
          await client.query(
            `INSERT INTO property_projection
               (property_id, current_owner, status, last_transaction_hash, last_block_number)
             VALUES ($1,$2,'registered',$3,$4)
             ON CONFLICT (property_id) DO UPDATE SET
               current_owner = EXCLUDED.current_owner,
               last_transaction_hash = EXCLUDED.last_transaction_hash,
               last_block_number = EXCLUDED.last_block_number,
               updated_at = now()`,
            [propertyId, String(matched.args.to), transactionHash, receipt.blockNumber],
          );
          await client.query(
            `INSERT INTO property_ownership_history
               (property_id, previous_owner, new_owner, transaction_hash, block_number, log_index, occurred_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (transaction_hash, log_index) DO NOTHING`,
            [
              propertyId,
              String(matched.args.from),
              String(matched.args.to),
              transactionHash,
              receipt.blockNumber,
              matched.logIndex,
              occurredAt,
            ],
          );
        }
        if ((operation === 'register' || operation === 'amend') && latestRevision) {
          const revisionIndex = operation === 'register'
            ? 0
            : Number(matched.args.revisionIndex);
          await client.query(
            `INSERT INTO property_revisions
               (property_id, revision_index, doc_hash, recorded_owner, submitter,
                note, file_url, transaction_hash, block_number, log_index, occurred_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (property_id, revision_index) DO UPDATE SET
               doc_hash = EXCLUDED.doc_hash,
               recorded_owner = EXCLUDED.recorded_owner,
               submitter = EXCLUDED.submitter,
               note = EXCLUDED.note,
               file_url = EXCLUDED.file_url,
               transaction_hash = EXCLUDED.transaction_hash,
               block_number = EXCLUDED.block_number,
               log_index = EXCLUDED.log_index,
               occurred_at = EXCLUDED.occurred_at`,
            [
              propertyId,
              revisionIndex,
              String(latestRevision.docHash ?? matched.args.docHash ?? ''),
              String(latestRevision.recordedOwner ?? ''),
              String(latestRevision.submitter ?? ''),
              String(latestRevision.note ?? ''),
              String(latestRevision.fileURL ?? ''),
              transactionHash,
              receipt.blockNumber,
              matched.logIndex,
              occurredAt,
            ],
          );
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }

      res.json({ status: 'confirmed', transactionHash, propertyId, operation });
    } catch {
      return res.status(503).json({ error: 'property reconciliation unavailable' });
    }
  },
);

app.post(
  '/api/properties/transactions/:transactionHash/pending',
  requireSession,
  requireAdmin,
  async (req: Request, res: Response) => {
    if (!pool) return res.status(503).json({ error: 'property transaction tracking unavailable' });
    const transactionHash = req.params.transactionHash?.trim();
    const propertyId = typeof req.body?.propertyId === 'string'
      ? req.body.propertyId.trim().slice(0, 255)
      : '';
    const operation = typeof req.body?.operation === 'string'
      ? req.body.operation.trim()
      : '';
    if (!transactionHash || !/^0x[0-9a-fA-F]{64}$/.test(transactionHash)) {
      return res.status(400).json({ error: 'valid transactionHash required' });
    }
    if (!propertyId || !['register', 'amend', 'transfer'].includes(operation)) {
      return res.status(400).json({ error: 'valid propertyId and operation required' });
    }
    const session = (req as Request & { session: Session }).session;
    try {
      await pool.query(
        `INSERT INTO property_transactions
           (transaction_hash, property_id, operation, status, from_wallet,
            submitted_wallet, block_number, error_message)
         VALUES ($1,$2,$3,'pending',$4,$4,NULL,NULL)
         ON CONFLICT (transaction_hash) DO UPDATE SET
           property_id = EXCLUDED.property_id,
           operation = EXCLUDED.operation,
           status = CASE
             WHEN property_transactions.status IN ('confirmed', 'failed') THEN property_transactions.status
             ELSE 'pending'
           END,
           from_wallet = EXCLUDED.from_wallet,
           submitted_wallet = EXCLUDED.submitted_wallet,
           reconciled_at = now()`,
        [transactionHash, propertyId, operation, session.address],
      );
      const result = await pool.query(
        `SELECT transaction_hash, property_id, operation, status,
                from_wallet, block_number, submitted_at, reconciled_at
           FROM property_transactions
          WHERE transaction_hash = $1`,
        [transactionHash],
      );
      res.status(201).json(result.rows[0]);
    } catch {
      res.status(503).json({ error: 'property transaction tracking unavailable' });
    }
  },
);

app.post(
  '/api/properties/transactions/:transactionHash/failed',
  requireSession,
  requireAdmin,
  async (req: Request, res: Response) => {
    if (!pool) return res.status(503).json({ error: 'property transaction tracking unavailable' });
    const transactionHash = req.params.transactionHash?.trim();
    if (!transactionHash || !/^0x[0-9a-fA-F]{64}$/.test(transactionHash)) {
      return res.status(400).json({ error: 'valid transactionHash required' });
    }
    const session = (req as Request & { session: Session }).session;
    try {
      const result = await pool.query(
        `UPDATE property_transactions
            SET status = 'failed',
                error_message = 'transaction reverted or submission failed',
                reconciled_at = now()
          WHERE transaction_hash = $1
            AND lower(from_wallet) = lower($2)
            AND status NOT IN ('confirmed')
          RETURNING transaction_hash, property_id, operation, status,
                    from_wallet, block_number, submitted_at, reconciled_at`,
        [transactionHash, session.address],
      );
      if (!result.rows[0]) {
        return res.status(404).json({ error: 'pending transaction not found' });
      }
      res.json(result.rows[0]);
    } catch {
      res.status(503).json({ error: 'property transaction tracking unavailable' });
    }
  },
);

app.get(
  '/api/properties/transactions/:transactionHash',
  requireSession,
  async (req: Request, res: Response) => {
    if (!pool) return res.status(503).json({ error: 'property transaction tracking unavailable' });
    const transactionHash = req.params.transactionHash?.trim();
    if (!transactionHash || !/^0x[0-9a-fA-F]{64}$/.test(transactionHash)) {
      return res.status(400).json({ error: 'valid transactionHash required' });
    }
    const session = (req as Request & { session: Session }).session;
    try {
      const administrator = await isAdminAddress(session.address);
      const transactionRow = await pool.query(
        `SELECT transaction_hash, property_id, operation, status,
                from_wallet, block_number, submitted_at, reconciled_at
           FROM property_transactions
          WHERE transaction_hash = $1`,
        [transactionHash],
      );
      if (!transactionRow.rows[0]) return res.status(404).json({ error: 'transaction not found' });
      let authorized = administrator
        || transactionRow.rows[0].from_wallet.toLowerCase() === session.address.toLowerCase();
      if (!authorized) {
        const owner = await getVerifiedCurrentOwner(transactionRow.rows[0].property_id);
        authorized = owner?.toLowerCase() === session.address.toLowerCase();
      }
      if (!authorized) return res.status(403).json({ error: 'not authorized' });
      res.json(transactionRow.rows[0]);
    } catch {
      res.status(503).json({ error: 'property transaction tracking unavailable' });
    }
  },
);

app.get(
  '/api/properties/:propertyId/transactions',
  requireSession,
  async (req: Request, res: Response) => {
    if (!pool) return res.status(503).json({ error: 'property transaction history unavailable' });
    const propertyId = req.params.propertyId?.trim();
    if (!propertyId) return res.status(400).json({ error: 'propertyId required' });
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
    const offset = Math.max(0, Number(req.query.offset ?? 0));
    if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)) {
      return res.status(400).json({ error: 'invalid pagination' });
    }
    const session = (req as Request & { session: Session }).session;
    try {
      const administrator = await isAdminAddress(session.address);
      const owner = await getVerifiedCurrentOwner(propertyId);
      if (
        !administrator
        && owner?.toLowerCase() !== session.address.toLowerCase()
      ) {
        const result = await pool.query(
          `SELECT 1
             FROM property_transactions
            WHERE property_id = $1
              AND lower(from_wallet) = lower($2)
            LIMIT 1`,
          [propertyId, session.address],
        );
        if (!result.rows[0]) return res.status(403).json({ error: 'not authorized' });
      }
      const countResult = await pool.query(
        `SELECT count(*)::int AS count
           FROM property_transactions
          WHERE property_id = $1`,
        [propertyId],
      );
      const result = await pool.query(
        `SELECT transaction_hash, property_id, operation, status,
                from_wallet, block_number, submitted_at, reconciled_at
           FROM property_transactions
          WHERE property_id = $1
          ORDER BY submitted_at DESC
          LIMIT $2 OFFSET $3`,
        [propertyId, limit, offset],
      );
      res.json({
        transactions: result.rows,
        total: Number(countResult.rows[0]?.count ?? 0),
        limit,
        offset,
      });
    } catch {
      return res.status(503).json({ error: 'property transaction history unavailable' });
    }
  },
);

export async function reconcilePendingPropertyTransactionsOnStartup(): Promise<void> {
  return runWithRpcSynchronization(async () => {
    if (!pool) return;
    try {
      await withPostgresAdvisoryTransactionLock(
        pool,
        STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK,
        reconcilePendingPropertyTransactions,
      );
    } catch (error) {
      const details = formatPropertySyncError(error);
      console.error(`Pending property transaction reconciliation skipped: ${details.message}`);
    }
  });
}

async function reconcilePendingPropertyTransactions(): Promise<void> {
  if (!pool) return;
  let pending: Array<{
    transaction_hash: string;
    property_id: string;
    operation: string;
  }>;
  try {
    const result = await pool.query(
      `SELECT transaction_hash, property_id, operation
         FROM property_transactions
        WHERE status IN ('pending', 'unavailable')
        ORDER BY submitted_at ASC`,
    );
    pending = result.rows;
  } catch {
    return;
  }
  if (pending.length === 0) return;

  try {
    const contract = await getTrustedContractRead();
    if (!contract) return;
    const provider = contract.runner?.provider as JsonRpcProvider | undefined;
    if (!provider) return;
    let latestBlock: number;
    try {
      latestBlock = await provider.getBlockNumber();
    } catch {
      return;
    }

    for (const transaction of pending) {
      let receipt;
      try {
        receipt = await provider.getTransactionReceipt(transaction.transaction_hash);
      } catch {
        continue;
      }
      if (!receipt) continue;
      if (receipt.blockNumber > latestBlock - PROPERTY_CONFIRMATION_DEPTH) continue;
      let canonicalReceiptBlock;
      try {
        canonicalReceiptBlock = await provider.getBlock(receipt.blockNumber);
      } catch {
        continue;
      }
      if (
        !canonicalReceiptBlock?.hash
        || !receipt.blockHash
        || canonicalReceiptBlock.hash.toLowerCase() !== receipt.blockHash.toLowerCase()
      ) continue;
      const receiptState = classifyPropertyReceipt(receipt);
      if (receiptState === 'reverted') {
        await pool.query(
          `UPDATE property_transactions
              SET status = 'reverted',
                  block_number = $2,
                  error_message = 'transaction reverted',
                  reconciled_at = now()
            WHERE transaction_hash = $1
              AND status IN ('pending', 'unavailable')`,
          [transaction.transaction_hash, receipt.blockNumber],
        );
        continue;
      }
      if (receiptState === 'unavailable') continue;

      let matched = false;
      let matchedArgs: Record<string, unknown> = {};
      let matchedLogIndex = 0;
      for (const log of receipt.logs) {
        if (
          !TRUSTED_CONTRACT_ADDRESS
          || log.address.toLowerCase() !== TRUSTED_CONTRACT_ADDRESS.toLowerCase()
        ) continue;
        try {
          const parsed = contract.interface.parseLog({
            topics: log.topics,
            data: log.data,
          });
          if (!parsed) continue;
          const args: Record<string, unknown> = {};
          parsed.fragment.inputs.forEach((input, index) => {
            args[input.name] = parsed.args[index];
          });
          if (String(args.propertyId ?? '') !== transaction.property_id) continue;
          matched =
            (transaction.operation === 'register' && parsed.name === 'PropertyRegistered')
            || (transaction.operation === 'amend' && parsed.name === 'PropertyAmended')
            || (transaction.operation === 'transfer' && parsed.name === 'OwnershipTransferred');
          if (matched) {
            matchedArgs = args;
            matchedLogIndex = log.index;
            break;
          }
        } catch {
          continue;
        }
      }
      if (!matched) continue;

      const occurredAt = new Date(Number(canonicalReceiptBlock.timestamp) * 1000).toISOString();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE property_transactions
              SET status = 'confirmed',
                  block_number = $2,
                  reconciled_at = now()
            WHERE transaction_hash = $1
              AND status IN ('pending', 'unavailable')`,
          [transaction.transaction_hash, receipt.blockNumber],
        );
        if (transaction.operation === 'register') {
          await client.query(
            `INSERT INTO property_projection
               (property_id, current_owner, status, registered_at,
                last_transaction_hash, last_block_number)
             VALUES ($1,$2,'registered',$3,$4,$5)
             ON CONFLICT (property_id) DO UPDATE SET
               current_owner = EXCLUDED.current_owner,
               status = 'registered',
               registered_at = COALESCE(property_projection.registered_at, EXCLUDED.registered_at),
               last_transaction_hash = EXCLUDED.last_transaction_hash,
               last_block_number = EXCLUDED.last_block_number,
               updated_at = now()`,
            [
              transaction.property_id,
              String(matchedArgs.recordedOwner ?? ''),
              occurredAt,
              transaction.transaction_hash,
              receipt.blockNumber,
            ],
          );
          await client.query(
            `INSERT INTO property_revisions
               (property_id, revision_index, doc_hash, recorded_owner, submitter,
                note, file_url, transaction_hash, block_number, log_index, occurred_at)
             VALUES ($1,0,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             ON CONFLICT (property_id, revision_index) DO UPDATE SET
               doc_hash = EXCLUDED.doc_hash,
               recorded_owner = EXCLUDED.recorded_owner,
               submitter = EXCLUDED.submitter,
               note = EXCLUDED.note,
               file_url = EXCLUDED.file_url,
               transaction_hash = EXCLUDED.transaction_hash,
               block_number = EXCLUDED.block_number,
               log_index = EXCLUDED.log_index,
               occurred_at = EXCLUDED.occurred_at`,
            [
              transaction.property_id,
              String(matchedArgs.docHash ?? ''),
              String(matchedArgs.recordedOwner ?? ''),
              String(matchedArgs.submitter ?? ''),
              String(matchedArgs.note ?? ''),
              String(matchedArgs.fileURL ?? ''),
              transaction.transaction_hash,
              receipt.blockNumber,
              matchedLogIndex,
              occurredAt,
            ],
          );
        } else if (transaction.operation === 'amend') {
          await client.query(
            `UPDATE property_projection
                SET last_transaction_hash = $1,
                    last_block_number = $2,
                    updated_at = now()
              WHERE property_id = $3`,
            [transaction.transaction_hash, receipt.blockNumber, transaction.property_id],
          );
        } else if (transaction.operation === 'transfer') {
          await client.query(
            `INSERT INTO property_projection
               (property_id, current_owner, status, last_transaction_hash, last_block_number)
             VALUES ($1,$2,'registered',$3,$4)
             ON CONFLICT (property_id) DO UPDATE SET
               current_owner = EXCLUDED.current_owner,
               last_transaction_hash = EXCLUDED.last_transaction_hash,
               last_block_number = EXCLUDED.last_block_number,
               updated_at = now()`,
            [
              transaction.property_id,
              String(matchedArgs.to ?? ''),
              transaction.transaction_hash,
              receipt.blockNumber,
            ],
          );
          await client.query(
            `INSERT INTO property_ownership_history
               (property_id, previous_owner, new_owner, transaction_hash, block_number, log_index, occurred_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (transaction_hash, log_index) DO NOTHING`,
            [
              transaction.property_id,
              String(matchedArgs.from ?? ''),
              String(matchedArgs.to ?? ''),
              transaction.transaction_hash,
              receipt.blockNumber,
              matchedLogIndex,
              occurredAt,
            ],
          );
        }
        await client.query('COMMIT');
      } catch {
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }
  } catch {
    return;
  }
}

interface IndexedPropertyContractEvent extends PropertyOwnershipReplayEvent {
  event: { args?: Record<string, unknown> };
}

function indexPropertyContractEvents(eventGroups: readonly unknown[][]): IndexedPropertyContractEvent[] {
  return orderPropertyEvents(eventGroups.flat().map((rawEvent) => {
    const typed = rawEvent as {
      name?: string;
      fragment?: { name?: string };
      args?: Record<string, unknown>;
      transactionHash?: string;
      index?: number;
      logIndex?: number;
      log?: { index?: number };
      blockNumber?: number;
    };
    return {
      event: typed,
      args: typed.args ?? {},
      transactionHash: String(typed.transactionHash ?? ''),
      logIndex: propertyEventLogIndex(typed),
      blockNumber: Number(typed.blockNumber ?? 0),
      propertyId: String(typed.args?.propertyId ?? ''),
      eventName: String(typed.fragment?.name ?? typed.name ?? ''),
    };
  }));
}

async function rollbackPropertyProjectionFromBlock(client: PoolClient, firstBlock: number): Promise<void> {
  const affected = await client.query<{ property_id: string }>(
    `SELECT property_id FROM property_projection WHERE last_block_number >= $1
     UNION SELECT property_id FROM property_revisions WHERE block_number >= $1
     UNION SELECT property_id FROM property_ownership_history WHERE block_number >= $1
     UNION SELECT property_id FROM property_event_dedup WHERE block_number >= $1`,
    [firstBlock],
  );
  await client.query('DELETE FROM property_revisions WHERE block_number >= $1', [firstBlock]);
  await client.query('DELETE FROM property_ownership_history WHERE block_number >= $1', [firstBlock]);
  await client.query('DELETE FROM property_event_dedup WHERE block_number >= $1', [firstBlock]);
  await client.query('DELETE FROM property_sync_blocks WHERE block_number >= $1', [firstBlock]);
  await client.query(
    `UPDATE property_transactions
        SET status = 'unavailable',
            block_number = NULL,
            error_message = 'Transaction requires reconciliation after a canonical-chain change.',
            updated_at = now()
      WHERE block_number >= $1`,
    [firstBlock],
  );

  for (const { property_id: propertyId } of affected.rows) {
    const [latestEvent, latestOwner, registration] = await Promise.all([
      client.query<{ transaction_hash: string; block_number: number }>(
        `SELECT transaction_hash, block_number
           FROM property_event_dedup
          WHERE property_id = $1
          ORDER BY block_number DESC, log_index DESC
          LIMIT 1`,
        [propertyId],
      ),
      client.query<{ new_owner: string }>(
        `SELECT new_owner
           FROM property_ownership_history
          WHERE property_id = $1
          ORDER BY block_number DESC, log_index DESC
          LIMIT 1`,
        [propertyId],
      ),
      client.query<{ recorded_owner: string; occurred_at: Date | string }>(
        `SELECT recorded_owner, occurred_at
           FROM property_revisions
          WHERE property_id = $1 AND revision_index = 0
          LIMIT 1`,
        [propertyId],
      ),
    ]);

    if (!latestEvent.rowCount || !registration.rowCount) {
      await client.query('DELETE FROM property_projection WHERE property_id = $1', [propertyId]);
      continue;
    }
    const currentOwner = latestOwner.rows[0]?.new_owner ?? registration.rows[0].recorded_owner;
    await client.query(
      `UPDATE property_projection
          SET current_owner = $2,
              status = 'registered',
              registered_at = $3,
              last_transaction_hash = $4,
              last_block_number = $5,
              updated_at = now()
        WHERE property_id = $1`,
      [
        propertyId,
        currentOwner,
        registration.rows[0].occurred_at,
        latestEvent.rows[0].transaction_hash,
        latestEvent.rows[0].block_number,
      ],
    );
  }
}

let propertyEventSyncInFlight = false;

export async function reconcilePropertyEventsOnStartup(): Promise<void> {
  return runWithRpcSynchronization(async () => {
    if (propertyEventSyncInFlight) return;
    propertyEventSyncInFlight = true;
    try {
      await reconcilePropertyEvents();
    } finally {
      propertyEventSyncInFlight = false;
    }
  });
}

async function reconcilePropertyEvents(): Promise<void> {
  if (!pool) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('property_event_sync'))`);
    await client.query(
      `INSERT INTO property_sync_state (id)
       VALUES (1)
       ON CONFLICT (id) DO NOTHING`,
    );
    const stateResult = await client.query(
      `SELECT last_processed_block, canonical_block_hash
         FROM property_sync_state
        WHERE id = 1
        FOR UPDATE`,
    );
    const contract = await getTrustedContractRead();
    if (!contract) throw new Error('trusted contract unavailable');
    const provider = contract.runner?.provider as JsonRpcProvider | undefined;
    if (!provider) throw new Error('RPC provider unavailable');
    const latest = await provider.getBlockNumber();
    const savedBlock = Number(stateResult.rows[0]?.last_processed_block ?? 0);
    if (savedBlock > 0 && latest - savedBlock < PROPERTY_CONFIRMATION_DEPTH) {
      throw new Error('RPC head cannot confirm persisted property sync progress; no projections were changed');
    }
    const finalized = Math.max(0, latest - PROPERTY_CONFIRMATION_DEPTH);
    let lastProcessed = savedBlock;
    const configuredWindow = Number(process.env.PROPERTY_REORG_LOOKBACK_BLOCKS ?? 64);
    const lookback = Number.isSafeInteger(configuredWindow)
      ? Math.max(12, Math.min(configuredWindow, 256))
      : 64;
    const compareFrom = Math.max(1, lastProcessed - lookback + 1);
    let reorganizationBlock: number | null = null;

    if (lastProcessed > 0) {
      const [storedBlockResult, storedEventResult] = await Promise.all([
        client.query<{ block_number: number; block_hash: string; parent_hash: string }>(
          `SELECT block_number, block_hash, parent_hash
             FROM property_sync_blocks
            WHERE block_number BETWEEN $1 AND $2
            ORDER BY block_number`,
          [compareFrom, lastProcessed],
        ),
        client.query<PropertyEventIdentity>(
          `SELECT transaction_hash AS "transactionHash",
                  log_index AS "logIndex",
                  block_number AS "blockNumber",
                  event_name AS "eventName",
                  property_id AS "propertyId"
             FROM property_event_dedup
            WHERE block_number BETWEEN $1 AND $2`,
          [compareFrom, lastProcessed],
        ),
      ]);
      const canonicalEnd = Math.min(lastProcessed, latest);
      const canonicalGroups = canonicalEnd >= compareFrom
        ? [
          await queryEventsInBlockBatches(compareFrom, canonicalEnd, (from, to) =>
            contract.queryFilter(contract.filters['PropertyRegistered'](), from, to)),
          await queryEventsInBlockBatches(compareFrom, canonicalEnd, (from, to) =>
            contract.queryFilter(contract.filters['PropertyAmended'](), from, to)),
          await queryEventsInBlockBatches(compareFrom, canonicalEnd, (from, to) =>
            contract.queryFilter(contract.filters['OwnershipTransferred'](), from, to)),
        ]
        : [];
      const canonicalEvents = canonicalGroups.length ? indexPropertyContractEvents(canonicalGroups) : [];
      const canonicalBlocks: PropertyBlockFingerprint[] = [];
      for (let blockNumber = compareFrom; blockNumber <= lastProcessed; blockNumber += 1) {
        const block = blockNumber <= latest ? await provider.getBlock(blockNumber) : null;
        if (blockNumber <= latest && !block) {
          throw new Error(`canonical synchronization block unavailable: ${blockNumber}`);
        }
        canonicalBlocks.push({
          blockNumber,
          hash: block?.hash ?? null,
          parentHash: block?.parentHash ?? null,
        });
      }
      const savedTipHash = String(stateResult.rows[0]?.canonical_block_hash ?? '').trim();
      const canonicalTip = canonicalBlocks.find((block) => block.blockNumber === lastProcessed);
      reorganizationBlock = findFirstReorganizedPropertyBlock(
        storedBlockResult.rows.map((row) => ({
          blockNumber: Number(row.block_number),
          hash: row.block_hash,
          parentHash: row.parent_hash,
        })),
        canonicalBlocks,
        storedEventResult.rows.map((row) => ({
          ...row,
          blockNumber: Number(row.blockNumber),
          logIndex: Number(row.logIndex),
        })),
        canonicalEvents,
        storedBlockResult.rowCount === 0 && savedTipHash
          ? { blockNumber: lastProcessed, hash: savedTipHash }
          : undefined,
      );
      if (storedBlockResult.rowCount === 0 && !savedTipHash) {
        reorganizationBlock = 1;
      }
      if (lastProcessed > finalized) {
        reorganizationBlock = reorganizationBlock === null
          ? finalized + 1
          : Math.min(reorganizationBlock, finalized + 1);
      }
    }

    if (reorganizationBlock !== null && reorganizationBlock <= lastProcessed) {
      await rollbackPropertyProjectionFromBlock(client, reorganizationBlock);
      lastProcessed = reorganizationBlock - 1;
      await client.query(
        `UPDATE property_sync_state
            SET last_processed_block = $1,
                canonical_block_hash = NULL,
                reorganization_count = reorganization_count + 1,
                reconciled_at = now()
          WHERE id = 1`,
        [lastProcessed],
      );
    }

    const checkpointStart = Math.max(1, lastProcessed - lookback + 1);
    for (let blockNumber = checkpointStart; blockNumber <= lastProcessed; blockNumber += 1) {
      const block = await provider.getBlock(blockNumber);
      if (!block?.hash || !block.parentHash) {
        throw new Error(`canonical checkpoint block unavailable: ${blockNumber}`);
      }
      await client.query(
        `INSERT INTO property_sync_blocks
           (block_number, block_hash, parent_hash, confirmation_depth)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (block_number) DO UPDATE SET
           block_hash = EXCLUDED.block_hash,
           parent_hash = EXCLUDED.parent_hash,
           confirmation_depth = EXCLUDED.confirmation_depth,
           processed_at = now()`,
        [blockNumber, block.hash, block.parentHash, latest - blockNumber],
      );
    }

    const start = lastProcessed + 1;
    if (start > finalized) {
      await client.query('COMMIT');
      return;
    }
    const end = propertySyncRunEndBlock(start, finalized);

    const eventGroups = [
      await queryEventsInBlockBatches(start, end, (from, to) =>
        contract.queryFilter(contract.filters['PropertyRegistered'](), from, to)),
      await queryEventsInBlockBatches(start, end, (from, to) =>
        contract.queryFilter(contract.filters['PropertyAmended'](), from, to)),
      await queryEventsInBlockBatches(start, end, (from, to) =>
        contract.queryFilter(contract.filters['OwnershipTransferred'](), from, to)),
    ];
    const events = indexPropertyContractEvents(eventGroups);
    const historyByProperty = new Map<string, readonly PropertyChainRevision[]>();
    for (const item of events) {
      const { event: typed, transactionHash, logIndex, blockNumber, propertyId, eventName } = item;
      if (!/^0x[0-9a-fA-F]{64}$/.test(transactionHash) || !propertyId
        || !Number.isSafeInteger(blockNumber) || !Number.isSafeInteger(logIndex)) {
        throw new Error('invalid property contract event');
      }
      const block = await provider.getBlock(blockNumber);
      if (!block?.hash) throw new Error(`canonical event block unavailable: ${blockNumber}`);
      const inserted = await client.query(
          `INSERT INTO property_event_dedup
             (transaction_hash, log_index, block_number, event_name, property_id, block_hash)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (transaction_hash, log_index) DO NOTHING
           RETURNING transaction_hash`,
          [transactionHash, logIndex, blockNumber, eventName, propertyId, block.hash],
        );
      if (!inserted.rowCount) continue;
      const occurredAt = new Date(Number(block.timestamp) * 1000).toISOString();

        if (eventName === 'PropertyRegistered') {
          await client.query(
            `INSERT INTO property_projection
               (property_id, current_owner, status, registered_at,
                last_transaction_hash, last_block_number)
             VALUES ($1,$2,'registered',$3,$4,$5)
             ON CONFLICT (property_id) DO UPDATE SET
               current_owner = EXCLUDED.current_owner,
               status = 'registered',
               registered_at = COALESCE(property_projection.registered_at, EXCLUDED.registered_at),
               last_transaction_hash = EXCLUDED.last_transaction_hash,
               last_block_number = EXCLUDED.last_block_number,
               updated_at = now()
             WHERE property_projection.last_block_number IS NULL
                OR property_projection.last_block_number <= EXCLUDED.last_block_number`,
            [propertyId, String(typed.args?.recordedOwner ?? ''), occurredAt, transactionHash, blockNumber],
          );
          const history = await contract['getHistory'](propertyId) as readonly PropertyChainRevision[];
          historyByProperty.set(propertyId, history);
          const revisionEvent: PropertyRevisionEvent = {
            propertyId,
            transactionHash,
            blockNumber,
            logIndex,
            revisionIndex: 0,
            docHash: String(typed.args?.docHash ?? ''),
            submitter: String(typed.args?.submitter ?? ''),
            recordedOwner: String(typed.args?.recordedOwner ?? ''),
            occurredAt,
          };
          const revision = reconstructPropertyRevision(revisionEvent, history);
          await client.query(
            `INSERT INTO property_revisions
               (property_id, revision_index, doc_hash, recorded_owner, submitter,
                note, file_url, transaction_hash, block_number, log_index, occurred_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (property_id, revision_index) DO UPDATE SET
               doc_hash = EXCLUDED.doc_hash,
               recorded_owner = EXCLUDED.recorded_owner,
               submitter = EXCLUDED.submitter,
               note = EXCLUDED.note,
               file_url = EXCLUDED.file_url,
               transaction_hash = EXCLUDED.transaction_hash,
               block_number = EXCLUDED.block_number,
               log_index = EXCLUDED.log_index,
               occurred_at = EXCLUDED.occurred_at`,
            [
              revision.propertyId, revision.revisionIndex, revision.docHash,
              revision.recordedOwner, revision.submitter, revision.note, revision.fileURL,
              revision.transactionHash, revision.blockNumber, revision.logIndex, revision.occurredAt,
            ],
          );
          const ownership = reconstructPropertyOwnership({
            propertyId,
            previousOwner: '0x0000000000000000000000000000000000000000',
            newOwner: String(typed.args?.recordedOwner ?? ''),
            transactionHash,
            blockNumber,
            logIndex,
            occurredAt,
          });
          await client.query(
            `INSERT INTO property_ownership_history
               (property_id, previous_owner, new_owner, transaction_hash, block_number, log_index, occurred_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (transaction_hash, log_index) DO NOTHING`,
            [
              ownership.propertyId,
              ownership.previousOwner,
              ownership.newOwner,
              ownership.transactionHash,
              ownership.blockNumber,
              ownership.logIndex,
              ownership.occurredAt,
            ],
          );
        } else if (eventName === 'PropertyAmended') {
          await client.query(
            `UPDATE property_projection
                SET last_transaction_hash = $1,
                    last_block_number = $2,
                    updated_at = now()
              WHERE property_id = $3
                AND (last_block_number IS NULL OR last_block_number <= $2)`,
            [transactionHash, blockNumber, propertyId],
          );
          let history = historyByProperty.get(propertyId);
          if (!history) {
            history = await contract['getHistory'](propertyId) as readonly PropertyChainRevision[];
            historyByProperty.set(propertyId, history);
          }
          const revisionEvent: PropertyRevisionEvent = {
            propertyId,
            transactionHash,
            blockNumber,
            logIndex,
            revisionIndex: Number(typed.args?.revisionIndex),
            docHash: String(typed.args?.docHash ?? ''),
            submitter: String(typed.args?.submitter ?? ''),
            occurredAt,
          };
          if (!Number.isSafeInteger(revisionEvent.revisionIndex) || revisionEvent.revisionIndex < 1) {
            throw new Error('invalid amendment revision index');
          }
          const revision = reconstructPropertyRevision(revisionEvent, history);
          await client.query(
            `INSERT INTO property_revisions
               (property_id, revision_index, doc_hash, recorded_owner, submitter,
                note, file_url, transaction_hash, block_number, log_index, occurred_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (property_id, revision_index) DO UPDATE SET
               doc_hash = EXCLUDED.doc_hash,
               recorded_owner = EXCLUDED.recorded_owner,
               submitter = EXCLUDED.submitter,
               note = EXCLUDED.note,
               file_url = EXCLUDED.file_url,
               transaction_hash = EXCLUDED.transaction_hash,
               block_number = EXCLUDED.block_number,
               log_index = EXCLUDED.log_index,
               occurred_at = EXCLUDED.occurred_at`,
            [
              revision.propertyId, revision.revisionIndex, revision.docHash,
              revision.recordedOwner, revision.submitter, revision.note, revision.fileURL,
              revision.transactionHash, revision.blockNumber, revision.logIndex, revision.occurredAt,
            ],
          );
        } else if (eventName === 'OwnershipTransferred') {
          await client.query(
            `INSERT INTO property_projection
               (property_id, current_owner, status, last_transaction_hash, last_block_number)
             VALUES ($1,$2,'registered',$3,$4)
             ON CONFLICT (property_id) DO UPDATE SET
               current_owner = EXCLUDED.current_owner,
               last_transaction_hash = EXCLUDED.last_transaction_hash,
               last_block_number = EXCLUDED.last_block_number,
               updated_at = now()
             WHERE property_projection.last_block_number IS NULL
                OR property_projection.last_block_number <= EXCLUDED.last_block_number`,
            [propertyId, String(typed.args?.to ?? ''), transactionHash, blockNumber],
          );
          const ownership = reconstructPropertyOwnership({
            propertyId,
            previousOwner: String(typed.args?.from ?? ''),
            newOwner: String(typed.args?.to ?? ''),
            transactionHash,
            blockNumber,
            logIndex,
            occurredAt,
          });
          await client.query(
            `INSERT INTO property_ownership_history
               (property_id, previous_owner, new_owner, transaction_hash, block_number, log_index, occurred_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (transaction_hash, log_index) DO NOTHING`,
            [
              ownership.propertyId,
              ownership.previousOwner,
              ownership.newOwner,
              ownership.transactionHash,
              ownership.blockNumber,
              ownership.logIndex,
              ownership.occurredAt,
            ],
          );
        } else {
          throw new Error(`unsupported property contract event: ${eventName}`);
        }
    }
    const canonicalReplayEvents = canonicalPropertyEventsFromBlock(events, start);
    for (const [propertyId, owner] of replayPropertyOwnersFromCanonicalEvents(canonicalReplayEvents)) {
      await client.query(
        `UPDATE property_projection
            SET current_owner = $2, updated_at = now()
          WHERE property_id = $1`,
        [propertyId, owner],
      );
    }

    for (let blockNumber = start; blockNumber <= end; blockNumber += 1) {
      const block = await provider.getBlock(blockNumber);
      if (!block?.hash || !block.parentHash) {
        throw new Error(`canonical synchronization block unavailable: ${blockNumber}`);
      }
      await client.query(
        `INSERT INTO property_sync_blocks
           (block_number, block_hash, parent_hash, confirmation_depth)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (block_number) DO UPDATE SET
           block_hash = EXCLUDED.block_hash,
           parent_hash = EXCLUDED.parent_hash,
           confirmation_depth = EXCLUDED.confirmation_depth,
           processed_at = now()`,
        [blockNumber, block.hash, block.parentHash, latest - blockNumber],
      );
    }
    const canonicalEndBlock = await provider.getBlock(end);
    if (!canonicalEndBlock?.hash) throw new Error(`canonical block unavailable: ${end}`);
    await client.query(
      `UPDATE property_sync_state
          SET last_processed_block = $1,
              canonical_block_hash = $2,
              reconciled_at = now()
        WHERE id = 1`,
      [end, canonicalEndBlock.hash],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function authorizeDocumentUpload(
  address: string,
  applicationId: string | null,
  propertyId: string | null,
): Promise<string> {
  let administrator = false;
  try {
    administrator = await isAdminAddress(address);
  } catch {
    throw workflowError(503, 'administrator role verification unavailable');
  }
  if (!applicationId && !propertyId) return address;
  if (applicationId && propertyId) throw workflowError(400, 'choose one document association');

  if (applicationId) {
    let applicationOwner: string | null = null;
    if (pool) {
      const application = await pool.query(
        `SELECT wallet_address FROM lawyer_applications
          WHERE id::text = $1 AND status IN ('pending', 'approved')`,
        [applicationId],
      );
      applicationOwner = application.rows[0]
        ? String(application.rows[0].wallet_address).trim().toLowerCase()
        : null;
    } else {
      applicationOwner = readApps().find(
        (application) => application.id === applicationId
          && ['pending', 'approved'].includes(application.status),
      )?.walletAddress.toLowerCase() ?? null;
    }
    if (!applicationOwner) throw workflowError(404, 'application not found');
    if (administrator || applicationOwner === address.toLowerCase()) return applicationOwner;
    const assigned = await isDocumentLawyerAssigned(address, {
      id: '',
      storageFilename: '',
      applicationId,
      propertyId: null,
      ownerWallet: applicationOwner,
      uploaderWallet: address,
      contentHash: '',
      originalName: '',
      sizeBytes: 0,
      mimeType: 'application/pdf',
      uploadedAt: '',
    });
    if (assigned) return applicationOwner;
    throw workflowError(403, 'not authorized to upload for this application');
  }

  if (administrator) {
    const currentOwner = await getVerifiedCurrentOwner(propertyId!);
    return currentOwner ?? address;
  }
  const contract = await getTrustedContractRead();
  if (!contract) throw workflowError(503, 'property registry unavailable');
  let currentOwner: string;
  try {
    currentOwner = String(await contract['currentOwner'](propertyId));
  } catch {
    throw workflowError(503, 'property registry unavailable');
  }
  if (
    isAddress(currentOwner)
    && currentOwner.toLowerCase() !== '0x0000000000000000000000000000000000000000'
    && currentOwner.toLowerCase() === address.toLowerCase()
  ) {
    return currentOwner.toLowerCase();
  }
  const assigned = await isDocumentLawyerAssigned(address, {
    id: '',
    storageFilename: '',
    applicationId: null,
    propertyId,
    ownerWallet: currentOwner,
    uploaderWallet: address,
    contentHash: '',
    originalName: '',
    sizeBytes: 0,
    mimeType: 'application/pdf',
    uploadedAt: '',
  });
  if (assigned) {
    return currentOwner.toLowerCase() === '0x0000000000000000000000000000000000000000'
      ? address
      : currentOwner.toLowerCase();
  }
  throw workflowError(403, 'current owner or assigned lawyer access required');
}

const documentUploadMetadataSchema = z.object({
  applicationId: z.string().trim().min(1).max(255).optional(),
  propertyId: z.string().trim().min(1).max(255).optional(),
  category: z.enum(DOCUMENT_CATEGORIES).optional().default('other'),
}).refine((value) => !(value.applicationId && value.propertyId));

function safeOriginalDocumentName(name: string): string {
  const sanitized = name
    .replace(/[\\/\r\n"]/g, '_')
    .replace(/[^\w .()\-]/g, '_')
    .trim()
    .slice(0, 255);
  return sanitized || 'document.pdf';
}

async function cleanupFailedDocumentUpload(
  document: DocumentRecord,
  store: PrivateDocumentObjectStore,
  reason: string,
): Promise<void> {
  await updateDocumentLifecycle(
    document.id,
    'upload_failed',
    document.uploaderWallet,
    'upload_failed',
    { reason },
  );
  if (pool) {
    await pool.query(
      `INSERT INTO document_object_cleanup_queue (object_key, reason, object_last_modified)
       VALUES ($1,'failed_upload',now())
       ON CONFLICT (object_key) DO UPDATE SET
         status = 'retry',
         attempts = 0,
         next_attempt_at = now(),
         last_error = NULL,
         updated_at = now()`,
      [document.storageFilename],
    );
  }
  try {
    await store.delete(document.storageFilename);
    if (pool) {
      await pool.query(
        `UPDATE document_object_cleanup_queue
            SET status = 'completed', completed_at = now(), updated_at = now()
          WHERE object_key = $1`,
        [document.storageFilename],
      );
    }
  } catch {
    console.error('failed document object cleanup queued for retry');
  }
}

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
  const validationError = validatePdfUpload(req.file.buffer, req.file.mimetype);
  if (validationError) {
    const message = validationError === 'invalid_mime'
      ? 'only application/pdf uploads are allowed'
      : validationError === 'file_too_large'
        ? 'file exceeds 25 MB'
        : 'file is not a complete PDF';
    return res.status(400).json({ error: message });
  }
  if (!await hasValidPdfStructure(req.file.buffer)) {
    return res.status(400).json({ error: 'PDF structure is invalid or unsupported' });
  }
  const parsed = documentUploadMetadataSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: 'invalid document metadata' });
  if (!documentObjectStore) {
    return res.status(503).json({ error: 'document storage unavailable' });
  }

  const session = (req as Request & { session: Session }).session;
  let ownerWallet: string;
  try {
    ownerWallet = await authorizeDocumentUpload(
      session.address,
      parsed.data.applicationId ?? null,
      parsed.data.propertyId ?? null,
    );
  } catch (error) {
    return res.status(workflowErrorStatus(error)).json({
      error: workflowErrorMessage(error, 'document upload authorization unavailable'),
    });
  }

  const documentId = crypto.randomUUID();
  const hash = sha256Document(req.file.buffer);
  const document: DocumentRecord = {
    id: documentId,
    storageFilename: documentObjectKey(documentId),
    applicationId: parsed.data.applicationId ?? null,
    propertyId: parsed.data.propertyId ?? null,
    ownerWallet,
    uploaderWallet: session.address,
    contentHash: hash,
    originalName: safeOriginalDocumentName(req.file.originalname),
    sizeBytes: req.file.size,
    mimeType: 'application/pdf',
    uploadedAt: new Date().toISOString(),
    category: parsed.data.category,
    lifecycleStatus: 'uploading',
    integrityVerifiedAt: null,
    archivedAt: null,
    archiveReason: null,
  };
  try {
    await reserveDocumentRecord(document);
  } catch (error) {
    if (error instanceof DuplicateDocumentUploadError) {
      return res.status(409).json({ error: error.message });
    }
    console.error('document metadata reservation failed');
    return res.status(503).json({ error: 'document metadata unavailable' });
  }

  try {
    await documentObjectStore.put(document.storageFilename, req.file.buffer, 'application/pdf');
  } catch {
    try {
      await cleanupFailedDocumentUpload(document, documentObjectStore, 'object_upload_failed');
    } catch {
      console.error('failed document upload could not be recorded for cleanup');
    }
    return res.status(503).json({ error: 'document storage unavailable' });
  }

  let storedStream: Readable | null;
  try {
    storedStream = await documentObjectStore.get(document.storageFilename);
  } catch {
    return res.status(503).json({ error: 'uploaded document could not be verified' });
  }
  if (!storedStream) {
    try {
      await cleanupFailedDocumentUpload(document, documentObjectStore, 'stored_object_missing');
    } catch {
      console.error('missing document object could not be recorded');
    }
    return res.status(503).json({ error: 'uploaded document is missing from storage' });
  }

  let storedBytes: Buffer;
  try {
    storedBytes = await readDocumentStream(storedStream);
  } catch {
    return res.status(503).json({ error: 'uploaded document could not be verified' });
  }
  const integrity = verifyDocumentBytes(storedBytes, document.contentHash, document.sizeBytes);
  if (!integrity.valid) {
    try {
      await updateDocumentLifecycle(
        document.id,
        'integrity_failed',
        session.address,
        'integrity_failed',
        { expectedSize: document.sizeBytes, actualSize: integrity.actualSize },
      );
    } catch {
      console.error('document integrity failure could not be recorded');
    }
    return res.status(502).json({ error: 'stored document failed integrity verification' });
  }

  try {
    await updateDocumentLifecycle(
      document.id,
      'active',
      session.address,
      'upload_verified',
      { sha256: document.contentHash, sizeBytes: document.sizeBytes },
    );
  } catch {
    console.error('document uploaded but activation persistence failed; reconciliation required');
    return res.status(503).json({ error: 'document upload confirmation unavailable' });
  }
  return res.status(201).json({
    filename: documentId,
    documentId,
    originalName: document.originalName,
    size: document.sizeBytes,
    mimeType: 'application/pdf',
    hash,
    localIntegrity: 'verified',
    blockchainVerification: 'not_checked',
    category: document.category,
    lifecycleStatus: 'active',
    url: `/api/documents/${documentId}`,
  });
});

app.get('/api/documents', requireSession, async (req: Request, res: Response) => {
  const limit = Number(req.query.limit ?? 20);
  const offset = Number(req.query.offset ?? 0);
  if (
    !Number.isSafeInteger(limit) || limit < 1 || limit > 100
    || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000
  ) {
    return res.status(400).json({ error: 'invalid pagination' });
  }
  try {
    const session = (req as Request & { session: Session }).session;
    const administrator = await isAdminAddress(session.address);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : undefined;
    const propertyId = typeof req.query.propertyId === 'string' ? req.query.propertyId.trim() : undefined;
    const applicationId = typeof req.query.applicationId === 'string' ? req.query.applicationId.trim() : undefined;
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    const requestedStatus = typeof req.query.status === 'string' ? req.query.status : 'active';
    const uploaderWallet = typeof req.query.uploaderWallet === 'string'
      ? req.query.uploaderWallet.trim()
      : undefined;
    if (search && search.length > 200) return res.status(400).json({ error: 'search query too long' });
    if (propertyId && propertyId.length > 255) return res.status(400).json({ error: 'invalid property filter' });
    if (applicationId && applicationId.length > 255) return res.status(400).json({ error: 'invalid application filter' });
    if (category && !DOCUMENT_CATEGORIES.includes(category as DocumentCategory)) {
      return res.status(400).json({ error: 'invalid document category' });
    }
    if (
      !['uploading', 'active', 'archived', 'upload_failed', 'missing', 'integrity_failed', 'all']
        .includes(requestedStatus)
    ) {
      return res.status(400).json({ error: 'invalid document status filter' });
    }
    if (requestedStatus === 'all' && !administrator) {
      return res.status(403).json({ error: 'administrator role required for all document statuses' });
    }
    if (['uploading', 'upload_failed', 'missing', 'integrity_failed'].includes(requestedStatus) && !administrator) {
      return res.status(403).json({ error: 'administrator role required for internal document statuses' });
    }
    if ((uploaderWallet || requestedStatus === 'archived') && !administrator) {
      if (uploaderWallet) return res.status(403).json({ error: 'administrator role required for uploader filtering' });
    }
    if (uploaderWallet && !isAddress(uploaderWallet)) {
      return res.status(400).json({ error: 'invalid uploader wallet' });
    }
    const allowAssigned = !administrator && pool
      ? await canListAssignedDocuments(session.address)
      : false;
    const filters: DocumentListFilters = {
      search,
      propertyId,
      applicationId,
      category: category as DocumentCategory | undefined,
      status: requestedStatus as DocumentLifecycleStatus | 'all',
      uploaderWallet: administrator ? uploaderWallet : undefined,
    };
    const result = await listDocumentRecords(
      session.address,
      administrator,
      allowAssigned,
      limit,
      offset,
      filters,
    );
    let accessible = result.documents;
    let total = result.total;
    if (!pool) {
      accessible = [];
      for (const document of result.documents) {
        const access = await getDocumentAccess(session.address, document);
        if (access.allowed) accessible.push(document);
      }
      total = accessible.length;
      accessible = accessible.slice(offset, offset + limit);
    }
    res.json({
      documents: accessible.map((document) => ({
        id: document.id,
        applicationId: document.applicationId,
        propertyId: document.propertyId,
        ownerWallet: document.ownerWallet,
        uploaderWallet: document.uploaderWallet,
        contentHash: document.contentHash,
        originalName: document.originalName,
        sizeBytes: document.sizeBytes,
        mimeType: document.mimeType,
        uploadedAt: document.uploadedAt,
        category: document.category ?? 'other',
        lifecycleStatus: document.lifecycleStatus ?? 'active',
        integrityVerifiedAt: document.integrityVerifiedAt ?? null,
        archivedAt: document.archivedAt ?? null,
      })),
      total,
      limit,
      offset,
    });
  } catch (error) {
    const status = workflowErrorStatus(error);
    return res.status(status).json({
      error: workflowErrorMessage(error, 'document registry unavailable'),
    });
  }
});

interface DocumentAccess {
  allowed: boolean;
  administrator: boolean;
  currentOwner: string | null;
  assignedLawyer: boolean;
  uploader: boolean;
  reason: 'uploader' | 'current_owner' | 'administrator' | 'assigned_lawyer' | 'denied';
}

async function getDocumentAccess(address: string, document: DocumentRecord): Promise<DocumentAccess> {
  const administrator = await isAdminAddress(address);
  let currentOwner: string | null = null;
  if (document.propertyId) {
    currentOwner = await getVerifiedCurrentOwner(document.propertyId);
  } else if (document.applicationId) {
    if (pool) {
      const application = await pool.query(
        `SELECT wallet_address FROM lawyer_applications
          WHERE id::text = $1 AND status IN ('pending', 'approved')`,
        [document.applicationId],
      );
      currentOwner = application.rows[0]
        ? String(application.rows[0].wallet_address).trim().toLowerCase()
        : null;
    } else {
      currentOwner = readApps().find(
        (application) => application.id === document.applicationId
          && ['pending', 'approved'].includes(application.status),
      )?.walletAddress.toLowerCase() ?? null;
    }
  }
  const assignedLawyer = await isDocumentLawyerAssigned(address, document);
  const policy = documentOwnershipPolicy(
    address,
    document,
    currentOwner,
    administrator,
    assignedLawyer,
  );
  return {
    ...policy,
    administrator,
    currentOwner,
    assignedLawyer,
    uploader: address.toLowerCase() === document.uploaderWallet.toLowerCase(),
  };
}

function documentMetadataIsValid(document: DocumentRecord): boolean {
  return z.string().uuid().safeParse(document.id).success
    && document.storageFilename === documentObjectKey(document.id)
    && /^0x[0-9a-f]{64}$/i.test(document.contentHash)
    && Number.isSafeInteger(document.sizeBytes)
    && document.sizeBytes > 0
    && document.sizeBytes <= MAX_DOCUMENT_BYTES
    && document.mimeType === 'application/pdf'
    && DOCUMENT_CATEGORIES.includes((document.category ?? 'other') as DocumentCategory);
}

async function readVerifiedDocument(document: DocumentRecord, actorWallet: string): Promise<Buffer> {
  if (!documentMetadataIsValid(document)) {
    throw workflowError(500, 'document metadata is invalid');
  }
  if (['uploading', 'upload_failed'].includes(document.lifecycleStatus ?? 'active')) {
    throw workflowError(409, 'document is not available yet');
  }
  if (!documentObjectStore) throw workflowError(503, 'document storage unavailable');
  let stream: Readable | null;
  try {
    stream = await documentObjectStore.get(document.storageFilename);
  } catch (error) {
    console.error('document object retrieval failed', documentObjectGetDiagnostic(error));
    throw workflowError(503, 'document storage unavailable');
  }
  if (!stream) {
    try {
      await updateDocumentLifecycle(
        document.id,
        'missing',
        actorWallet,
        'object_missing',
        { storageKey: document.storageFilename },
      );
    } catch {
      console.error('missing document state could not be persisted');
    }
    throw workflowError(410, 'document object is missing from storage');
  }
  let bytes: Buffer;
  try {
    bytes = await readDocumentStream(stream);
  } catch (error) {
    if (error instanceof Error && error.message.includes('size limit')) {
      try {
        await updateDocumentLifecycle(
          document.id,
          'integrity_failed',
          actorWallet,
          'integrity_failed',
          { reason: 'stored_size_exceeds_limit' },
        );
      } catch {
        console.error('document integrity failure could not be persisted');
      }
      throw workflowError(502, 'stored document failed integrity verification');
    }
    throw workflowError(503, 'document storage stream unavailable');
  }
  const integrity = verifyDocumentBytes(bytes, document.contentHash, document.sizeBytes);
  if (!integrity.valid || !await hasValidPdfStructure(bytes)) {
    try {
      await updateDocumentLifecycle(
        document.id,
        'integrity_failed',
        actorWallet,
        'integrity_failed',
        {
          expectedSize: document.sizeBytes,
          actualSize: integrity.actualSize,
          actualHash: integrity.actualHash,
        },
      );
    } catch {
      console.error('document integrity failure could not be persisted');
    }
    throw workflowError(502, 'stored document failed integrity verification');
  }
  if (['missing', 'integrity_failed'].includes(document.lifecycleStatus ?? 'active')) {
    await updateDocumentLifecycle(
      document.id,
      document.archivedAt ? 'archived' : 'active',
      actorWallet,
      'object_restored',
      { sha256: integrity.actualHash },
    );
  }
  return bytes;
}

async function getDocumentForRequest(
  documentId: string,
  address: string,
): Promise<{ document: DocumentRecord; access: DocumentAccess }> {
  if (!z.string().uuid().safeParse(documentId).success) {
    throw workflowError(400, 'invalid document id');
  }
  const document = await getDocumentRecord(documentId);
  if (!document) throw workflowError(404, 'document not found');
  const access = await getDocumentAccess(address, document);
  if (!access.allowed) throw workflowError(403, 'not authorized to access this document');
  return { document, access };
}

async function verifyDocumentOnChain(
  document: DocumentRecord,
  localIntegrityVerified: boolean,
): Promise<{
  status: 'not_applicable' | 'unavailable' | 'mismatch' | 'verified';
  exists: boolean | null;
  isCurrent: boolean | null;
  revisionIndex: number | null;
}> {
  if (!document.propertyId) {
    return {
      status: 'not_applicable',
      exists: null,
      isCurrent: null,
      revisionIndex: null,
    };
  }
  const contract = await getTrustedContractRead();
  if (!contract) {
    return {
      status: classifyBlockchainDocumentVerification({
        propertyId: document.propertyId,
        localIntegrityVerified,
        contractAvailable: false,
        hashExistsOnChain: false,
      }),
      exists: null,
      isCurrent: null,
      revisionIndex: null,
    };
  }
  try {
    const verification = await contract['verify'](document.propertyId, document.contentHash);
    const revisionIndex = Number(verification.revisionIndex);
    const history = await contract['getHistory'](document.propertyId) as Array<{
      docHash?: unknown;
    }>;
    const revisionMatches = Number.isSafeInteger(revisionIndex)
      && revisionIndex >= 0
      && String(history[revisionIndex]?.docHash ?? '').toLowerCase() === document.contentHash.toLowerCase();
    const exists = Boolean(verification.exists) && revisionMatches;
    return {
      status: classifyBlockchainDocumentVerification({
        propertyId: document.propertyId,
        localIntegrityVerified,
        contractAvailable: true,
        hashExistsOnChain: exists,
      }),
      exists,
      isCurrent: exists ? Boolean(verification.isCurrent) : false,
      revisionIndex: exists ? revisionIndex : null,
    };
  } catch {
    return {
      status: 'unavailable',
      exists: null,
      isCurrent: null,
      revisionIndex: null,
    };
  }
}

const DOCUMENT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

interface DocumentStorageReconciliation {
  pendingUploadsRecovered: number;
  missingObjects: number;
  integrityFailures: number;
  orphanObjectsQueued: number;
  objectsDeleted: number;
  cleanupRetries: number;
}

async function enqueueDocumentObjectCleanup(
  objectKey: string,
  reason: string,
  lastModified: Date,
): Promise<void> {
  if (!pool) return;
  await pool.query(
    `INSERT INTO document_object_cleanup_queue (object_key, reason, object_last_modified)
     VALUES ($1,$2,$3)
     ON CONFLICT (object_key) DO UPDATE SET
       reason = EXCLUDED.reason,
       object_last_modified = LEAST(
         document_object_cleanup_queue.object_last_modified,
         EXCLUDED.object_last_modified
       ),
       status = CASE
         WHEN document_object_cleanup_queue.status IN ('completed', 'cancelled')
           THEN 'pending'
         ELSE document_object_cleanup_queue.status
       END,
       next_attempt_at = LEAST(
         document_object_cleanup_queue.next_attempt_at,
         now()
       ),
       updated_at = now()`,
    [objectKey, reason, lastModified],
  );
  const document = await pool.query(
    `SELECT id, lifecycle_status FROM documents WHERE storage_filename = $1 LIMIT 1`,
    [objectKey],
  );
  if (document.rows[0] && document.rows[0].lifecycle_status === 'upload_failed') {
    await pool.query(
      `INSERT INTO document_lifecycle_events
         (document_id, action, previous_status, new_status, details)
       VALUES ($1,'cleanup_queued','upload_failed','upload_failed',$2::jsonb)`,
      [document.rows[0].id, JSON.stringify({ reason })],
    );
  }
}

async function processDocumentObjectCleanupQueue(limit = 20): Promise<{
  deleted: number;
  retried: number;
}> {
  if (!pool || !documentObjectStore) {
    throw workflowError(503, 'document cleanup storage unavailable');
  }
  const client = await pool.connect();
  let deleted = 0;
  let retried = 0;
  try {
    await client.query('BEGIN');
    const queued = await client.query(
      `SELECT id, object_key, attempts
         FROM document_object_cleanup_queue
        WHERE status IN ('pending', 'retry') AND next_attempt_at <= now()
        ORDER BY next_attempt_at, id
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    for (const row of queued.rows) {
      const referenced = await client.query(
        `SELECT lifecycle_status FROM documents
          WHERE storage_filename = $1 LIMIT 1`,
        [row.object_key],
      );
      if (referenced.rows[0] && referenced.rows[0].lifecycle_status !== 'upload_failed') {
        await client.query(
          `UPDATE document_object_cleanup_queue
              SET status = 'cancelled', updated_at = now(),
                  last_error = 'object key is still referenced by document metadata'
            WHERE id = $1`,
          [row.id],
        );
        continue;
      }
      try {
        await documentObjectStore.delete(String(row.object_key));
        await client.query(
          `UPDATE document_object_cleanup_queue
              SET status = 'completed', completed_at = now(), updated_at = now(),
                  attempts = attempts + 1, last_error = NULL
            WHERE id = $1`,
          [row.id],
        );
        if (referenced.rows[0]) {
          await client.query(
            `INSERT INTO document_lifecycle_events
               (document_id, action, previous_status, new_status, details)
             SELECT id, 'cleanup_completed', lifecycle_status, lifecycle_status, $2::jsonb
               FROM documents WHERE storage_filename = $1`,
            [row.object_key, JSON.stringify({ reason: 'failed_upload_object_removed' })],
          );
        }
        deleted += 1;
      } catch {
        const attempts = Number(row.attempts) + 1;
        const delayMinutes = Math.min(24 * 60, 2 ** Math.min(attempts, 10));
        await client.query(
          `UPDATE document_object_cleanup_queue
              SET status = 'retry', attempts = $2,
                  next_attempt_at = now() + ($3::text || ' minutes')::interval,
                  updated_at = now(), last_error = 'Object Store delete failed'
            WHERE id = $1`,
          [row.id, attempts, delayMinutes],
        );
        retried += 1;
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return { deleted, retried };
}

async function reconcileDocumentStorage(
  limit = 100,
): Promise<DocumentStorageReconciliation> {
  if (!pool || !documentObjectStore) {
    throw workflowError(503, 'document storage reconciliation unavailable');
  }
  const database = pool;
  const lockClient = await database.connect();
  let locked = false;
  try {
    const lock = await lockClient.query(
      `SELECT pg_try_advisory_lock(hashtextextended('document-storage-reconciliation', 0)) AS locked`,
    );
    locked = Boolean(lock.rows[0]?.locked);
    if (!locked) throw workflowError(409, 'document storage reconciliation is already running');
    return await reconcileDocumentStorageLocked(limit);
  } finally {
    if (locked) {
      await lockClient.query(
        `SELECT pg_advisory_unlock(hashtextextended('document-storage-reconciliation', 0))`,
      ).catch(() => undefined);
    }
    lockClient.release();
  }
}

async function reconcileDocumentStorageLocked(
  limit: number,
): Promise<DocumentStorageReconciliation> {
  if (!pool || !documentObjectStore) {
    throw workflowError(503, 'document storage reconciliation unavailable');
  }
  const result: DocumentStorageReconciliation = {
    pendingUploadsRecovered: 0,
    missingObjects: 0,
    integrityFailures: 0,
    orphanObjectsQueued: 0,
    objectsDeleted: 0,
    cleanupRetries: 0,
  };
  const pending = await pool.query(
    `SELECT id FROM documents
      WHERE lifecycle_status = 'uploading'
        AND uploaded_at < now() - interval '5 minutes'
      ORDER BY uploaded_at
      LIMIT $1`,
    [limit],
  );
  for (const row of pending.rows) {
    const document = await getDocumentRecord(String(row.id));
    if (!document) continue;
    let stream: Readable | null;
    try {
      stream = await documentObjectStore.get(document.storageFilename);
    } catch {
      continue;
    }
    if (!stream) {
      await updateDocumentLifecycle(
        document.id,
        'upload_failed',
        null,
        'object_missing',
        { recovery: true },
      );
      await enqueueDocumentObjectCleanup(
        document.storageFilename,
        'interrupted_upload_without_object',
        new Date(),
      );
      result.missingObjects += 1;
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await readDocumentStream(stream);
    } catch {
      continue;
    }
    const integrity = verifyDocumentBytes(bytes, document.contentHash, document.sizeBytes);
    if (!integrity.valid || !await hasValidPdfStructure(bytes)) {
      await updateDocumentLifecycle(
        document.id,
        'integrity_failed',
        null,
        'integrity_failed',
        { recovery: true, actualHash: integrity.actualHash, actualSize: integrity.actualSize },
      );
      result.integrityFailures += 1;
      continue;
    }
    await updateDocumentLifecycle(
      document.id,
      'active',
      null,
      'upload_verified',
      { recovery: true, sha256: integrity.actualHash },
    );
    result.pendingUploadsRecovered += 1;
  }

  const reconcileState = await pool.query(
    `SELECT last_document_id, last_object_key
       FROM document_storage_reconcile_state WHERE id = 1`,
  );
  let lastDocumentId = reconcileState.rows[0]?.last_document_id
    ? String(reconcileState.rows[0].last_document_id)
    : null;
  const metadata = await pool.query(
    `SELECT id FROM documents
      WHERE lifecycle_status IN ('active', 'archived', 'missing', 'integrity_failed')
        AND ($1::uuid IS NULL OR id > $1::uuid)
      ORDER BY id
      LIMIT $2`,
    [lastDocumentId, limit],
  );
  for (const row of metadata.rows) {
    const advanceDocumentCursor = async () => {
      lastDocumentId = String(row.id);
      await pool.query(
        `UPDATE document_storage_reconcile_state
            SET last_document_id = $1, updated_at = now() WHERE id = 1`,
        [lastDocumentId],
      );
    };
    const document = await getDocumentRecord(String(row.id));
    if (!document) {
      await advanceDocumentCursor();
      continue;
    }
    let stream: Readable | null;
    try {
      stream = await documentObjectStore.get(document.storageFilename);
    } catch {
      await advanceDocumentCursor();
      continue;
    }
    if (!stream) {
      if (document.lifecycleStatus !== 'missing') {
        await updateDocumentLifecycle(
          document.id,
          'missing',
          null,
          'object_missing',
          { recovery: true },
        );
        result.missingObjects += 1;
      }
      await advanceDocumentCursor();
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await readDocumentStream(stream);
    } catch {
      await advanceDocumentCursor();
      continue;
    }
    const integrity = verifyDocumentBytes(bytes, document.contentHash, document.sizeBytes);
    if (!integrity.valid || !await hasValidPdfStructure(bytes)) {
      if (document.lifecycleStatus !== 'integrity_failed') {
        await updateDocumentLifecycle(
          document.id,
          'integrity_failed',
          null,
          'integrity_failed',
          { recovery: true, actualHash: integrity.actualHash, actualSize: integrity.actualSize },
        );
        result.integrityFailures += 1;
      }
    } else if (document.lifecycleStatus === 'missing' || document.lifecycleStatus === 'integrity_failed') {
      await updateDocumentLifecycle(
        document.id,
        document.archivedAt ? 'archived' : 'active',
        null,
        'object_restored',
        { recovery: true, sha256: integrity.actualHash },
      );
      result.pendingUploadsRecovered += 1;
    }
    await advanceDocumentCursor();
  }
  if (metadata.rows.length === 0) {
    await pool.query(
      `UPDATE document_storage_reconcile_state SET last_document_id = NULL, updated_at = now() WHERE id = 1`,
    );
  }

  const scanLimit = Math.min(500, Math.max(1, limit));
  let lastObjectKey = reconcileState.rows[0]?.last_object_key
    ? String(reconcileState.rows[0].last_object_key)
    : undefined;
  let scanned = 0;
  while (scanned < scanLimit) {
    const pageSize = Math.min(100, scanLimit - scanned);
    const page = await documentObjectStore.list('documents/', undefined, pageSize, lastObjectKey);
    for (const object of page.objects) {
      scanned += 1;
      lastObjectKey = object.key;
      await pool.query(
        `UPDATE document_storage_reconcile_state
            SET last_object_key = $1, updated_at = now() WHERE id = 1`,
        [lastObjectKey],
      );
      if (
        !/^documents\/[0-9a-f-]{36}\.pdf$/i.test(object.key)
        || !object.lastModified
        || Date.now() - object.lastModified.getTime() < DOCUMENT_ORPHAN_GRACE_MS
      ) {
        continue;
      }
      const metadataExists = await pool.query(
        `SELECT 1 FROM documents
          WHERE storage_filename = $1
            AND lifecycle_status <> 'upload_failed'
          LIMIT 1`,
        [object.key],
      );
      if (metadataExists.rows[0]) continue;
      await enqueueDocumentObjectCleanup(object.key, 'orphan_object', object.lastModified);
      result.orphanObjectsQueued += 1;
    }
    if (page.objects.length < pageSize) {
      lastObjectKey = undefined;
      await pool.query(
        `UPDATE document_storage_reconcile_state
            SET last_object_key = NULL, updated_at = now() WHERE id = 1`,
      );
      break;
    }
  }

  const cleanup = await processDocumentObjectCleanupQueue();
  result.objectsDeleted = cleanup.deleted;
  result.cleanupRetries = cleanup.retried;
  return result;
}

app.get('/api/documents/:documentId/integrity', requireSession, async (req: Request, res: Response) => {
  const session = (req as Request & { session: Session }).session;
  try {
    const { document } = await getDocumentForRequest(req.params.documentId, session.address);
    const bytes = await readVerifiedDocument(document, session.address);
    const blockchain = await verifyDocumentOnChain(document, true);
    return res.json({
      documentId: document.id,
      contentHash: document.contentHash,
      byteIntegrity: 'verified',
      sizeBytes: bytes.length,
      verifiedAt: new Date().toISOString(),
      blockchainVerification: blockchain,
    });
  } catch (error) {
    return res.status(workflowErrorStatus(error)).json({
      error: workflowErrorMessage(error, 'document integrity check unavailable'),
    });
  }
});

app.get('/api/documents/:documentId/history', requireSession, async (req: Request, res: Response) => {
  const session = (req as Request & { session: Session }).session;
  try {
    const { document } = await getDocumentForRequest(req.params.documentId, session.address);
    if (pool) {
      const events = await pool.query(
        `SELECT actor_wallet, action, previous_status, new_status, details, occurred_at
           FROM document_lifecycle_events
          WHERE document_id = $1
          ORDER BY occurred_at DESC, id DESC
          LIMIT 100`,
        [document.id],
      );
      return res.json(events.rows.map((row) => ({
        actorWallet: row.actor_wallet ? String(row.actor_wallet).trim() : null,
        action: row.action,
        previousStatus: row.previous_status,
        newStatus: row.new_status,
        details: row.details,
        occurredAt: row.occurred_at.toISOString(),
      })));
    }
    if (documentMetadataRepositoryForTests?.listEvents) {
      return res.json(await documentMetadataRepositoryForTests.listEvents(document.id));
    }
    return res.json([]);
  } catch (error) {
    return res.status(workflowErrorStatus(error)).json({
      error: workflowErrorMessage(error, 'document history unavailable'),
    });
  }
});

app.delete('/api/documents/:documentId', requireSession, async (req: Request, res: Response) => {
  const session = (req as Request & { session: Session }).session;
  const parsed = z.object({ reason: z.string().trim().max(1000).default('') }).safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: 'invalid archive reason' });
  try {
    const { document, access } = await getDocumentForRequest(req.params.documentId, session.address);
    const canManage = access.administrator || access.uploader
      || access.currentOwner?.toLowerCase() === session.address.toLowerCase();
    if (!canManage) return res.status(403).json({ error: 'document archive permission required' });
    if (document.lifecycleStatus === 'archived') {
      return res.json({ documentId: document.id, lifecycleStatus: 'archived' });
    }
    if (document.lifecycleStatus !== 'active') {
      return res.status(409).json({ error: 'only verified active documents can be archived' });
    }

    let activeReview = false;
    let activeTransaction = false;
    if (pool) {
      const review = await pool.query(
        `SELECT 1 FROM lawyer_reviews
          WHERE (document_id = $1 OR (
            $2::varchar IS NOT NULL AND application_id = $2
          ) OR (
            $3::varchar IS NOT NULL AND property_id = $3
          ))
            AND status IN ('submitted', 'accepted', 'changes_requested')
          LIMIT 1`,
        [document.id, document.applicationId, document.propertyId],
      );
      const assignment = await pool.query(
        `SELECT 1 FROM document_access_assignments
          WHERE revoked_at IS NULL
            AND (
              ($1::varchar IS NOT NULL AND application_id = $1)
              OR ($2::varchar IS NOT NULL AND property_id = $2)
            )
          LIMIT 1`,
        [document.applicationId, document.propertyId],
      );
      activeReview = Boolean(review.rows[0] || assignment.rows[0]);
      if (document.propertyId) {
        const transaction = await pool.query(
          `SELECT 1 FROM property_transactions
            WHERE property_id = $1 AND status IN ('pending', 'unavailable')
            LIMIT 1`,
          [document.propertyId],
        );
        const projection = await pool.query(
          `SELECT 1 FROM property_revisions
            WHERE property_id = $1 AND lower(doc_hash) = lower($2)
            LIMIT 1`,
          [document.propertyId, document.contentHash],
        );
        activeTransaction = Boolean(transaction.rows[0]);
        if (projection.rows[0]) {
          return res.status(409).json({ error: 'document is retained by property revision history' });
        }
      }
    }

    let onChainReference = false;
    if (document.propertyId) {
      const contract = await getTrustedContractRead();
      if (!contract) return res.status(503).json({ error: 'property registry unavailable for retention check' });
      try {
        const history = await contract['getHistory'](document.propertyId) as Array<{ docHash?: unknown }>;
        onChainReference = history.some(
          (revision) => String(revision.docHash ?? '').toLowerCase() === document.contentHash.toLowerCase(),
        );
      } catch {
        return res.status(503).json({ error: 'property registry unavailable for retention check' });
      }
    }
    if (!documentArchiveAllowed({
      authorized: canManage,
      activeReview,
      activeTransaction,
      onChainReference,
    })) {
      return res.status(409).json({
        error: 'document is retained by an active property or legal workflow',
      });
    }
    await updateDocumentLifecycle(
      document.id,
      'archived',
      session.address,
      'archived',
      { reason: parsed.data.reason },
      parsed.data.reason,
    );
    return res.json({ documentId: document.id, lifecycleStatus: 'archived' });
  } catch (error) {
    return res.status(workflowErrorStatus(error)).json({
      error: workflowErrorMessage(error, 'document archival unavailable'),
    });
  }
});

app.post(
  '/api/admin/documents/reconcile',
  requireSession,
  requireAdmin,
  async (_req: Request, res: Response) => {
    try {
      return res.json(await reconcileDocumentStorage());
    } catch (error) {
      return res.status(workflowErrorStatus(error)).json({
        error: workflowErrorMessage(error, 'document storage reconciliation failed'),
      });
    }
  },
);

app.get('/api/documents/:documentId', requireSession, async (req: Request, res: Response) => {
  const session = (req as Request & { session: Session }).session;
  try {
    const { document, access } = await getDocumentForRequest(req.params.documentId, session.address);
    if (pool) {
      await pool.query(
        `INSERT INTO document_access_events
         (document_id, wallet_address, action, allowed, reason)
         VALUES ($1,$2,'download',true,$3)`,
        [document.id, session.address, access.reason],
      );
    }
    const bytes = await readVerifiedDocument(document, session.address);
    const disposition = req.query.disposition === 'inline' ? 'inline' : 'attachment';
    res.setHeader('Content-Disposition', `${disposition}; filename="${safeOriginalDocumentName(document.originalName)}"`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Document-Integrity', 'sha256-verified');
    return res.status(200).send(bytes);
  } catch (error) {
    const status = workflowErrorStatus(error);
    if (pool && status === 403) {
      const sessionAddress = session.address;
      await pool.query(
        `INSERT INTO document_access_events (document_id, wallet_address, action, allowed, reason)
         VALUES (NULL,$1,'download',false,'not_authorized')`,
        [sessionAddress],
      ).catch(() => undefined);
    }
    return res.status(status).json({
      error: workflowErrorMessage(error, 'document retrieval unavailable'),
    });
  }
});

app.get('/api/files/:filename', (_req, res) => {
  res.status(410).json({ error: 'public document access disabled' });
});

const assignmentSchema = z.object({
  lawyerWallet: z.string().min(1).max(42),
  applicationId: z.string().trim().min(1).max(255).optional(),
  propertyId: z.string().trim().min(1).max(255).optional(),
});

const assignmentUpdateSchema = assignmentSchema;
const assignmentRevokeSchema = z.object({ reason: z.string().trim().max(1000).default('') });
const reviewSubmitSchema = z.object({
  assignmentId: z.string().regex(/^[1-9]\d{0,18}$/),
  documentId: z.string().uuid().optional(),
  recommendation: z.enum(['approve', 'reject', 'request_changes', 'information_only']),
  content: z.string().trim().min(1).max(10000),
});
const reviewDecisionSchema = z.object({
  status: z.enum(['accepted', 'changes_requested', 'rejected', 'closed']),
  note: z.string().trim().max(2000).default(''),
});

interface AssignmentValues {
  lawyerWallet: string;
  applicationId?: string;
  propertyId?: string;
}

interface WorkflowHttpError extends Error {
  status: number;
}

function workflowError(status: number, message: string): WorkflowHttpError {
  return Object.assign(new Error(message), { status });
}

function workflowErrorStatus(error: unknown): number {
  return error && typeof error === 'object' && 'status' in error
    && typeof error.status === 'number'
    ? error.status
    : 503;
}

function workflowErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && 'status' in error ? error.message : fallback;
}

function validateAssignmentTarget(values: AssignmentValues): void {
  if ((!values.applicationId && !values.propertyId)
      || (values.applicationId && values.propertyId)) {
    throw workflowError(400, 'exactly one application or property is required');
  }
}

async function validateAssignmentEligibility(values: AssignmentValues): Promise<void> {
  validateAssignmentTarget(values);
  const contract = await getTrustedContractRead();
  if (!contract) throw workflowError(503, 'property registry unavailable');
  let isAuthorizedLawyer: boolean;
  try {
    isAuthorizedLawyer = Boolean(await contract['isLawyer'](values.lawyerWallet));
  } catch {
    throw workflowError(503, 'lawyer role verification unavailable');
  }
  if (!isAuthorizedLawyer) {
    throw workflowError(409, 'wallet is not an authorized lawyer');
  }
  if (!pool) throw workflowError(503, 'PostgreSQL assignment storage unavailable');

  const approvedLawyer = await pool.query(
    `SELECT 1 FROM lawyer_applications
      WHERE lower(wallet_address) = lower($1)
        AND status = 'approved'
      LIMIT 1`,
    [values.lawyerWallet],
  );
  if (!approvedLawyer.rows[0]) {
    throw workflowError(409, 'lawyer does not have an approved application');
  }
  if (values.applicationId) {
    const application = await pool.query(
      `SELECT 1 FROM lawyer_applications
        WHERE id::text = $1 AND status IN ('pending', 'approved')
        LIMIT 1`,
      [values.applicationId],
    );
    if (!application.rows[0]) throw workflowError(404, 'eligible application not found');
  } else if (values.propertyId) {
    try {
      await contract['currentOwner'](values.propertyId);
    } catch {
      throw workflowError(503, 'property registry unavailable');
    }
  }
}

function assignmentTargetValues(values: AssignmentValues): [string | null, string | null] {
  return [values.applicationId ?? null, values.propertyId ?? null];
}

async function insertAssignment(values: AssignmentValues, actorWallet: string): Promise<Record<string, unknown>> {
  if (!pool) throw workflowError(503, 'PostgreSQL assignment storage unavailable');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const [applicationId, propertyId] = assignmentTargetValues(values);
    const result = await client.query(
      `INSERT INTO document_access_assignments
         (lawyer_wallet, application_id, property_id, granted_by, updated_by)
       VALUES ($1,$2,$3,$4,$4)
       ON CONFLICT DO NOTHING
       RETURNING id, lawyer_wallet, application_id, property_id, granted_at, granted_by,
                 updated_at, updated_by, revoked_at`,
      [values.lawyerWallet, applicationId, propertyId, actorWallet],
    );
    if (!result.rows[0]) throw workflowError(409, 'assignment already exists');
    const assignment = result.rows[0];
    await client.query(
      `INSERT INTO lawyer_assignment_events
         (assignment_id, actor_wallet, action, new_lawyer_wallet,
          new_application_id, new_property_id)
       VALUES ($1,$2,'created',$3,$4,$5)`,
      [assignment.id, actorWallet, values.lawyerWallet, applicationId, propertyId],
    );
    await client.query('COMMIT');
    return {
      id: String(assignment.id),
      lawyerWallet: String(assignment.lawyer_wallet).trim(),
      applicationId: assignment.application_id,
      propertyId: assignment.property_id,
      grantedAt: assignment.granted_at,
      grantedBy: String(assignment.granted_by).trim(),
      updatedAt: assignment.updated_at,
      updatedBy: assignment.updated_by ? String(assignment.updated_by).trim() : null,
      revokedAt: assignment.revoked_at,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function revokeAssignment(
  assignmentId: string,
  actorWallet: string,
  reason: string,
): Promise<void> {
  if (!pool) throw workflowError(503, 'PostgreSQL assignment storage unavailable');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT id, lawyer_wallet, application_id, property_id
         FROM document_access_assignments
        WHERE id = $1 AND revoked_at IS NULL
        FOR UPDATE`,
      [assignmentId],
    );
    const assignment = result.rows[0];
    if (!assignment) throw workflowError(404, 'active assignment not found');
    await client.query(
      `UPDATE document_access_assignments
          SET revoked_at = now(), updated_at = now(), updated_by = $2
        WHERE id = $1`,
      [assignmentId, actorWallet],
    );
    await client.query(
      `INSERT INTO lawyer_assignment_events
         (assignment_id, actor_wallet, action, previous_lawyer_wallet,
          previous_application_id, previous_property_id, reason)
       VALUES ($1,$2,'revoked',$3,$4,$5,$6)`,
      [
        assignmentId,
        actorWallet,
        assignment.lawyer_wallet,
        assignment.application_id,
        assignment.property_id,
        reason,
      ],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function createAssignmentRoute(req: Request, res: Response): Promise<void> {
  const parsed = assignmentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'invalid assignment' });
    return;
  }
  let lawyerWallet: string;
  try {
    lawyerWallet = normalizeAddress(parsed.data.lawyerWallet);
  } catch {
    res.status(400).json({ error: 'invalid lawyer wallet' });
    return;
  }
  const values: AssignmentValues = {
    lawyerWallet,
    applicationId: parsed.data.applicationId,
    propertyId: parsed.data.propertyId,
  };
  try {
    validateAssignmentTarget(values);
    await validateAssignmentEligibility(values);
  } catch (error) {
    res.status(workflowErrorStatus(error)).json({
      error: workflowErrorMessage(error, 'assignment eligibility check failed'),
    });
    return;
  }
  const session = (req as Request & { session: Session }).session;
  try {
    const assignment = await insertAssignment(values, session.address);
    res.status(201).json(assignment);
  } catch (error) {
    res.status(workflowErrorStatus(error)).json({
      error: workflowErrorMessage(error, 'assignment storage unavailable'),
    });
  }
}

app.post('/api/documents/assignments', requireSession, requireAdmin, createAssignmentRoute);
app.post('/api/admin/assignments', requireSession, requireAdmin, createAssignmentRoute);

app.post('/api/documents/assignments/revoke', requireSession, requireAdmin, async (req: Request, res: Response) => {
  const parsed = assignmentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid assignment' });
  let lawyerWallet: string;
  try {
    lawyerWallet = normalizeAddress(parsed.data.lawyerWallet);
  } catch {
    return res.status(400).json({ error: 'invalid lawyer wallet' });
  }
  try {
    validateAssignmentTarget({ ...parsed.data, lawyerWallet });
    if (!pool) throw workflowError(503, 'PostgreSQL assignment storage unavailable');
    const active = await pool.query(
      `SELECT id
         FROM document_access_assignments
        WHERE lower(lawyer_wallet) = lower($1)
          AND application_id IS NOT DISTINCT FROM $2
          AND property_id IS NOT DISTINCT FROM $3
          AND revoked_at IS NULL
        ORDER BY id DESC
        LIMIT 1`,
      [lawyerWallet, parsed.data.applicationId ?? null, parsed.data.propertyId ?? null],
    );
    if (!active.rows[0]) return res.status(404).json({ error: 'active assignment not found' });
    const session = (req as Request & { session: Session }).session;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : '';
    await revokeAssignment(String(active.rows[0].id), session.address, reason);
  } catch (error) {
    return res.status(workflowErrorStatus(error)).json({
      error: workflowErrorMessage(error, 'assignment revocation unavailable'),
    });
  }
  res.json({ revoked: true });
});

app.get('/api/admin/assignments', requireSession, requireAdmin, async (req: Request, res: Response) => {
  if (!pool) return res.status(503).json({ error: 'assignment storage unavailable' });
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = Math.max(0, Number(req.query.offset ?? 0));
  const status = typeof req.query.status === 'string' ? req.query.status : 'active';
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)
      || !['active', 'revoked', 'all'].includes(status)) {
    return res.status(400).json({ error: 'invalid assignment filters' });
  }
  const where = status === 'active'
    ? 'revoked_at IS NULL'
    : status === 'revoked' ? 'revoked_at IS NOT NULL' : 'TRUE';
  try {
    const count = await pool.query(
      `SELECT count(*)::int AS total FROM document_access_assignments WHERE ${where}`,
    );
    const rows = await pool.query(
      `SELECT id, lawyer_wallet, application_id, property_id, granted_at, granted_by,
              updated_at, updated_by, revoked_at
         FROM document_access_assignments
        WHERE ${where}
        ORDER BY updated_at DESC, id DESC
        LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    return res.json({
      assignments: rows.rows.map((row) => ({
        id: String(row.id),
        lawyerWallet: String(row.lawyer_wallet).trim(),
        applicationId: row.application_id ?? null,
        propertyId: row.property_id ?? null,
        grantedAt: row.granted_at,
        grantedBy: String(row.granted_by).trim(),
        updatedAt: row.updated_at,
        updatedBy: row.updated_by ? String(row.updated_by).trim() : null,
        revokedAt: row.revoked_at,
      })),
      total: Number(count.rows[0]?.total ?? 0),
      limit,
      offset,
    });
  } catch {
    return res.status(503).json({ error: 'assignment storage unavailable' });
  }
});

app.get('/api/admin/assignment-options', requireSession, requireAdmin, async (req: Request, res: Response) => {
  if (!pool) return res.status(503).json({ error: 'assignment options unavailable' });
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 50)));
  const offset = Math.max(0, Number(req.query.offset ?? 0));
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)) {
    return res.status(400).json({ error: 'invalid pagination' });
  }
  try {
    const [approved, pending, properties] = await Promise.all([
      pool.query(
        `SELECT wallet_address, full_name, jurisdiction
           FROM lawyer_applications
          WHERE status = 'approved'
          ORDER BY full_name, id
          LIMIT $1 OFFSET $2`,
        [limit, offset],
      ),
      pool.query(
        `SELECT id, full_name, email, wallet_address, submitted_at
           FROM lawyer_applications
          WHERE status = 'pending'
          ORDER BY submitted_at, id
          LIMIT $1 OFFSET $2`,
        [limit, offset],
      ),
      pool.query(
        `SELECT property_id, current_owner, last_block_number, updated_at
           FROM property_projection
          WHERE status = 'registered'
          ORDER BY updated_at DESC, property_id
          LIMIT $1 OFFSET $2`,
        [limit, offset],
      ),
    ]);
    const contract = await getTrustedContractRead();
    if (!contract) throw new Error('trusted contract unavailable');
    const lawyers = await Promise.all(approved.rows.map(async (row) => {
      const walletAddress = String(row.wallet_address).trim();
      return await contract['isLawyer'](walletAddress)
        ? { walletAddress, fullName: row.full_name, jurisdiction: row.jurisdiction }
        : null;
    }));
    return res.json({
      lawyers: lawyers.filter((lawyer) => lawyer !== null),
      pendingApplications: pending.rows.map((row) => ({
        id: row.id,
        fullName: row.full_name,
        email: row.email,
        walletAddress: String(row.wallet_address).trim(),
        submittedAt: row.submitted_at,
      })),
      properties: properties.rows.map((row) => ({
        propertyId: row.property_id,
        currentOwner: row.current_owner ? String(row.current_owner).trim() : null,
        lastBlockNumber: row.last_block_number === null ? null : Number(row.last_block_number),
        updatedAt: row.updated_at,
      })),
      limit,
      offset,
    });
  } catch {
    return res.status(503).json({ error: 'assignment options unavailable' });
  }
});

app.put('/api/admin/assignments/:assignmentId', requireSession, requireAdmin, async (req: Request, res: Response) => {
  const assignmentId = req.params.assignmentId;
  if (!/^[1-9]\d{0,18}$/.test(assignmentId)) {
    return res.status(400).json({ error: 'invalid assignment id' });
  }
  const parsed = assignmentUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid assignment' });
  let values: AssignmentValues;
  try {
    values = {
      lawyerWallet: normalizeAddress(parsed.data.lawyerWallet),
      applicationId: parsed.data.applicationId,
      propertyId: parsed.data.propertyId,
    };
    await validateAssignmentEligibility(values);
  } catch (error) {
    return res.status(workflowErrorStatus(error)).json({
      error: workflowErrorMessage(error, 'assignment eligibility check failed'),
    });
  }
  if (!pool) return res.status(503).json({ error: 'assignment storage unavailable' });
  const session = (req as Request & { session: Session }).session;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      `SELECT id, lawyer_wallet, application_id, property_id
         FROM document_access_assignments
        WHERE id = $1 AND revoked_at IS NULL
        FOR UPDATE`,
      [assignmentId],
    );
    const previous = selected.rows[0];
    if (!previous) throw workflowError(404, 'active assignment not found');
    const existingReviews = await client.query(
      'SELECT 1 FROM lawyer_reviews WHERE assignment_id = $1 LIMIT 1',
      [assignmentId],
    );
    if (existingReviews.rows[0]) {
      throw workflowError(409, 'assignments with submitted reviews cannot be modified; revoke and replace it');
    }
    const [applicationId, propertyId] = assignmentTargetValues(values);
    if (
      String(previous.lawyer_wallet).trim().toLowerCase() === values.lawyerWallet.toLowerCase()
      && previous.application_id === applicationId
      && previous.property_id === propertyId
    ) {
      throw workflowError(409, 'assignment is unchanged');
    }
    const updated = await client.query(
      `UPDATE document_access_assignments
          SET lawyer_wallet = $2, application_id = $3, property_id = $4,
              updated_at = now(), updated_by = $5
        WHERE id = $1
        RETURNING id, lawyer_wallet, application_id, property_id, granted_at, granted_by,
                  updated_at, updated_by, revoked_at`,
      [assignmentId, values.lawyerWallet, applicationId, propertyId, session.address],
    );
    await client.query(
      `INSERT INTO lawyer_assignment_events
         (assignment_id, actor_wallet, action, previous_lawyer_wallet, new_lawyer_wallet,
          previous_application_id, new_application_id, previous_property_id, new_property_id)
       VALUES ($1,$2,'updated',$3,$4,$5,$6,$7,$8)`,
      [
        assignmentId,
        session.address,
        previous.lawyer_wallet,
        values.lawyerWallet,
        previous.application_id,
        applicationId,
        previous.property_id,
        propertyId,
      ],
    );
    await client.query('COMMIT');
    const row = updated.rows[0];
    return res.json({
      id: String(row.id),
      lawyerWallet: String(row.lawyer_wallet).trim(),
      applicationId: row.application_id,
      propertyId: row.property_id,
      grantedAt: row.granted_at,
      grantedBy: String(row.granted_by).trim(),
      updatedAt: row.updated_at,
      updatedBy: row.updated_by ? String(row.updated_by).trim() : null,
      revokedAt: row.revoked_at,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    const status = (error as { code?: string }).code === '23505'
      ? 409
      : workflowErrorStatus(error);
    return res.status(status).json({
      error: workflowErrorMessage(error, 'assignment update unavailable'),
    });
  } finally {
    client.release();
  }
});

app.post('/api/admin/assignments/:assignmentId/revoke', requireSession, requireAdmin, async (req: Request, res: Response) => {
  const assignmentId = req.params.assignmentId;
  if (!/^[1-9]\d{0,18}$/.test(assignmentId)) {
    return res.status(400).json({ error: 'invalid assignment id' });
  }
  const parsed = assignmentRevokeSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: 'invalid revocation reason' });
  const session = (req as Request & { session: Session }).session;
  try {
    await revokeAssignment(assignmentId, session.address, parsed.data.reason);
    return res.json({ revoked: true, assignmentId });
  } catch (error) {
    return res.status(workflowErrorStatus(error)).json({
      error: workflowErrorMessage(error, 'assignment revocation unavailable'),
    });
  }
});

app.get('/api/admin/assignments/:assignmentId/history', requireSession, requireAdmin, async (req: Request, res: Response) => {
  if (!/^[1-9]\d{0,18}$/.test(req.params.assignmentId)) {
    return res.status(400).json({ error: 'invalid assignment id' });
  }
  if (!pool) return res.status(503).json({ error: 'assignment history unavailable' });
  try {
    const exists = await pool.query(
      'SELECT 1 FROM document_access_assignments WHERE id = $1',
      [req.params.assignmentId],
    );
    if (!exists.rows[0]) return res.status(404).json({ error: 'assignment not found' });
    const history = await pool.query(
      `SELECT actor_wallet, action, previous_lawyer_wallet, new_lawyer_wallet,
              previous_application_id, new_application_id, previous_property_id,
              new_property_id, reason, occurred_at
         FROM lawyer_assignment_events
        WHERE assignment_id = $1
        ORDER BY occurred_at ASC, id ASC`,
      [req.params.assignmentId],
    );
    return res.json(history.rows.map((row) => ({
      actorWallet: String(row.actor_wallet).trim(),
      action: row.action,
      previousLawyerWallet: row.previous_lawyer_wallet ? String(row.previous_lawyer_wallet).trim() : null,
      newLawyerWallet: row.new_lawyer_wallet ? String(row.new_lawyer_wallet).trim() : null,
      previousApplicationId: row.previous_application_id,
      newApplicationId: row.new_application_id,
      previousPropertyId: row.previous_property_id,
      newPropertyId: row.new_property_id,
      reason: row.reason,
      occurredAt: row.occurred_at,
    })));
  } catch {
    return res.status(503).json({ error: 'assignment history unavailable' });
  }
});

app.get('/api/lawyer/assignments', requireSession, async (req: Request, res: Response) => {
  const session = (req as Request & { session: Session }).session;
  try {
    const contract = await getTrustedContractRead();
    if (!contract) return res.status(503).json({ error: 'lawyer role verification unavailable' });
    if (!await contract['isLawyer'](session.address)) return res.status(403).json({ error: 'authorized lawyer role required' });
    if (!pool) return res.status(503).json({ error: 'assignment storage unavailable' });
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
    const offset = Math.max(0, Number(req.query.offset ?? 0));
    if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)) {
      return res.status(400).json({ error: 'invalid pagination' });
    }
    const [count, rows] = await Promise.all([
      pool.query(
        `SELECT count(*)::int AS total FROM document_access_assignments
          WHERE lower(lawyer_wallet) = lower($1) AND revoked_at IS NULL`,
        [session.address],
      ),
      pool.query(
        `SELECT id, application_id, property_id, granted_at, updated_at
           FROM document_access_assignments
          WHERE lower(lawyer_wallet) = lower($1) AND revoked_at IS NULL
          ORDER BY updated_at DESC, id DESC LIMIT $2 OFFSET $3`,
        [session.address, limit, offset],
      ),
    ]);
    return res.json({
      assignments: rows.rows.map((row) => ({
        id: String(row.id),
        applicationId: row.application_id,
        propertyId: row.property_id,
        grantedAt: row.granted_at,
        updatedAt: row.updated_at,
      })),
      total: Number(count.rows[0]?.total ?? 0),
      limit,
      offset,
    });
  } catch {
    return res.status(503).json({ error: 'assignment storage unavailable' });
  }
});

app.post('/api/lawyer/reviews', requireSession, async (req: Request, res: Response) => {
  const parsed = reviewSubmitSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid lawyer review' });
  const session = (req as Request & { session: Session }).session;
  try {
    const contract = await getTrustedContractRead();
    if (!contract) return res.status(503).json({ error: 'lawyer role verification unavailable' });
    if (!await contract['isLawyer'](session.address)) return res.status(403).json({ error: 'authorized lawyer role required' });
    if (!pool) return res.status(503).json({ error: 'review storage unavailable' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const assignmentResult = await client.query(
        `SELECT id, application_id, property_id
           FROM document_access_assignments
          WHERE id = $1 AND lower(lawyer_wallet) = lower($2) AND revoked_at IS NULL
          FOR UPDATE`,
        [parsed.data.assignmentId, session.address],
      );
      const assignment = assignmentResult.rows[0];
      if (!assignment) throw workflowError(404, 'active lawyer assignment not found');
      if (parsed.data.documentId) {
        const document = await client.query(
          `SELECT 1 FROM documents
            WHERE id = $1
              AND (($2::varchar IS NOT NULL AND application_id = $2)
                OR ($3::varchar IS NOT NULL AND property_id = $3))
            LIMIT 1`,
          [parsed.data.documentId, assignment.application_id, assignment.property_id],
        );
        if (!document.rows[0]) throw workflowError(404, 'document is not associated with this assignment');
      }
      const inserted = await client.query(
        `INSERT INTO lawyer_reviews
           (id, assignment_id, lawyer_wallet, application_id, property_id,
            document_id, recommendation, content)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id, assignment_id, lawyer_wallet, application_id, property_id,
                   document_id, recommendation, content, status, submitted_at, updated_at`,
        [
          crypto.randomUUID(),
          assignment.id,
          session.address,
          assignment.application_id,
          assignment.property_id,
          parsed.data.documentId ?? null,
          parsed.data.recommendation,
          parsed.data.content,
        ],
      );
      await client.query('COMMIT');
      return res.status(201).json(inserted.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((error as { code?: string }).code === '23505') {
        return res.status(409).json({ error: 'a review already exists for this assignment and document' });
      }
      return res.status(workflowErrorStatus(error)).json({
        error: workflowErrorMessage(error, 'review submission unavailable'),
      });
    } finally {
      client.release();
    }
  } catch {
    return res.status(503).json({ error: 'lawyer role verification unavailable' });
  }
});

app.get('/api/lawyer/reviews', requireSession, async (req: Request, res: Response) => {
  if (!pool) return res.status(503).json({ error: 'review storage unavailable' });
  const session = (req as Request & { session: Session }).session;
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = Math.max(0, Number(req.query.offset ?? 0));
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)) {
    return res.status(400).json({ error: 'invalid pagination' });
  }
  try {
    const [count, rows] = await Promise.all([
      pool.query(
        'SELECT count(*)::int AS total FROM lawyer_reviews WHERE lower(lawyer_wallet) = lower($1)',
        [session.address],
      ),
      pool.query(
        `SELECT id, assignment_id, application_id, property_id, document_id,
                recommendation, content, status, submitted_at, updated_at
           FROM lawyer_reviews
          WHERE lower(lawyer_wallet) = lower($1)
          ORDER BY submitted_at DESC
          LIMIT $2 OFFSET $3`,
        [session.address, limit, offset],
      ),
    ]);
    return res.json({ reviews: rows.rows, total: Number(count.rows[0]?.total ?? 0), limit, offset });
  } catch {
    return res.status(503).json({ error: 'review storage unavailable' });
  }
});

app.get('/api/admin/reviews', requireSession, requireAdmin, async (req: Request, res: Response) => {
  if (!pool) return res.status(503).json({ error: 'review storage unavailable' });
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = Math.max(0, Number(req.query.offset ?? 0));
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  const validStatuses = ['submitted', 'accepted', 'changes_requested', 'rejected', 'closed'];
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)
      || (status && !validStatuses.includes(status))) {
    return res.status(400).json({ error: 'invalid review filters' });
  }
  const values: unknown[] = status ? [status] : [];
  const where = status ? 'WHERE status = $1' : '';
  try {
    const count = await pool.query(
      `SELECT count(*)::int AS total FROM lawyer_reviews ${where}`,
      values,
    );
    values.push(limit, offset);
    const rows = await pool.query(
      `SELECT id, assignment_id, lawyer_wallet, application_id, property_id, document_id,
              recommendation, content, status, submitted_at, updated_at
         FROM lawyer_reviews ${where}
        ORDER BY submitted_at DESC
        LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );
    return res.json({ reviews: rows.rows, total: Number(count.rows[0]?.total ?? 0), limit, offset });
  } catch {
    return res.status(503).json({ error: 'review storage unavailable' });
  }
});

app.post('/api/admin/reviews/:reviewId/decision', requireSession, requireAdmin, async (req: Request, res: Response) => {
  const reviewId = z.string().uuid().safeParse(req.params.reviewId);
  if (!reviewId.success) return res.status(400).json({ error: 'invalid review id' });
  const parsed = reviewDecisionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid review decision' });
  if (!pool) return res.status(503).json({ error: 'review storage unavailable' });
  const session = (req as Request & { session: Session }).session;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      'SELECT status FROM lawyer_reviews WHERE id = $1 FOR UPDATE',
      [reviewId.data],
    );
    const currentStatus = result.rows[0]?.status;
    if (!currentStatus) throw workflowError(404, 'review not found');
    if (!['submitted', 'changes_requested'].includes(currentStatus)) {
      throw workflowError(409, 'review is already resolved');
    }
    if (currentStatus === parsed.data.status) {
      throw workflowError(409, 'review already has this status');
    }
    const updated = await client.query(
      `UPDATE lawyer_reviews SET status = $2, updated_at = now()
        WHERE id = $1
        RETURNING id, status, updated_at`,
      [reviewId.data, parsed.data.status],
    );
    await client.query(
      `INSERT INTO lawyer_review_decisions
         (review_id, actor_wallet, previous_status, new_status, note)
       VALUES ($1,$2,$3,$4,$5)`,
      [reviewId.data, session.address, currentStatus, parsed.data.status, parsed.data.note],
    );
    await client.query('COMMIT');
    return res.json(updated.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    return res.status(workflowErrorStatus(error)).json({
      error: workflowErrorMessage(error, 'review decision unavailable'),
    });
  } finally {
    client.release();
  }
});

app.get('/api/lawyer/reviews/:reviewId/history', requireSession, async (req: Request, res: Response) => {
  const reviewId = z.string().uuid().safeParse(req.params.reviewId);
  if (!reviewId.success) return res.status(400).json({ error: 'invalid review id' });
  if (!pool) return res.status(503).json({ error: 'review history unavailable' });
  const session = (req as Request & { session: Session }).session;
  try {
    const review = await pool.query(
      'SELECT lawyer_wallet FROM lawyer_reviews WHERE id = $1',
      [reviewId.data],
    );
    if (!review.rows[0]) return res.status(404).json({ error: 'review not found' });
    const admin = await isAdminAddress(session.address);
    if (!admin && String(review.rows[0].lawyer_wallet).trim().toLowerCase() !== session.address.toLowerCase()) {
      return res.status(403).json({ error: 'review access denied' });
    }
    const history = await pool.query(
      `SELECT actor_wallet, previous_status, new_status, note, occurred_at
         FROM lawyer_review_decisions
        WHERE review_id = $1
        ORDER BY occurred_at ASC, id ASC`,
      [reviewId.data],
    );
    return res.json(history.rows.map((row) => ({
      actorWallet: String(row.actor_wallet).trim(),
      previousStatus: row.previous_status,
      newStatus: row.new_status,
      note: row.note,
      occurredAt: row.occurred_at,
    })));
  } catch {
    return res.status(503).json({ error: 'review history unavailable' });
  }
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
    res.json(apps.filter((app) => app.walletAddress.trim().toLowerCase() === address));
  } catch (error) {
    console.error(error instanceof Error ? 'application storage unavailable' : 'unknown storage error');
    res.status(503).json({ error: 'application storage unavailable' });
  }
});

app.get('/api/lawyer-applications/:id/history', requireSession, async (req: Request, res: Response) => {
  const parsedId = z.string().uuid().safeParse(req.params.id);
  if (!parsedId.success) return res.status(400).json({ error: 'invalid application id' });
  if (!pool) return res.status(503).json({ error: 'application decision history unavailable' });
  const session = (req as Request & { session: Session }).session;
  try {
    const applicationResult = await pool.query(
      'SELECT wallet_address FROM lawyer_applications WHERE id = $1',
      [parsedId.data],
    );
    if (!applicationResult.rows[0]) return res.status(404).json({ error: 'application not found' });
    const isAdmin = await isAdminAddress(session.address);
    if (!isAdmin && String(applicationResult.rows[0].wallet_address).trim().toLowerCase() !== session.address.toLowerCase()) {
      return res.status(403).json({ error: 'application access denied' });
    }
    const history = await pool.query(
      `SELECT actor_wallet, previous_status, new_status, reason, occurred_at
         FROM lawyer_application_decisions
        WHERE application_id = $1
        ORDER BY occurred_at ASC, id ASC`,
      [parsedId.data],
    );
    return res.json(history.rows.map((row) => ({
      actorWallet: String(row.actor_wallet).trim(),
      previousStatus: row.previous_status,
      newStatus: row.new_status,
      reason: row.reason ?? undefined,
      occurredAt: row.occurred_at instanceof Date
        ? row.occurred_at.toISOString()
        : new Date(row.occurred_at).toISOString(),
    })));
  } catch {
    return res.status(503).json({ error: 'application decision history unavailable' });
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
          application.walletAddress.trim().toLowerCase() === walletAddress &&
          (application.status === 'pending' || application.status === 'approved'),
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
    console.error(formatPropertySyncError(error).message);
    res.status(500).json({ error: 'could not persist application' });
  }
});

app.post('/api/lawyer-applications/:id/mark-approved', requireSession, requireAdmin, async (req: Request, res: Response) => {
  const session = (req as Request & { session: Session }).session;
  try {
    const result = await mutateApplications(async (apps) => {
      const application = apps.find((app) => app.id === req.params.id);
      if (!application) return { value: { error: 'not found' }, status: 404 };
      if (application.walletAddress.trim().toLowerCase() === session.address.toLowerCase()) {
        return { value: { error: 'cannot review your own lawyer application' }, status: 403 };
      }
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
    }, session.address);
    res.status(result.status).json(result.value);
  } catch (error) {
    console.error(formatPropertySyncError(error).message);
    res.status(503).json({ error: 'could not verify or persist application approval' });
  }
});

const rejectSchema = z.object({
  reason: z.string().trim().min(1).max(1000),
});

app.post('/api/lawyer-applications/:id/mark-rejected', requireSession, requireAdmin, async (req: Request, res: Response) => {
  const parsed = rejectSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'valid rejection reason required' });
  const session = (req as Request & { session: Session }).session;
  try {
    const result = await mutateApplications((apps) => {
      const application = apps.find((app) => app.id === req.params.id);
      if (!application) return { value: { error: 'not found' }, status: 404 };
      if (application.walletAddress.trim().toLowerCase() === session.address.toLowerCase()) {
        return { value: { error: 'cannot review your own lawyer application' }, status: 403 };
      }
      if (application.status !== 'pending') {
        return { value: { error: 'application is no longer pending' }, status: 409 };
      }
      application.status = 'rejected';
      application.rejectReason = parsed.data.reason;
      application.resolvedAt = new Date().toISOString();
      return { value: application, status: 200 };
    }, session.address);
    res.status(result.status).json(result.value);
  } catch (error) {
    console.error(formatPropertySyncError(error).message);
    res.status(500).json({ error: 'could not persist application rejection' });
  }
});

app.post('/api/lawyer-applications/:id/mark-revoked', requireSession, requireAdmin, async (req: Request, res: Response) => {
  const session = (req as Request & { session: Session }).session;
  try {
    const result = await mutateApplications(async (apps) => {
      const application = apps.find((app) => app.id === req.params.id);
      if (!application) return { value: { error: 'not found' }, status: 404 };
      if (application.walletAddress.trim().toLowerCase() === session.address.toLowerCase()) {
        return { value: { error: 'cannot change your own lawyer role' }, status: 403 };
      }
      if (application.status !== 'approved') {
        return { value: { error: 'application is not approved' }, status: 409 };
      }
      const contract = await getTrustedContractRead();
      if (!contract) throw new Error('trusted contract unavailable');
      if (await contract['isLawyer'](normalizeAddress(application.walletAddress))) {
        return { value: { error: 'on-chain lawyer role has not been revoked' }, status: 409 };
      }
      application.status = 'revoked';
      application.resolvedAt = new Date().toISOString();
      delete application.rejectReason;
      return { value: application, status: 200 };
    }, session.address);
    res.status(result.status).json(result.value);
  } catch {
    res.status(503).json({ error: 'could not verify or persist lawyer role revocation' });
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: 'not found' });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(formatPropertySyncError(error).message);
  res.status(500).json({ error: 'internal server error' });
});

export { app, mutateApplications, readApps, reconcileOwnership, getVerifiedCurrentOwner };

function handleStartupFailure(error: unknown): never {
  logStartupFailure(error);
  process.exit(1);
}

export function formatPropertySyncError(error: unknown): {
  name: string;
  code: string | undefined;
  message: string;
} {
  if (!(error instanceof Error)) {
    return {
      name: 'UnknownError',
      code: undefined,
      message: 'Unknown error',
    };
  }

  const rawCode = 'code' in error && error.code !== undefined
    ? String(error.code)
    : undefined;
  const code = rawCode && /^[A-Z0-9_-]{1,32}$/i.test(rawCode) ? rawCode : undefined;
  const message = error.message
    .replace(/(?:[a-z][a-z0-9+.-]*):\/\/[^\s"'<>]+/gi, '[REDACTED_URL]')
    .replace(/\b(?:proxy-)?authorization\s*[:=]\s*bearer\s+\S+/gi, '[REDACTED_CREDENTIAL]')
    .replace(/\bbearer\s+\S+/gi, 'Bearer [REDACTED_CREDENTIAL]')
    .replace(/(?:password|secret|token|api[_-]?key|private[_-]?key|DATABASE_URL|RPC_URL|BEARER|AUTHORIZATION)\s*[=:]\s*["']?[^\s"',;<>]+/gi, '[REDACTED_CREDENTIAL]')
    .replace(/\b(?:0x)?[0-9a-fA-F]{64}\b/g, '[REDACTED_SECRET]');

  return { name: error.name, code, message };
}

export function formatRoleLookupError(error: unknown): {
  name: string;
  code: string | undefined;
  message: string;
} {
  if (!(error instanceof Error)) {
    return { name: 'UnknownError', code: undefined, message: 'role lookup unavailable' };
  }

  const rawCode = 'code' in error && error.code !== undefined ? String(error.code) : undefined;
  const allowedCodes = new Set([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
    'ECONNREFUSED',
    'ECONNRESET',
    'CALL_EXCEPTION',
    'NETWORK_ERROR',
    'SERVER_ERROR',
    'TIMEOUT',
    '42P01',
    '42703',
  ]);
  const code = rawCode && allowedCodes.has(rawCode) ? rawCode : undefined;

  let name = 'Error';
  if (error.name === 'TypeError') name = 'TypeError';
  else if (error.name === 'TimeoutError') name = 'TimeoutError';

  return {
    name,
    code,
    message: code && ['42P01', '42703'].includes(code)
      ? 'database role lookup failed'
      : code
        ? 'role lookup network or contract failure'
        : 'role lookup unavailable',
  };
}

export function formatSessionStorageError(error: unknown): {
  name: string;
  code: string | undefined;
} {
  const allowedCodes = new Set([
    '08000', '08001', '08003', '08004', '08006', '08007', '08P01',
    '28P01', '3D000', '42501', '42P01', '42703', '23505', '57014',
    'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET',
  ]);
  const rawCode = safeReadProperty(error, 'code');
  const code = typeof rawCode === 'string' && allowedCodes.has(rawCode)
    ? rawCode
    : undefined;
  const name = error instanceof Error && error.name === 'TypeError'
    ? 'TypeError'
    : error instanceof Error ? 'DatabaseError' : 'UnknownError';
  return { name, code };
}

export async function startServer(port = PORT, host = HOST): Promise<Server> {
  const startupPool = pool;
  if (startupPool) {
    await applyBackendMigrations(startupPool, path.join(__dirname, 'migrations'));
    void reconcilePendingPropertyTransactionsOnStartup();
    let syncBudgetPauseLogged = false;
    const synchronizePropertyEvents = () => {
      void reconcilePropertyEventsOnStartup().then(() => {
        syncBudgetPauseLogged = false;
      }).catch((error: unknown) => {
        if (
          error instanceof RpcQuotaLimitError
          && error.limit === 'synchronization-paused'
        ) {
          if (!syncBudgetPauseLogged) {
            console.warn('property event synchronization paused by monthly RPC budget');
            syncBudgetPauseLogged = true;
          }
          return;
        }
        syncBudgetPauseLogged = false;
        console.error('property event synchronization failed', formatPropertySyncError(error));
        console.error('property event synchronization failed; block progress was not advanced');
      });
    };
    synchronizePropertyEvents();
    setInterval(synchronizePropertyEvents, 60_000).unref();
    const reconcileDocuments = () => {
      void reconcileDocumentStorage().catch(() => {
        console.error('document storage reconciliation failed; cleanup will retry later');
      });
    };
    reconcileDocuments();
    setInterval(reconcileDocuments, 6 * 60 * 60 * 1000).unref();
  }
  setInterval(() => {
    void cleanupExpiredSessions();
  }, 60 * 60 * 1000).unref();

  return runStartupStage(
    'http.listener.start',
    () => new Promise((resolve, reject) => {
      const server = app.listen(port, host, () => {
        server.removeListener('error', reject);
        const protocol = NODE_ENV === 'production' ? 'https' : 'http';
        console.log(`property-proof-backend listening on ${protocol}://${host}:${port}`);
        resolve(server);
      });
      server.once('error', reject);
    }),
  );
}

if (require.main === module) {
  void startServer().catch(handleStartupFailure);
}
