import { ComponentFixture, TestBed } from '@angular/core/testing';
import { StorageTestComponent } from './storage-test.component';
import { FileService, UploadResult } from '../../services/file.service';

describe('StorageTestComponent', () => {
  let fixture: ComponentFixture<StorageTestComponent>;
  let component: StorageTestComponent;
  let uploadSpy: jasmine.Spy;
  let downloadSpy: jasmine.Spy;
  let viewSpy: jasmine.Spy;
  let listDocumentsSpy: jasmine.Spy;

  beforeEach(async () => {
    localStorage.clear();
    uploadSpy = jasmine.createSpy('upload').and.resolveTo({
      filename: 'test',
      documentId: 'document-test-id',
      originalName: 'test.pdf',
      size: 1,
      mimeType: 'application/pdf',
      hash: `0x${'0'.repeat(64)}`,
      localIntegrity: 'verified',
      blockchainVerification: 'not_checked',
      category: 'other',
      lifecycleStatus: 'active',
      url: '/api/documents/document-test-id',
    } satisfies UploadResult);
    downloadSpy = jasmine.createSpy('download').and.resolveTo();
    viewSpy = jasmine.createSpy('view').and.resolveTo();
    listDocumentsSpy = jasmine.createSpy('listDocuments').and.resolveTo({
      documents: [],
      total: 0,
      limit: 20,
      offset: 0,
    });
    await TestBed.configureTestingModule({
      imports: [StorageTestComponent],
      providers: [{
        provide: FileService,
        useValue: {
          upload: uploadSpy,
          download: downloadSpy,
          view: viewSpy,
          listDocuments: listDocumentsSpy,
        },
      }],
    }).compileComponents();
    fixture = TestBed.createComponent(StorageTestComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('rejects a non-PDF selection', () => {
    const input = document.createElement('input');
    const file = new File(['not pdf'], 'test.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', { value: [file] });

    component.onFileSelected({ target: input } as unknown as Event);

    expect(component.selectedFile()).toBeNull();
    expect(component.status()).toBe('Select a PDF file.');
  });

  it('uploads selected PDF without property or application arguments', async () => {
    const file = new File(['%PDF-'], 'test.pdf', { type: 'application/pdf' });
    component.onFileSelected({
      target: { files: [file], value: 'test.pdf' } as unknown as HTMLInputElement,
    } as unknown as Event);

    await component.upload();

    expect(uploadSpy).toHaveBeenCalledWith(file);
    expect(component.documentId()).toBe('document-test-id');
    expect(component.contentHash()).toBe(`0x${'0'.repeat(64)}`);
    expect(component.existingDocumentId()).toBe('document-test-id');
    expect(JSON.parse(localStorage.getItem('propertyproof.storage-test.documentIds') ?? '[]'))
      .toContain('document-test-id');
  });

  it('downloads a persisted existing document ID', async () => {
    component.existingDocumentId.set('existing-document-id');

    await component.downloadExisting();

    expect(downloadSpy).toHaveBeenCalledWith('existing-document-id');
  });

  it('maps unauthorized download failures clearly', async () => {
    component.existingDocumentId.set('existing-document-id');
    downloadSpy.and.rejectWith(new Error('Document download failed: 401'));

    await component.downloadExisting();

    expect(component.status()).toContain('Unauthorized');
  });

  it('maps forbidden download failures clearly', async () => {
    component.existingDocumentId.set('existing-document-id');
    downloadSpy.and.rejectWith(new Error('Document download failed: 403'));

    await component.downloadExisting();

    expect(component.status()).toContain('Not authorized');
  });

  it('maps missing and server download failures clearly', async () => {
    component.existingDocumentId.set('existing-document-id');
    downloadSpy.and.rejectWith(new Error('Document download failed: 404'));
    await component.downloadExisting();
    expect(component.status()).toBe('Document not found.');

    downloadSpy.and.rejectWith(new Error('Document download failed: 503'));
    await component.downloadExisting();
    expect(component.status()).toContain('Server error');
  });
});
