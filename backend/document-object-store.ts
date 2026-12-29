import { Readable } from 'stream';

export interface ComposerS3Binding {
  url: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface PrivateDocumentObjectStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Readable | null>;
  delete(key: string): Promise<void>;
  checkAvailability(timeoutMs?: number): Promise<void>;
  list(
    prefix: string,
    continuationToken?: string,
    maxKeys?: number,
    startAfter?: string,
  ): Promise<{ objects: StoredDocumentObject[]; continuationToken: string | null }>;
}

export interface StoredDocumentObject {
  key: string;
  lastModified: Date | null;
}

export type ObjectStoreFailureCategory =
  | 'access_denied'
  | 'authentication'
  | 'bucket_not_found_or_hidden'
  | 'bucket_invalid'
  | 'connectivity'
  | 'credentials_unavailable'
  | 'endpoint_or_region'
  | 'malformed_request'
  | 'service_unavailable'
  | 'timeout'
  | 'unsupported_operation'
  | 'unknown';

export interface ObjectStoreErrorDiagnostic {
  category: ObjectStoreFailureCategory;
  httpStatusCode?: number;
  providerCode?: string;
  requestId?: string;
  extendedRequestId?: string;
}

interface S3ClientConfig {
  region: string;
  endpoint: string;
  forcePathStyle: boolean;
  credentials: {
    accessKeyId: string;
    secretAccessKey: string;
  };
}

interface S3ClientLike {
  send(command: object, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
}

interface AwsS3Sdk {
  S3Client: new (config: S3ClientConfig) => S3ClientLike;
  PutObjectCommand: new (input: {
    Bucket: string;
    Key: string;
    Body: Buffer;
    ContentType: string;
  }) => object;
  GetObjectCommand: new (input: { Bucket: string; Key: string }) => object;
  DeleteObjectCommand: new (input: { Bucket: string; Key: string }) => object;
  ListObjectsV2Command: new (input: {
    Bucket: string;
    Prefix: string;
    ContinuationToken?: string;
    StartAfter?: string;
    MaxKeys: number;
  }) => object;
}

export class ObjectCleanupFailure extends Error {
  constructor(
    readonly metadataError: unknown,
    readonly cleanupError: unknown,
  ) {
    super('Document metadata persistence failed and object cleanup failed');
    this.name = 'ObjectCleanupFailure';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function safeReadProperty(value: unknown, property: string): unknown {
  if (!isRecord(value)) return undefined;
  try {
    return value[property];
  } catch {
    return undefined;
  }
}

const OBJECT_STORE_ERROR_CATEGORIES = new Map<string, ObjectStoreFailureCategory>([
  ['AccessDenied', 'access_denied'],
  ['Forbidden', 'access_denied'],
  ['InvalidAccessKeyId', 'authentication'],
  ['InvalidToken', 'authentication'],
  ['SignatureDoesNotMatch', 'authentication'],
  ['ExpiredToken', 'authentication'],
  ['CredentialsProviderError', 'credentials_unavailable'],
  ['NoSuchBucket', 'bucket_not_found_or_hidden'],
  ['NotFound', 'bucket_not_found_or_hidden'],
  ['InvalidBucketName', 'bucket_invalid'],
  ['InvalidBucket', 'bucket_invalid'],
  ['ENOTFOUND', 'connectivity'],
  ['EAI_AGAIN', 'connectivity'],
  ['ECONNREFUSED', 'connectivity'],
  ['ECONNRESET', 'connectivity'],
  ['NetworkingError', 'connectivity'],
  ['TimeoutError', 'timeout'],
  ['ObjectStoreTimeoutError', 'timeout'],
  ['ETIMEDOUT', 'timeout'],
  ['RequestTimeout', 'timeout'],
  ['PermanentRedirect', 'endpoint_or_region'],
  ['AuthorizationHeaderMalformed', 'endpoint_or_region'],
  ['IncorrectEndpoint', 'endpoint_or_region'],
  ['InvalidRegion', 'endpoint_or_region'],
  ['InvalidEndpoint', 'endpoint_or_region'],
  ['BadRequest', 'malformed_request'],
  ['InvalidArgument', 'malformed_request'],
  ['InvalidRequest', 'malformed_request'],
  ['MalformedXML', 'malformed_request'],
  ['InternalError', 'service_unavailable'],
  ['ServiceUnavailable', 'service_unavailable'],
  ['SlowDown', 'service_unavailable'],
  ['NotImplemented', 'unsupported_operation'],
  ['UnsupportedOperation', 'unsupported_operation'],
]);

function safeRequestId(value: unknown): string | undefined {
  if (
    typeof value !== 'string'
    || value.length < 1
    || value.length > 128
    || !/^[A-Za-z0-9._:-]+$/.test(value)
  ) {
    return undefined;
  }
  return value;
}

function safeExtendedRequestId(value: unknown): string | undefined {
  if (
    typeof value !== 'string'
    || value.length < 1
    || value.length > 256
    || !/^[A-Za-z0-9+/=_-]+$/.test(value)
  ) {
    return undefined;
  }
  return value;
}

export function formatObjectStoreError(error: unknown): ObjectStoreErrorDiagnostic {
  let current = error;
  let httpStatusCode: number | undefined;
  let requestId: string | undefined;
  let extendedRequestId: string | undefined;
  for (let depth = 0; current !== undefined && depth < 4; depth += 1) {
    const metadata = safeReadProperty(current, '$metadata');
    const status = safeReadProperty(metadata, 'httpStatusCode');
    if (
      httpStatusCode === undefined
      && typeof status === 'number'
      && Number.isInteger(status)
      && status >= 100
      && status <= 599
    ) {
      httpStatusCode = status;
    }
    requestId ??= safeRequestId(safeReadProperty(metadata, 'requestId'));
    extendedRequestId ??= safeExtendedRequestId(safeReadProperty(metadata, 'extendedRequestId'));

    for (const property of ['name', 'code', 'Code', 'errno']) {
      const identifier = safeReadProperty(current, property);
      if (typeof identifier !== 'string') continue;
      const category = OBJECT_STORE_ERROR_CATEGORIES.get(identifier);
      if (category) {
        return {
          category,
          ...(httpStatusCode ? { httpStatusCode } : {}),
          ...(httpStatusCode !== undefined && property !== 'errno'
            ? { providerCode: identifier }
            : {}),
          ...(requestId ? { requestId } : {}),
          ...(extendedRequestId ? { extendedRequestId } : {}),
        };
      }
    }
    current = safeReadProperty(current, 'cause');
  }

  const diagnosticMetadata = {
    ...(httpStatusCode ? { httpStatusCode } : {}),
    ...(requestId ? { requestId } : {}),
    ...(extendedRequestId ? { extendedRequestId } : {}),
  };
  if (httpStatusCode === 403) {
    return { category: 'access_denied', ...diagnosticMetadata };
  }
  if (httpStatusCode === 404) {
    return { category: 'bucket_not_found_or_hidden', ...diagnosticMetadata };
  }
  if (httpStatusCode !== undefined && httpStatusCode >= 500) {
    return { category: 'service_unavailable', ...diagnosticMetadata };
  }
  return {
    category: 'unknown',
    ...diagnosticMetadata,
  };
}

function isObjectNotFound(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error.name === 'NoSuchKey' || error.name === 'NotFound') return true;
  const metadata = error.$metadata;
  return isRecord(metadata) && metadata.httpStatusCode === 404;
}

function loadAwsS3Sdk(): AwsS3Sdk {
  return require('@aws-sdk/client-s3') as AwsS3Sdk;
}

export function createS3DocumentObjectStore(
  binding: ComposerS3Binding | undefined,
  sdk?: AwsS3Sdk,
): PrivateDocumentObjectStore {
  if (!binding) throw new Error('Composer S3 storage binding is required');
  if (!binding.url || !binding.bucket || !binding.accessKeyId || !binding.secretAccessKey) {
    throw new Error('Composer S3 storage binding is incomplete');
  }
  let endpoint: URL;
  try {
    endpoint = new URL(binding.url);
  } catch {
    throw new Error('Composer S3 storage endpoint is invalid');
  }
  if (endpoint.protocol !== 'https:') {
    throw new Error('HTTPS is required for object storage');
  }

  const awsSdk = sdk ?? loadAwsS3Sdk();
  const client = new awsSdk.S3Client({
    region: 'auto',
    endpoint: binding.url,
    forcePathStyle: true,
    credentials: {
      accessKeyId: binding.accessKeyId,
      secretAccessKey: binding.secretAccessKey,
    },
  });

  return {
    async put(key, body, contentType) {
      await client.send(new awsSdk.PutObjectCommand({
        Bucket: binding.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }));
    },
    async get(key) {
      let output: unknown;
      try {
        output = await client.send(new awsSdk.GetObjectCommand({
          Bucket: binding.bucket,
          Key: key,
        }));
      } catch (error) {
        if (isObjectNotFound(error)) return null;
        throw error;
      }
      if (!isRecord(output) || output.Body === undefined) {
        throw new Error('Object Store response did not contain a body');
      }
      if (output.Body instanceof Readable) return output.Body;
      if (isRecord(output.Body) && Symbol.asyncIterator in output.Body) {
        return Readable.from(output.Body as AsyncIterable<Uint8Array>);
      }
      throw new Error('Object Store returned an unreadable body');
    },
    async delete(key) {
      await client.send(new awsSdk.DeleteObjectCommand({
        Bucket: binding.bucket,
        Key: key,
      }));
    },
    async checkAvailability(timeoutMs = 2_000) {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10_000) {
        throw new Error('invalid Object Store readiness timeout');
      }
      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          const error = new Error('Object Store availability check timed out');
          error.name = 'ObjectStoreTimeoutError';
          reject(error);
        }, timeoutMs);
      });
      try {
        await Promise.race([
          client.send(
            new awsSdk.ListObjectsV2Command({
              Bucket: binding.bucket,
              Prefix: 'documents/',
              MaxKeys: 1,
            }),
            { abortSignal: controller.signal },
          ),
          timeoutPromise,
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    },
    async list(prefix, continuationToken, maxKeys = 1000, startAfter) {
      if (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > 1000) {
        throw new Error('invalid Object Store list page size');
      }
      const output = await client.send(new awsSdk.ListObjectsV2Command({
        Bucket: binding.bucket,
        Prefix: prefix,
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        ...(startAfter ? { StartAfter: startAfter } : {}),
        MaxKeys: maxKeys,
      }));
      if (!isRecord(output)) throw new Error('Object Store list response was invalid');
      const contents = output.Contents;
      if (contents !== undefined && !Array.isArray(contents)) {
        throw new Error('Object Store list contents were invalid');
      }
      const objects = (contents as unknown[] | undefined ?? []).flatMap((item) => {
        if (!isRecord(item) || typeof item.Key !== 'string') return [];
        const lastModified = item.LastModified instanceof Date
          ? item.LastModified
          : typeof item.LastModified === 'string'
            ? new Date(item.LastModified)
            : null;
        return [{
          key: item.Key,
          lastModified: lastModified && Number.isNaN(lastModified.getTime())
            ? null
            : lastModified,
        }];
      });
      return {
        objects,
        continuationToken: output.IsTruncated === true
          && typeof output.NextContinuationToken === 'string'
          ? output.NextContinuationToken
          : null,
      };
    },
  };
}

export function documentObjectKey(documentId: string): string {
  return `documents/${documentId}.pdf`;
}

export async function uploadAndPersistDocument(
  store: PrivateDocumentObjectStore,
  key: string,
  body: Buffer,
  persistMetadata: () => Promise<void>,
): Promise<void> {
  await store.put(key, body, 'application/pdf');
  try {
    await persistMetadata();
  } catch (metadataError) {
    try {
      await store.delete(key);
    } catch (cleanupError) {
      throw new ObjectCleanupFailure(metadataError, cleanupError);
    }
    throw metadataError;
  }
}
