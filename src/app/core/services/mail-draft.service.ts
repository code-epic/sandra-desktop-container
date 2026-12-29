import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';

@Injectable({ providedIn: 'root' })
export class MailDraftService {
  private localKey = 'sandra_security_draft';

  /**
   * Guarda borrador de forma resiliente en localStorage (si cabe) y siempre en SQLite cifrado local.
   * Previene QuotaExceededError cuando el documento incluye imágenes Base64 de alta resolución.
   */
  writeLocalSafe(payload: any): boolean {
    try {
      const serialized = JSON.stringify(payload);
      // Evitar desbordar cuota típica de 5MB en WebView
      if (serialized.length > 3_800_000) {
        const pointer = {
          __sqliteDeferred: true,
          subject: payload?.newMessage?.sid || payload?.subject || '',
          editorMode: payload?.editorMode || 'html',
          updatedAt: new Date().toISOString(),
        };
        localStorage.setItem(this.localKey, JSON.stringify(pointer));
        return false;
      }
      localStorage.setItem(this.localKey, serialized);
      return true;
    } catch {
      try {
        localStorage.setItem(
          this.localKey,
          JSON.stringify({
            __sqliteDeferred: true,
            subject: payload?.newMessage?.sid || '',
            updatedAt: new Date().toISOString(),
          })
        );
      } catch { /* ignore */ }
      return false;
    }
  }

  async save(userLogin: string, connectionHash: string, subject: string, payload: any, editorMode: string) {
    const now = new Date().toISOString();
    const full = { ...payload, updatedAt: now, editorMode, subject };
    this.writeLocalSafe(full);
    try {
      await invoke('save_mail_draft', {
        userLogin: (userLogin || 'default').toLowerCase(),
        connectionHash: connectionHash || '',
        subject: subject || '',
        payloadJson: JSON.stringify(full),
        editorMode: editorMode || 'html',
      });
    } catch {
      /* localStorage o sesión en memoria queda como respaldo */
    }
  }

  loadLocal(): any | null {
    try {
      const raw = localStorage.getItem(this.localKey);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  async loadLatestFromSqlite(userLogin: string, connectionHash: string): Promise<any | null> {
    try {
      const rows = await this.list(userLogin, connectionHash);
      if (!Array.isArray(rows) || rows.length === 0) return null;
      const top = rows[0];
      const jsonStr = top?.payload_json || top?.payloadJson;
      return typeof jsonStr === 'string' ? JSON.parse(jsonStr) : null;
    } catch {
      return null;
    }
  }

  async list(userLogin: string, connectionHash: string): Promise<any[]> {
    try {
      return await invoke('list_mail_drafts', {
        userLogin: (userLogin || 'default').toLowerCase(),
        connectionHash: connectionHash || '',
      });
    } catch {
      return [];
    }
  }

  async clear(_userLogin: string, _connectionHash: string, _subject: string) {
    localStorage.removeItem(this.localKey);
  }

  clearLocal() {
    localStorage.removeItem(this.localKey);
  }
}
