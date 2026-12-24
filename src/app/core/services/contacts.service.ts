import { Injectable } from '@angular/core';

export interface SdcContact {
  id?: string;
  usuario: string;
  nombre: string;
  cargo?: string;
  correo?: string;
  sistema?: string;
  mac?: string;
  uuid?: string;
  perfil_grupo?: string;
  perfil_desc?: string;
  favorite?: boolean;
  last_activity?: string;
  online?: boolean;
  source?: string;
}

@Injectable({ providedIn: 'root' })
export class ContactsService {
  private canonicalKey(hash: string, user: string) {
    return `sdc_contacts_v2_${hash || 'default'}_${(user || 'default').toLowerCase()}`;
  }

  private legacyKeys(hash: string, user: string, connId?: any): string[] {
    const keys = [`sdc_contacts_${hash || 'default'}`];
    if (connId != null) keys.push(`sdc_contacts_${connId}_${(user || '').toLowerCase()}`);
    return keys;
  }

  getAll(hash: string, user: string, connId?: any): SdcContact[] {
    const key = this.canonicalKey(hash, user);
    let list = this.read(key);
    if (!list.length) {
      const merged = new Map<string, SdcContact>();
      for (const k of this.legacyKeys(hash, user, connId)) {
        for (const c of this.read(k)) {
          const id = (c.usuario || c.correo || c.nombre || '').toLowerCase();
          if (!id) continue;
          merged.set(id, { ...merged.get(id), ...c, usuario: (c.usuario || '').toLowerCase() });
        }
      }
      list = Array.from(merged.values());
      if (list.length) this.write(key, list);
    }
    return list.sort((a,b)=> (b.favorite?1:0)-(a.favorite?1:0) || (a.nombre||'').localeCompare(b.nombre||''));
  }

  save(hash: string, user: string, contacts: SdcContact[], connId?: any) {
    this.write(this.canonicalKey(hash, user), contacts);
  }

  upsert(hash: string, user: string, contact: SdcContact, connId?: any): SdcContact[] {
    const list = this.getAll(hash, user, connId);
    const id = (contact.usuario || contact.correo || '').toLowerCase();
    const i = list.findIndex(c => (c.usuario||c.correo||'').toLowerCase() === id);
    if (i >= 0) list[i] = { ...list[i], ...contact }; else list.push(contact);
    this.save(hash, user, list, connId);
    return list;
  }

  toggleFavorite(hash: string, user: string, usuario: string, connId?: any) {
    const list = this.getAll(hash, user, connId);
    const c = list.find(x => (x.usuario||'').toLowerCase() === (usuario||'').toLowerCase());
    if (c) { c.favorite = !c.favorite; this.save(hash, user, list, connId); }
    return list;
  }

  search(hash: string, user: string, q: string, connId?: any): SdcContact[] {
    const term = (q||'').toLowerCase().trim();
    const list = this.getAll(hash, user, connId);
    if (!term) return list;
    return list.filter(c => [c.nombre,c.usuario,c.correo,c.cargo,c.perfil_desc,c.perfil_grupo].some(v => (v||'').toLowerCase().includes(term)));
  }

  resolve(hash: string, user: string, loginOrMail: string, connId?: any): SdcContact | undefined {
    const key = (loginOrMail||'').toLowerCase();
    return this.getAll(hash, user, connId).find(c => (c.usuario||'').toLowerCase() === key || (c.correo||'').toLowerCase() === key || key.startsWith((c.usuario||'').toLowerCase()+'@'));
  }

  presenceMap: Record<string, {online:boolean; last?:string}> = {};
  markPresence(usuario: string, online: boolean) {
    const k = (usuario||'').toLowerCase(); if (!k) return;
    this.presenceMap[k] = { online, last: new Date().toISOString() };
  }
  isOnline(usuario: string) { return !!this.presenceMap[(usuario||'').toLowerCase()]?.online; }

  private read(key: string): SdcContact[] {
    try { const v = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
  }
  private write(key: string, v: SdcContact[]) { localStorage.setItem(key, JSON.stringify(v)); }
}
