import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';

@Injectable({ providedIn: 'root' })
export class MailDraftService {
  private localKey = 'sandra_security_draft';

  async save(userLogin: string, connectionHash: string, subject: string, payload: any, editorMode: string) {
    const now = new Date().toISOString();
    const full = { ...payload, updatedAt: now, editorMode, subject };
    localStorage.setItem(this.localKey, JSON.stringify(full));
    try {
      await invoke('save_mail_draft', {
        userLogin: (userLogin || 'default').toLowerCase(),
        connectionHash: connectionHash || '',
        subject: subject || '',
        payloadJson: JSON.stringify(full),
        editorMode: editorMode || 'html',
      });
    } catch { /* localStorage queda como respaldo */ }
  }

  loadLocal(): any | null {
    try { const raw = localStorage.getItem(this.localKey); return raw ? JSON.parse(raw) : null; } catch { return null; }
  }

  async list(userLogin: string, connectionHash: string): Promise<any[]> {
    try { return await invoke('list_mail_drafts', { userLogin: (userLogin||'default').toLowerCase(), connectionHash: connectionHash || '' }); }
    catch { return []; }
  }

  async clear(userLogin: string, connectionHash: string, subject: string) {
    localStorage.removeItem(this.localKey);
    // borrado por id no disponible aquí; el autosave siguiente sobreescribe por UNIQUE
  }

  clearLocal() { localStorage.removeItem(this.localKey); }
}
