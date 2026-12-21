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
  send(command: object): Promise<unknown>;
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
