import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'stream';
import { PDFDocument } from 'pdf-lib';
import {
  ComposerS3Binding,
  createS3DocumentObjectStore,
  formatObjectStoreError,
  ObjectCleanupFailure,
  PrivateDocumentObjectStore,
  StoredDocumentObject,
  uploadAndPersistDocument,
} from '../document-object-store';
import {
  hasValidPdfStructure,
  isValidPdf,
  sha256Document,
  validatePdfUpload,
  verifyDocumentBytes,
} from '../document-lifecycle';

function fakeStore() {
  const objects = new Map<string, Buffer>();
  const deleted: string[] = [];
  const storeObjects = new Map<string, Date>();
  const store: PrivateDocumentObjectStore = {
    async put(key, body) {
      objects.set(key, Buffer.from(body));
      storeObjects.set(key, new Date());
    },
    async get(key) {
      const body = objects.get(key);
      return body ? Readable.from([body]) : null;
    },
    async delete(key) {
      deleted.push(key);
      objects.delete(key);
      storeObjects.delete(key);
    },
    async checkAvailability() {},
    async list(prefix) {
      const entries: StoredDocumentObject[] = [...storeObjects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, lastModified]) => ({ key, lastModified }));
      return { objects: entries, continuationToken: null };
    },
  };
  return { store, objects, deleted };
}

test('upload stores the PDF before persisting metadata', async () => {
  const { store, objects } = fakeStore();
  const pdf = Buffer.from('%PDF-1.7\nprivate test');
  let persisted = false;

  await uploadAndPersistDocument(store, 'documents/opaque-id.pdf', pdf, async () => {
    persisted = true;
  });

  assert.deepEqual(objects.get('documents/opaque-id.pdf'), pdf);
  assert.equal(persisted, true);
});

test('metadata persistence failure deletes the uploaded object', async () => {
  const { store, objects, deleted } = fakeStore();
  const pdf = Buffer.from('%PDF-1.7\nprivate test');

  await assert.rejects(
    uploadAndPersistDocument(store, 'documents/opaque-id.pdf', pdf, async () => {
      throw new Error('metadata write failed');
    }),
    /metadata write failed/,
  );

  assert.equal(objects.has('documents/opaque-id.pdf'), false);
  assert.deepEqual(deleted, ['documents/opaque-id.pdf']);
});

test('cleanup failure is surfaced when metadata persistence fails', async () => {
  const { store } = fakeStore();
  store.delete = async () => {
    throw new Error('object delete failed');
  };

  await assert.rejects(
    uploadAndPersistDocument(store, 'documents/opaque-id.pdf', Buffer.from('%PDF-'), async () => {
      throw new Error('metadata write failed');
    }),
    ObjectCleanupFailure,
  );
});

test('S3 adapter fails closed when Composer storage binding is missing', () => {
  assert.throws(
    () => createS3DocumentObjectStore(undefined),
    /Composer S3 storage binding is required/,
  );
});

test('S3 adapter rejects non-HTTPS bindings', () => {
  const binding: ComposerS3Binding = {
    url: 'http://object-store.invalid',
    bucket: 'private-documents',
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
  };
  assert.throws(
    () => createS3DocumentObjectStore(binding),
    /HTTPS is required for object storage/,
  );
});

test('S3 adapter uses private PutObject, GetObject, DeleteObject, and paginated listing', async () => {
  const commands: Array<{ kind: string; input: Record<string, unknown> }> = [];
  const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
  class FakeClient {
    constructor(_config: unknown) {}
    async send(command: { kind: string; input: Record<string, unknown> }): Promise<unknown> {
      commands.push(command);
      if (command.kind === 'get') return { Body: Readable.from([pdf]) };
      if (command.kind === 'head') return {};
      if (command.kind === 'list') {
        return {
          Contents: [{ Key: 'documents/example.pdf', LastModified: new Date('2026-01-01T00:00:00Z') }],
          IsTruncated: true,
          NextContinuationToken: 'next-page',
        };
      }
      return {};
    }
  }
  class FakeCommand {
    constructor(
      readonly kind: string,
      readonly input: Record<string, unknown>,
    ) {}
  }
  const binding: ComposerS3Binding = {
    url: 'https://objects.example.test',
    bucket: 'private-documents',
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
  };
  const store = createS3DocumentObjectStore(binding, {
    S3Client: FakeClient as never,
    PutObjectCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) { super('put', input); }
    } as never,
    GetObjectCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) { super('get', input); }
    } as never,
    DeleteObjectCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) { super('delete', input); }
    } as never,
    HeadBucketCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) { super('head', input); }
    } as never,
    ListObjectsV2Command: class extends FakeCommand {
      constructor(input: Record<string, unknown>) { super('list', input); }
    } as never,
  });

  await store.put('documents/example.pdf', pdf, 'application/pdf');
  await store.checkAvailability(100);
  const fetched = await store.get('documents/example.pdf');
  assert.ok(fetched);
  const fetchedChunks: Buffer[] = [];
  for await (const chunk of fetched) {
    fetchedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  assert.deepEqual(Buffer.concat(fetchedChunks), pdf);
  const page = await store.list('documents/', 'previous-page', 1, 'documents/previous.pdf');
  assert.equal(page.objects[0].key, 'documents/example.pdf');
  assert.equal(page.continuationToken, 'next-page');
  await store.delete('documents/example.pdf');

  assert.deepEqual(commands.map((command) => command.kind), ['put', 'head', 'get', 'list', 'delete']);
  assert.equal(commands[0].input.Bucket, binding.bucket);
  assert.equal(commands[1].input.Bucket, binding.bucket);
  assert.equal(commands[0].input.ContentType, 'application/pdf');
  assert.equal(commands[3].input.ContinuationToken, 'previous-page');
  assert.equal(commands[3].input.StartAfter, 'documents/previous.pdf');
});

test('S3 readiness check aborts a hanging request at its configured timeout', async () => {
  let observedSignal: AbortSignal | undefined;
  class HangingClient {
    constructor(_config: unknown) {}
    async send(_command: object, options?: { abortSignal?: AbortSignal }): Promise<unknown> {
      observedSignal = options?.abortSignal;
      return new Promise((_resolve, reject) => {
        observedSignal?.addEventListener('abort', () => reject(new Error('request aborted')), {
          once: true,
        });
      });
    }
  }
  class FakeCommand {
    constructor(_input: Record<string, unknown>) {}
  }
  const store = createS3DocumentObjectStore({
    url: 'https://objects.example.test',
    bucket: 'private-documents',
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
  }, {
    S3Client: HangingClient as never,
    PutObjectCommand: FakeCommand as never,
    GetObjectCommand: FakeCommand as never,
    DeleteObjectCommand: FakeCommand as never,
    HeadBucketCommand: FakeCommand as never,
    ListObjectsV2Command: FakeCommand as never,
  });

  await assert.rejects(
    store.checkAvailability(10),
    (error: unknown) => {
      assert.match(error instanceof Error ? error.message : '', /availability check timed out/);
      assert.deepEqual(formatObjectStoreError(error), { category: 'timeout' });
      return true;
    },
  );
  assert.equal(observedSignal?.aborted, true);
});

test('Object Store readiness errors expose safe categories but not provider details', async () => {
  class FailingClient {
    constructor(_config: unknown) {}
    async send(): Promise<unknown> {
      throw Object.assign(
        new Error([
          'Authorization: Bearer bearer-secret',
          'https://storage.example.test/bucket?signature=signed-secret',
          'access-key-secret',
        ].join(' ')),
        {
          name: 'AccessDenied',
          code: 'AccessDenied',
          $metadata: { httpStatusCode: 403 },
        },
      );
    }
  }
  class FakeCommand {
    constructor(_input: Record<string, unknown>) {}
  }
  const store = createS3DocumentObjectStore({
    url: 'https://objects.example.test',
    bucket: 'private-documents',
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
  }, {
    S3Client: FailingClient as never,
    PutObjectCommand: FakeCommand as never,
    GetObjectCommand: FakeCommand as never,
    DeleteObjectCommand: FakeCommand as never,
    HeadBucketCommand: FakeCommand as never,
    ListObjectsV2Command: FakeCommand as never,
  });

  await assert.rejects(
    store.checkAvailability(100),
    (error: unknown) => {
      const diagnostic = formatObjectStoreError(error);
      assert.deepEqual(diagnostic, {
        category: 'access_denied',
        httpStatusCode: 403,
        providerCode: 'AccessDenied',
      });
      assert.doesNotMatch(
        JSON.stringify(diagnostic),
        /bearer-secret|signed-secret|access-key-secret|storage\.example\.test/i,
      );
      return true;
    },
  );
});

test('Object Store readiness classifies connectivity, endpoint, and unknown errors safely', () => {
  assert.deepEqual(
    formatObjectStoreError(Object.assign(new Error('private connection detail'), {
      code: 'ECONNRESET',
    })),
    { category: 'connectivity' },
  );
  assert.deepEqual(
    formatObjectStoreError(Object.assign(new Error('private endpoint detail'), {
      name: 'PermanentRedirect',
      $metadata: { httpStatusCode: 301 },
    })),
    {
      category: 'endpoint_or_region',
      httpStatusCode: 301,
      providerCode: 'PermanentRedirect',
    },
  );
  assert.deepEqual(
    formatObjectStoreError(Object.assign(new Error('private bucket detail'), {
      name: 'NoSuchBucket',
      $metadata: { httpStatusCode: 404 },
    })),
    {
      category: 'bucket_not_found_or_hidden',
      httpStatusCode: 404,
      providerCode: 'NoSuchBucket',
    },
  );
  assert.deepEqual(
    formatObjectStoreError(Object.assign(new Error('private API detail'), {
      name: 'NotImplemented',
    })),
    { category: 'unsupported_operation' },
  );
  assert.deepEqual(
    formatObjectStoreError(new Error('private provider response')),
    { category: 'unknown' },
  );
});

test('Object Store diagnostics classify allow-listed S3 HTTP 400 error codes safely', () => {
  const cases = [
    ['InvalidRequest', 'malformed_request'],
    ['InvalidBucketName', 'bucket_invalid'],
    ['AuthorizationHeaderMalformed', 'endpoint_or_region'],
    ['NotImplemented', 'unsupported_operation'],
  ] as const;

  for (const [providerCode, category] of cases) {
    assert.deepEqual(
      formatObjectStoreError(Object.assign(new Error('private response body'), {
        name: providerCode,
        $metadata: {
          httpStatusCode: 400,
          requestId: 'request-123:abc',
          extendedRequestId: 'Abc+/123=',
        },
      })),
      {
        category,
        httpStatusCode: 400,
        providerCode,
        requestId: 'request-123:abc',
        extendedRequestId: 'Abc+/123=',
      },
    );
  }

  const genericBadRequest = formatObjectStoreError(Object.assign(
    new Error('must not be logged'),
    {
      name: '400',
      $metadata: {
        httpStatusCode: 400,
        requestId: 'request-456',
        extendedRequestId: 'unsafe value with spaces',
      },
    },
  ));
  assert.deepEqual(genericBadRequest, {
    category: 'unknown',
    httpStatusCode: 400,
    requestId: 'request-456',
  });
  assert.doesNotMatch(JSON.stringify(genericBadRequest), /must not be logged|unsafe value/);
});

test('PDF validation parses structure and retrieved-byte integrity rejects mismatches', async () => {
  const document = await PDFDocument.create();
  document.addPage();
  const pdf = Buffer.from(await document.save());
  const hash = sha256Document(pdf);
  assert.equal(validatePdfUpload(pdf, 'application/pdf'), null);
  assert.equal(validatePdfUpload(pdf, 'text/plain'), 'invalid_mime');
  assert.equal(isValidPdf(Buffer.from('%PDF-1.7\nmalformed')), false);
  assert.equal(verifyDocumentBytes(pdf, hash, pdf.length).valid, true);
  assert.equal(verifyDocumentBytes(Buffer.concat([pdf, Buffer.from('tampered')]), hash, pdf.length).valid, false);
  assert.equal(await hasValidPdfStructure(pdf), true);

  const envelopeOnly = Buffer.from('%PDF-1.7\nnot a PDF object structure\n%%EOF\n');
  assert.equal(validatePdfUpload(envelopeOnly, 'application/pdf'), null);
  assert.equal(await hasValidPdfStructure(envelopeOnly), false);
  assert.equal(await hasValidPdfStructure(pdf.subarray(0, pdf.length - 16)), false);
});
