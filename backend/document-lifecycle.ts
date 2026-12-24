import { createHash, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { PDFDocument } from 'pdf-lib';

export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
export const DOCUMENT_CATEGORIES = [
  'property_record',
  'identity',
  'survey',
  'legal_opinion',
  'other',
] as const;

export type DocumentCategory = typeof DOCUMENT_CATEGORIES[number];
export type DocumentLifecycleStatus =
  | 'uploading'
  | 'active'
  | 'archived'
  | 'upload_failed'
  | 'missing'
  | 'integrity_failed';

export interface DocumentIntegrity {
  valid: boolean;
  actualHash: string;
  actualSize: number;
}

export function sha256Document(buffer: Buffer): string {
  return `0x${createHash('sha256').update(buffer).digest('hex')}`;
}

export function isValidPdf(buffer: Buffer): boolean {
  if (buffer.length < 20 || buffer.length > MAX_DOCUMENT_BYTES) return false;
  const header = buffer.subarray(0, 16).toString('ascii');
  if (!/^%PDF-(?:1\.[0-7]|2\.0)/.test(header)) return false;
  const tail = buffer.subarray(Math.max(0, buffer.length - 1024)).toString('latin1');
  return /%%EOF\s*$/.test(tail);
}

export function validatePdfUpload(
  buffer: Buffer,
  mimeType: string,
): 'invalid_mime' | 'invalid_pdf' | 'file_too_large' | null {
  if (mimeType !== 'application/pdf') return 'invalid_mime';
  if (buffer.length > MAX_DOCUMENT_BYTES) return 'file_too_large';
  if (!isValidPdf(buffer)) return 'invalid_pdf';
  return null;
}

export async function hasValidPdfStructure(buffer: Buffer): Promise<boolean> {
  if (!isValidPdf(buffer)) return false;
  try {
    const document = await PDFDocument.load(buffer, {
      ignoreEncryption: false,
      updateMetadata: false,
      throwOnInvalidObject: true,
    });
    const pages = document.getPages();
    return pages.length > 0 && pages.every((page) => {
      const { width, height } = page.getSize();
      return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0;
    });
  } catch {
    return false;
  }
}

export async function readDocumentStream(
  stream: Readable,
  maxBytes = MAX_DOCUMENT_BYTES,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) {
      stream.destroy();
      throw new Error('document exceeds the configured size limit');
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

export function verifyDocumentBytes(
  buffer: Buffer,
  expectedHash: string,
  expectedSize: number,
): DocumentIntegrity {
  const actualHash = sha256Document(buffer);
  const normalizedExpected = expectedHash.toLowerCase();
  const validHash = /^0x[0-9a-f]{64}$/.test(normalizedExpected)
    && timingSafeEqual(Buffer.from(actualHash), Buffer.from(normalizedExpected));
  return {
    valid: validHash && buffer.length === expectedSize && isValidPdf(buffer),
    actualHash,
    actualSize: buffer.length,
  };
}

export function documentArchiveAllowed(input: {
  authorized: boolean;
  activeReview: boolean;
  activeTransaction: boolean;
  onChainReference: boolean;
}): boolean {
  return input.authorized
    && !input.activeReview
    && !input.activeTransaction
    && !input.onChainReference;
}

export function classifyBlockchainDocumentVerification(input: {
  propertyId: string | null;
  localIntegrityVerified: boolean;
  contractAvailable: boolean;
  hashExistsOnChain: boolean;
}): 'not_applicable' | 'unavailable' | 'mismatch' | 'verified' {
  if (!input.propertyId) return 'not_applicable';
  if (!input.contractAvailable) return 'unavailable';
  if (!input.localIntegrityVerified || !input.hashExistsOnChain) return 'mismatch';
  return 'verified';
}
