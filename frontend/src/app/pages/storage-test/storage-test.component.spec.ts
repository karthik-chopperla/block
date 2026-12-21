import { ComponentFixture, TestBed } from '@angular/core/testing';
import { StorageTestComponent } from './storage-test.component';
import { FileService, UploadResult } from '../../services/file.service';

describe('StorageTestComponent', () => {
  let fixture: ComponentFixture<StorageTestComponent>;
  let component: StorageTestComponent;
  let uploadSpy: jasmine.Spy;

  beforeEach(async () => {
    uploadSpy = jasmine.createSpy('upload').and.resolveTo({
      filename: 'test',
      documentId: 'document-test-id',
      originalName: 'test.pdf',
      size: 1,
      mimeType: 'application/pdf',
      hash: '0xtest',
      url: '/api/documents/document-test-id',
    } satisfies UploadResult);
    await TestBed.configureTestingModule({
      imports: [StorageTestComponent],
      providers: [{ provide: FileService, useValue: { upload: uploadSpy } }],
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
    expect(component.contentHash()).toBe('0xtest');
  });
});
