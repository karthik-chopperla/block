import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  DocumentCategory,
  DocumentIntegrityResult,
  DocumentLifecycleEvent,
  DocumentLifecycleStatus,
  DocumentStorageReconciliation,
  DocumentSummary,
  FileService,
} from '../../services/file.service';
import { AuthService } from '../../services/auth.service';

type DocumentStatusFilter = DocumentLifecycleStatus | 'all';

@Component({
  selector: 'app-document-library',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './document-library.component.html',
  styleUrl: './document-library.component.scss',
})
export class DocumentLibraryComponent implements OnInit {
  private files = inject(FileService);
  protected auth = inject(AuthService);

  readonly limit = 20;
  readonly categories: DocumentCategory[] = [
    'property_record',
    'identity',
    'survey',
    'legal_opinion',
    'other',
  ];
  readonly lifecycleStatuses: DocumentStatusFilter[] = [
    'active',
    'archived',
    'all',
    'uploading',
    'upload_failed',
    'missing',
    'integrity_failed',
  ];

  documents = signal<DocumentSummary[]>([]);
  total = signal(0);
  offset = signal(0);
  loading = signal(false);
  uploading = signal(false);
  error = signal<string | null>(null);
  message = signal<string | null>(null);
  selectedFile = signal<File | null>(null);
  integrity = signal<Record<string, DocumentIntegrityResult>>({});
  histories = signal<Record<string, DocumentLifecycleEvent[]>>({});
  historyErrors = signal<Record<string, string>>({});
  reconciliation = signal<DocumentStorageReconciliation | null>(null);
  reconciling = signal(false);

  search = '';
  uploadPropertyId = '';
  uploadApplicationId = '';
  propertyFilter = '';
  applicationFilter = '';
  category: DocumentCategory = 'other';
  categoryFilter: DocumentCategory | '' = '';
  status: DocumentStatusFilter = 'active';
  uploaderWallet = '';
  archiveReason = '';

  get isAdministrator(): boolean {
    return this.auth.isAdmin();
  }

  async ngOnInit(): Promise<void> {
    await this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const filters = {
        search: this.search.trim() || undefined,
        propertyId: this.propertyFilter.trim() || undefined,
        applicationId: this.applicationFilter.trim() || undefined,
        status: this.status,
        ...(this.categoryFilter ? { category: this.categoryFilter } : {}),
        ...(this.isAdministrator && this.uploaderWallet.trim()
          ? { uploaderWallet: this.uploaderWallet.trim() }
          : {}),
      };
      const result = await this.files.listDocuments(this.limit, this.offset(), filters);
      this.documents.set(result.documents);
      this.total.set(result.total);
    } catch (e: unknown) {
      this.error.set(e instanceof Error ? e.message : 'Document list is unavailable.');
    } finally {
      this.loading.set(false);
    }
  }

  async applyFilters(): Promise<void> {
    this.offset.set(0);
    await this.load();
  }

  async selectFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    this.selectedFile.set(input.files?.[0] ?? null);
    this.error.set(null);
    this.message.set(null);
  }

  async upload(): Promise<void> {
    const file = this.selectedFile();
    this.error.set(null);
    this.message.set(null);
    if (!file) {
      this.error.set('Select a PDF to upload.');
      return;
    }
    if (this.uploadPropertyId.trim() && this.uploadApplicationId.trim()) {
      this.error.set('Choose a property or an application, not both.');
      return;
    }
    this.uploading.set(true);
    try {
      const result = await this.files.upload(
        file,
        this.uploadPropertyId.trim() || undefined,
        this.uploadApplicationId.trim() || undefined,
        this.category,
      );
      this.message.set(
        `Stored privately and byte-verified (SHA-256 ${result.hash}). ` +
        'Blockchain verification remains separate until the property transaction is confirmed.',
      );
      this.selectedFile.set(null);
      this.uploadPropertyId = '';
      this.uploadApplicationId = '';
      await this.load();
    } catch (e: unknown) {
      this.error.set(e instanceof Error ? e.message : 'Document upload failed.');
    } finally {
      this.uploading.set(false);
    }
  }

  async verify(document: DocumentSummary): Promise<void> {
    this.error.set(null);
    this.message.set(null);
    try {
      const result = await this.files.verifyIntegrity(document.id);
      this.integrity.update((current) => ({ ...current, [document.id]: result }));
      const chainMessage = result.blockchainVerification.status === 'verified'
        ? `On-chain revision ${result.blockchainVerification.revisionIndex} matches.`
        : result.blockchainVerification.status === 'not_applicable'
          ? 'No property is associated with this document.'
          : result.blockchainVerification.status === 'mismatch'
            ? 'The property contract does not contain this document hash.'
            : 'Property contract verification is unavailable.';
      this.message.set(`Stored bytes match the SHA-256 metadata. ${chainMessage}`);
    } catch (e: unknown) {
      this.error.set(e instanceof Error ? e.message : 'Document integrity check failed.');
    }
  }

  async preview(document: DocumentSummary): Promise<void> {
    this.error.set(null);
    try {
      await this.files.view(document.id);
    } catch (e: unknown) {
      this.error.set(e instanceof Error ? e.message : 'PDF preview is unavailable.');
    }
  }

  async download(document: DocumentSummary): Promise<void> {
    this.error.set(null);
    try {
      await this.files.download(document.id);
    } catch (e: unknown) {
      this.error.set(e instanceof Error ? e.message : 'PDF download is unavailable.');
    }
  }

  canArchive(document: DocumentSummary): boolean {
    const address = this.auth.address()?.toLowerCase();
    return this.isAdministrator
      || document.uploaderWallet.toLowerCase() === address;
  }

  async archive(document: DocumentSummary): Promise<void> {
    if (!window.confirm('Archive this document? Its private bytes and audit history will be retained.')) {
      return;
    }
    this.error.set(null);
    this.message.set(null);
    try {
      await this.files.archive(document.id, this.archiveReason.trim());
      this.message.set('Document archived. Its bytes and audit history were retained.');
      this.archiveReason = '';
      await this.load();
    } catch (e: unknown) {
      this.error.set(e instanceof Error ? e.message : 'Document could not be archived.');
    }
  }

  async showHistory(document: DocumentSummary): Promise<void> {
    this.historyErrors.update((current) => ({ ...current, [document.id]: '' }));
    try {
      const events = await this.files.history(document.id);
      this.histories.update((current) => ({
        ...current,
        [document.id]: events,
      }));
    } catch (e: unknown) {
      this.historyErrors.update((current) => ({
        ...current,
        [document.id]: e instanceof Error ? e.message : 'Document history is unavailable.',
      }));
    }
  }

  async reconcileStorage(): Promise<void> {
    this.reconciling.set(true);
    this.error.set(null);
    this.reconciliation.set(null);
    try {
      this.reconciliation.set(await this.files.reconcileStorage());
      await this.load();
    } catch (e: unknown) {
      this.error.set(e instanceof Error ? e.message : 'Storage reconciliation failed.');
    } finally {
      this.reconciling.set(false);
    }
  }

  async previousPage(): Promise<void> {
    this.offset.set(Math.max(0, this.offset() - this.limit));
    await this.load();
  }

  async nextPage(): Promise<void> {
    if (this.offset() + this.limit >= this.total()) return;
    this.offset.update((current) => current + this.limit);
    await this.load();
  }

  formatBytes(size: number): string {
    return `${(size / 1024).toFixed(1)} KB`;
  }

  pageEnd(): number {
    return Math.min(this.offset() + this.limit, this.total());
  }

  formatDate(date: string): string {
    return new Date(date).toLocaleString();
  }
}
