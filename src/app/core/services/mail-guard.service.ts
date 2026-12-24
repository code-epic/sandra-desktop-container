import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';

export interface GuardCheck { kind: 'ok'|'warn'|'block'; code: string; message: string; detail?: any; }
export interface GuardReport { ok: boolean; blocks: GuardCheck[]; warnings: GuardCheck[]; checks: GuardCheck[]; meta?: any; }

@Injectable({ providedIn: 'root' })
export class MailGuardService {
  get settings() {
    try {
      const cfg = JSON.parse(localStorage.getItem('sdc_ui_config') || '{}');
      const mg = cfg.mailGuard || {};
      return { headerValidation: mg.headerValidation !== false, threatScan: mg.threatScan !== false };
    } catch { return { headerValidation: true, threatScan: true }; }
  }

  async inspectHeader(path: string): Promise<any> {
    return invoke('inspect_document_header', { path });
  }
  async scanThreats(path: string): Promise<any> {
    return invoke('scan_file_threats', { path, maxBytes: 8 * 1024 * 1024 });
  }
  async sha256(path: string): Promise<string> {
    return invoke('sha256_hash_file', { filePath: path });
  }
  async verifySeal(path: string): Promise<any> {
    return invoke('verify_file_seal', { filePath: path });
  }

  async validateAttachment(path: string, name: string, sizeBytes?: number): Promise<GuardReport> {
    const blocks: GuardCheck[] = []; const warnings: GuardCheck[] = []; const checks: GuardCheck[] = [];
    const s = this.settings;
    const ext = (name.split('.').pop() || '').toLowerCase();

    if (sizeBytes != null) {
      if (sizeBytes > 100 * 1024 * 1024) blocks.push({ kind:'block', code:'SIZE_BLOCK', message:`${name}: supera 100MB (bloqueado)` });
      else if (sizeBytes > 25 * 1024 * 1024) warnings.push({ kind:'warn', code:'SIZE_WARN', message:`${name}: supera 25MB` });
      else checks.push({ kind:'ok', code:'SIZE_OK', message:`${name}: tamaño permitido` });
    }

    if (s.headerValidation) {
      try {
        const h: any = await this.inspectHeader(path);
        if (h.mismatch || h.is_executable) {
          blocks.push({ kind:'block', code:'HEADER_MISMATCH', message:`${name}: cabecera no coincide (${h.detected_type})`, detail:h });
        } else {
          checks.push({ kind:'ok', code:'HEADER_OK', message:`${name}: cabecera ${h.detected_type} coherente` });
        }
        if (h.double_extension) blocks.push({ kind:'block', code:'DOUBLE_EXT', message:`${name}: doble extensión sospechosa`, detail:h });
      } catch (e: any) {
        warnings.push({ kind:'warn', code:'HEADER_ERR', message:`${name}: no se pudo validar cabecera (${String(e)})` });
      }
    }

    // Seal / .sdr
    try {
      const seal: any = await this.verifySeal(path);
      const status = seal?.status || seal?.result || 'NOT_FOUND';
      if (ext === 'sdr' || ext === 'sdrpack') {
        const sigInvalid = status === 'INVALID' || seal?.tampered === true;
        if (sigInvalid) blocks.push({ kind:'block', code:'SDR_SIG', message:`${name}: firma .sdr inválida o alterada`, detail: seal });
        else checks.push({ kind:'ok', code:'SDR_OK', message:`${name}: cifrado seguro Sandra (.sdr)` });
      } else {
        if (status === 'VALID') checks.push({ kind:'ok', code:'SEAL_OK', message:`${name}: sello SDC válido` });
        else if (status === 'INVALID') warnings.push({ kind:'warn', code:'SEAL_INVALID', message:`${name}: sello SDC inválido`, detail: seal });
        else checks.push({ kind:'ok', code:'SEAL_PENDING', message:`${name}: se sellará al transferir`, detail: seal });
      }
    } catch { checks.push({ kind:'ok', code:'SEAL_SKIP', message:`${name}: listo para firma en envío` }); }

    if (s.threatScan) {
      try {
        const scan: any = await this.scanThreats(path);
        if (!scan.clean && Array.isArray(scan.threats) && scan.threats.length) {
          for (const t of scan.threats) {
            blocks.push({ kind:'block', code:`THREAT_${t.code||'UNK'}`, message:`${name}: ${t.detail||'patrón sospechoso'}`, detail:t });
          }
        } else {
          checks.push({ kind:'ok', code:'SCAN_OK', message:`${name}: escaneo sin hallazgos` });
        }
      } catch (e: any) {
        warnings.push({ kind:'warn', code:'SCAN_ERR', message:`${name}: no se pudo escanear (${String(e)})` });
      }
    }

    return { ok: blocks.length === 0, blocks, warnings, checks };
  }
}
