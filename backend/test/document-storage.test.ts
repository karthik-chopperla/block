import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'stream';
import {
  ComposerS3Binding,
  createS3DocumentObjectStore,
  ObjectCleanupFailure,
  PrivateDocumentObjectStore,
  uploadAndPersistDocument,
} from '../document-object-store';

function fakeStore() {
  const objects = new Map<string, Buffer>();
  const deleted: string[] = [];
  const store: PrivateDocumentObjectStore = {
    async put(key, body) {
      objects.set(key, Buffer.from(body));
    },
    async get(key) {
      const body = objects.get(key);
      return body ? Readable.from([body]) : null;
    },
    async delete(key) {
      deleted.push(key);
      objects.delete(key);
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
