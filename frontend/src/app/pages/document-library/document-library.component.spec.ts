import { ComponentFixture, TestBed } from '@angular/core/testing';
import { AuthService } from '../../services/auth.service';
import { FileService } from '../../services/file.service';
import { DocumentLibraryComponent } from './document-library.component';

describe('DocumentLibraryComponent', () => {
  let fixture: ComponentFixture<DocumentLibraryComponent>;
  let files: jasmine.SpyObj<FileService>;

  beforeEach(async () => {
    files = jasmine.createSpyObj<FileService>('FileService', [
      'listDocuments',
      'upload',
      'verifyIntegrity',
      'view',
      'download',
      'archive',
      'history',
      'reconcileStorage',
    ]);
    files.listDocuments.and.resolveTo({ documents: [], total: 0, limit: 20, offset: 0 });
    await TestBed.configureTestingModule({
      imports: [DocumentLibraryComponent],
      providers: [
        { provide: FileService, useValue: files },
        {
          provide: AuthService,
          useValue: {
            isAdmin: () => false,
            address: () => '0x0000000000000000000000000000000000000001',
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(DocumentLibraryComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  it('shows a real upload failure and does not report success', async () => {
    files.upload.and.rejectWith(new Error('Upload failed: 503 storage unavailable'));
    fixture.componentInstance.selectedFile.set(
      new File(['%PDF-1.7\n%%EOF\n'], 'record.pdf', { type: 'application/pdf' }),
    );

    await fixture.componentInstance.upload();

    expect(fixture.componentInstance.error()).toBe('Upload failed: 503 storage unavailable');
    expect(fixture.componentInstance.message()).toBeNull();
  });
});
