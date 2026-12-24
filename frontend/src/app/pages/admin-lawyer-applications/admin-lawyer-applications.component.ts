import { Component, OnInit, inject, signal } from '@angular/core';
import { UpperCasePipe } from '@angular/common';
import { ContractService } from '../../services/contract.service';
import {
  LawyerApplicationDecision,
  LawyerApplication,
  LawyerApplicationService,
} from '../../services/lawyer-application.service';

@Component({
  selector: 'app-admin-lawyer-applications',
  standalone: true,
  imports: [UpperCasePipe],
  templateUrl: './admin-lawyer-applications.component.html',
  styleUrl: './admin-lawyer-applications.component.scss',
})
export class AdminLawyerApplicationsComponent implements OnInit {
  private lawyerApps = inject(LawyerApplicationService);
  private contract = inject(ContractService);

  apps = signal<LawyerApplication[]>([]);
  busy = signal(true);
  error = signal<string | null>(null);
  workingId = signal<string | null>(null);
  expandedHistoryId = signal<string | null>(null);
  decisionHistory = signal<Record<string, LawyerApplicationDecision[]>>({});
  historyErrors = signal<Record<string, string>>({});
  historyLoadingId = signal<string | null>(null);
  pendingApprovalSyncId = signal<string | null>(null);
  pendingRevocationSyncId = signal<string | null>(null);

  async ngOnInit(): Promise<void> {
    await this.load();
  }

  private async load() {
    this.busy.set(true);
    try {
      const apps = await this.lawyerApps.list();
      this.apps.set(apps.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt)));
    } catch (e: any) {
      this.error.set(e?.message ?? 'Failed to load applications.');
    } finally {
      this.busy.set(false);
    }
  }

  async approve(app: LawyerApplication) {
    this.error.set(null);
    this.workingId.set(app.id);
    let confirmedTransactionHash: string | null = null;
    try {
      confirmedTransactionHash = await this.contract.grantLawyerRole(app.walletAddress);
      await this.lawyerApps.markApproved(app.id);
      this.pendingApprovalSyncId.set(null);
      await this.load();
    } catch (e: any) {
      if (confirmedTransactionHash) {
        this.pendingApprovalSyncId.set(app.id);
        this.error.set(
          `Role grant confirmed in ${confirmedTransactionHash}, but the application record was not updated. Retry the status sync.`,
        );
      } else {
        this.error.set(e?.shortMessage ?? e?.message ?? 'Approval failed.');
      }
    } finally {
      this.workingId.set(null);
    }
  }

  async syncApproval(app: LawyerApplication): Promise<void> {
    this.error.set(null);
    this.workingId.set(app.id);
    try {
      await this.lawyerApps.markApproved(app.id);
      this.pendingApprovalSyncId.set(null);
      await this.load();
    } catch (e: any) {
      this.error.set(e?.message ?? 'Could not synchronize the confirmed lawyer role.');
    } finally {
      this.workingId.set(null);
    }
  }

  async reject(app: LawyerApplication) {
    const reason = window.prompt('Reason for rejection?', 'Insufficient verification') ?? '';
    if (!reason) return;
    this.workingId.set(app.id);
    try {
      await this.lawyerApps.markRejected(app.id, reason);
      await this.load();
    } catch (e: any) {
      this.error.set(e?.message ?? 'Rejection failed.');
    } finally {
      this.workingId.set(null);
    }
  }

  async revoke(app: LawyerApplication): Promise<void> {
    if (!window.confirm(`Revoke lawyer submission access for ${app.fullName}?`)) return;
    this.error.set(null);
    this.workingId.set(app.id);
    let confirmedTransactionHash: string | null = null;
    try {
      confirmedTransactionHash = await this.contract.revokeLawyerRole(app.walletAddress);
      await this.lawyerApps.markRevoked(app.id);
      this.pendingRevocationSyncId.set(null);
      await this.load();
    } catch (e: any) {
      if (confirmedTransactionHash) {
        this.pendingRevocationSyncId.set(app.id);
        this.error.set(
          `Role revocation confirmed in ${confirmedTransactionHash}, but the application record was not updated. Retry the status sync.`,
        );
      } else {
        this.error.set(e?.shortMessage ?? e?.message ?? 'Role revocation failed.');
      }
    } finally {
      this.workingId.set(null);
    }
  }

  async syncRevocation(app: LawyerApplication): Promise<void> {
    this.error.set(null);
    this.workingId.set(app.id);
    try {
      await this.lawyerApps.markRevoked(app.id);
      this.pendingRevocationSyncId.set(null);
      await this.load();
    } catch (e: any) {
      this.error.set(e?.message ?? 'Could not synchronize the confirmed role revocation.');
    } finally {
      this.workingId.set(null);
    }
  }

  async toggleHistory(app: LawyerApplication): Promise<void> {
    if (this.expandedHistoryId() === app.id) {
      this.expandedHistoryId.set(null);
      return;
    }
    this.expandedHistoryId.set(app.id);
    if (Object.prototype.hasOwnProperty.call(this.decisionHistory(), app.id)) return;
    this.historyLoadingId.set(app.id);
    try {
      const history = await this.lawyerApps.history(app.id);
      this.decisionHistory.update((current) => ({ ...current, [app.id]: history }));
    } catch (e: any) {
      this.historyErrors.update((current) => ({
        ...current,
        [app.id]: e?.message ?? 'Decision history is unavailable.',
      }));
    } finally {
      this.historyLoadingId.set(null);
    }
  }

  formatDate(iso: string): string {
    return new Date(iso).toLocaleString();
  }
}
