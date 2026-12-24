import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';

@Injectable({ providedIn: 'root' })
export class MailAuditService {
  async record(action: string, opts: { guid?: string|null; userLogin: string; connectionHash?: string|null; details?: any }) {
    try {
      return await invoke('record_mail_audit', {
        guid: opts.guid || null,
        action,
        userLogin: (opts.userLogin || 'default').toLowerCase(),
        connectionHash: opts.connectionHash || null,
        detailsJson: opts.details ? JSON.stringify(opts.details) : null,
      });
    } catch { return null; }
  }

  async list(opts: { guid?: string|null; userLogin: string; limit?: number; before?: string|null }): Promise<any[]> {
    try {
      return await invoke('list_mail_audit', {
        guid: opts.guid || null,
        userLogin: (opts.userLogin || 'default').toLowerCase(),
        limit: opts.limit ?? 200,
        before: opts.before || null,
      });
    } catch { return []; }
  }

  async purge(before: string): Promise<number> {
    try { return await invoke('purge_mail_audit', { before }); } catch { return 0; }
  }
}
