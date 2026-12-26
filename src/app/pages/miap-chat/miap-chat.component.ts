import { Component, ElementRef, NgZone, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { UnlistenFn } from '@tauri-apps/api/event';
import {
  MIAP_FLAG_FILE_REF,
  MIAP_FLAG_TEXT,
  MiapConnectionDefaults,
  MiapService,
  MiapStatus,
  MiapWsEvent
} from '../../core/services/miap.service';
import { SdcService } from '../../core/services/sdc.service';
import { AudioService } from '../../core/services/audio.service';

export type MiapMediaClass = 'text' | 'image' | 'pdf' | 'audio' | 'video' | 'doc' | 'unknown' | 'secret' | 'system';

interface MiapFileRef {
  v: 1;
  kind: 'file_ref';
  bucket_id: string;
  object_name: string;
  orig_name: string;
  orig_mime: string;
  size_plain: number;
  size_cipher: number;
  sha256_plain: string;
  sha256_cipher: string;
  dek_b64: string;
  nonce_b64: string;
  cipher: 'AES-256-GCM';
  sent_at: number;
}

interface MiapMsg {
  id: string;
  from: 'local' | 'remote' | 'system';
  mediaClass: MiapMediaClass;
  text: string;
  at: Date;
  fileRef?: MiapFileRef;
  sizeLabel?: string;
  inlinePreviewUrl?: SafeResourceUrl;
  rawObjectUrl?: string;
  isLoading?: boolean;
}

interface MiapConnectedPeer {
  id: string;
  login: string;
  displayName: string;
  role: string;
  domain: string;
  status: string;
  presence: string;
  transports: string[];
  miapCapable: boolean;
  remoteAddr: string;
}

interface MiapPendingInvite {
  session_id: string;
  code: string;
  from_login: string;
  from_name: string;
  from_role: string;
  from_domain: string;
  from_transport: string;
}

interface VaultStoredDoc {
  id: string;
  label: string;
  category: string;
  origName: string;
  origMime: string;
  mediaClass: MiapMediaClass;
  sizePlain: number;
  sizeLabel: string;
  sha256Plain: string;
  sha256Cipher: string;
  dekB64: string;
  nonceB64: string;
  cipherB64: string;
  sourcePeer: string;
  savedAt: string;
}

interface ForensicAuditEntry {
  id: string;
  timestamp: string;
  action: 'SUBIDO_MIAP' | 'RECIBIDO_RAM' | 'GUARDADO_BOVEDA' | 'COMPARTIDO_DESDE_BOVEDA' | 'DESCARGA_DEMANDA' | 'ELIMINADO_BOVEDA';
  fileName: string;
  sha256Plain: string;
  sha256Cipher: string;
  sessionId: string;
  peer: string;
}

interface PreviewModalState {
  name: string;
  mime: string;
  mediaClass: MiapMediaClass;
  sizeLabel: string;
  sha256Plain: string;
  objectUrl?: string;
  safeUrl?: SafeResourceUrl;
  textContent?: string;
  fromVault?: boolean;
  rawBytes?: Uint8Array;
}

const VAULT_STORAGE_KEY = 'sdc_miap_vault_docs_v1';
const FORENSIC_STORAGE_KEY = 'sdc_miap_forensic_log_v1';

@Component({
  selector: 'app-miap-chat',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './miap-chat.component.html',
  styleUrls: ['./miap-chat.component.css']
})
export class MiapChatComponent implements OnInit, OnDestroy {
  @ViewChild('filePicker') filePicker?: ElementRef<HTMLInputElement>;
  @ViewChild('chatScroll') chatScroll?: ElementRef<HTMLElement>;

  sessionId = '';
  localPublic = '';
  peerPublic = '';

  connectionInfo: MiapConnectionDefaults | null = null;
  apiHost = 'localhost';
  apiPort = 443;
  wssHost = 'localhost';
  wssPort = 8443;
  bearerToken = '';
  manualTicket = '';
  activeEndpoint = '';

  status: MiapStatus | null = null;
  connected = false;
  connecting = false;
  draft = '';
  messages: MiapMsg[] = [];
  traceLogs: MiapMsg[] = [];
  error = '';
  busy = false;
  copied = '';
  uploadingFile = false;

  // Directorio e invitaciones
  connectedPeers: MiapConnectedPeer[] = [];
  pendingInvites: MiapPendingInvite[] = [];
  activePeer: MiapConnectedPeer | null = null;
  peerSearch = '';
  loadingPeers = false;

  // Modales (ocultos por defecto para mantener limpia la interfaz)
  showProtocolModal = false;
  showSecurityModal = false;
  showVaultModal = false;
  vaultTab: 'docs' | 'forensic' = 'docs';

  // Modal inteligente para guardar en Bóveda
  saveVaultCandidate: {
    fileRef: MiapFileRef;
    plainBytes: Uint8Array;
    label: string;
    category: string;
  } | null = null;

  // Visor efímero en memoria RAM
  previewModal: PreviewModalState | null = null;

  // Bóveda cifrada + Auditoría forense
  vaultDocs: VaultStoredDoc[] = [];
  forensicLog: ForensicAuditEntry[] = [];

  private readonly activeBlobUrls = new Set<string>();
  private discoveryTimer: ReturnType<typeof setInterval> | null = null;
  private unlistenRelay: UnlistenFn | null = null;

  constructor(
    private miap: MiapService,
    private sdc: SdcService,
    private audio: AudioService,
    private sanitizer: DomSanitizer,
    private zone: NgZone
  ) {}

  async ngOnInit(): Promise<void> {
    this.sessionId = this.randomSessionId();
    this.bearerToken = this.resolveJwt() || '';
    this.loadVaultAndForensic();

    this.unlistenRelay = await this.miap.onRelayEvent((ev) => {
      this.zone.run(() => {
        void this.handleRelayEvent(ev);
      });
    });

    await this.loadConnectionDefaults();
    await this.generateMyKey(true);
    await this.refreshDirectory();

    this.discoveryTimer = setInterval(() => {
      void this.refreshDirectory(true);
    }, 6000);

    this.pushTrace('Identidad X25519 lista en Bóveda Rust. Directorio sincronizado.');
  }

  ngOnDestroy(): void {
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer);
      this.discoveryTimer = null;
    }
    if (this.unlistenRelay) {
      this.unlistenRelay();
      this.unlistenRelay = null;
    }
    this.closePreviewModal();
    this.revokeAllBlobs();
    void this.disconnect(true);
  }

  get filteredPeers(): MiapConnectedPeer[] {
    const q = this.peerSearch.trim().toLowerCase();
    if (!q) return this.connectedPeers;
    return this.connectedPeers.filter(
      (p) =>
        p.displayName.toLowerCase().includes(q) ||
        p.login.toLowerCase().includes(q) ||
        p.transports.join(' ').toLowerCase().includes(q)
    );
  }

  get localBytes(): number {
    try {
      return this.decodePublicKeyB64(this.localPublic).length;
    } catch {
      return 0;
    }
  }

  get peerBytes(): number {
    try {
      return this.decodePublicKeyB64(this.peerPublic).length;
    } catch {
      return 0;
    }
  }

  get peerState(): 'empty' | 'ok' | 'bad' {
    if (!this.peerPublic.trim()) return 'empty';
    return this.peerBytes === 32 ? 'ok' : 'bad';
  }

  get canCreateSession(): boolean {
    return !this.busy && this.localBytes === 32 && this.peerBytes === 32;
  }

  get hasEffectiveAuth(): boolean {
    return Boolean(this.connectionInfo?.has_jwt || this.bearerToken.trim() || this.manualTicket.trim());
  }

  private async loadConnectionDefaults(): Promise<void> {
    try {
      const info = await this.miap.activeConnection();
      this.connectionInfo = info;
      this.apiHost = info.api_host;
      this.apiPort = info.api_port;
      this.wssHost = info.wss_host;
      this.wssPort = info.wss_port;
    } catch {}
  }

  private async handleRelayEvent(ev: MiapWsEvent): Promise<void> {
    if (ev.kind === 'control') {
      this.pushTrace(`RX ← ${ev.raw}`);
      return;
    }
    if (ev.kind === 'paired') {
      this.status = ev.status;
      this.peerPublic = ev.status.peer_public_b64 || this.peerPublic;
      this.audio.playSound('success');
      this.pushTrace(`Emparejado automáticamente (${ev.status.role}, SAS ${ev.status.fingerprint_sas}, epoch ${ev.status.epoch}).`);
      this.pushChat('system', 'system', `Túnel E2EE verificado (SAS ${ev.status.fingerprint_sas}). Comunicación protegida en RAM.`);
      return;
    }
    if (ev.kind === 'rotated' || ev.kind === 'rekeyed') {
      this.status = ev.status;
      this.pushTrace(`Rotación criptográfica (${ev.kind}, epoch ${ev.status.epoch}, SAS ${ev.status.fingerprint_sas}).`);
      return;
    }
    if (ev.kind === 'envelope') {
      if (!this.status) {
        this.pushTrace(`RX ← Sobre cifrado (${ev.bytes} B) sin sesión derivada aún.`);
        return;
      }
      try {
        const opened = await this.miap.openEnvelope(this.sessionId, ev.envelope_hex);
        const rawBytes = new Uint8Array(opened.payload);
        const rawText = new TextDecoder().decode(rawBytes);
        rawBytes.fill(0);
        this.status = await this.miap.status(this.sessionId);
        this.handleIncomingDecryptedText(rawText);
        this.audio.playSound('chat');
      } catch (e: any) {
        this.pushTrace(`Sobre recibido (${ev.bytes} B) no pudo abrirse: ${String(e?.message || e)}`);
      }
      return;
    }
    if (ev.kind === 'error') {
      this.error = ev.message;
      this.audio.playSound('error');
      this.pushTrace(`Error canal: ${ev.message}`);
      return;
    }
    if (ev.kind === 'closed') {
      this.wipeSessionTraces(`Canal MIAP cerrado (${ev.reason}).`);
    }
  }

  private handleIncomingDecryptedText(rawText: string): void {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && parsed.v === 1) {
        if (parsed.kind === 'text') {
          this.pushChat('remote', 'text', String(parsed.body || ''));
          return;
        }
        if (parsed.kind === 'secret') {
          this.pushChat('remote', 'secret', `Secreto recibido: ${parsed.label || 'Credencial'} (cifrado en RAM)`);
          return;
        }
        if (parsed.kind === 'file_ref') {
          const ref = parsed as MiapFileRef;
          const mediaClass = this.classifyMedia(ref.orig_mime, ref.orig_name);
          const msgId = `${Date.now()}_${Math.random()}`;
          this.pushChat('remote', mediaClass, ref.orig_name || 'archivo.miap', ref, this.formatBytes(ref.size_plain), msgId);
          if (mediaClass === 'image') {
            void this.hydrateInlineImagePreview(msgId, ref);
          }
          return;
        }
        if (parsed.kind === 'ack' || parsed.kind === 'typing') {
          this.pushTrace(`Señal ${parsed.kind} recibida.`);
          return;
        }
      }
    } catch {}
    this.pushChat('remote', 'text', rawText);
  }

  private classifyMedia(mime: string, name: string): MiapMediaClass {
    const m = (mime || '').toLowerCase();
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (m.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return 'image';
    if (m === 'application/pdf' || ext === 'pdf') return 'pdf';
    if (m.startsWith('audio/') || ['mp3', 'wav', 'ogg', 'm4a', 'aac'].includes(ext)) return 'audio';
    if (m.startsWith('video/') || ['mp4', 'webm', 'mov', 'mkv'].includes(ext)) return 'video';
    if (m.startsWith('text/') || m === 'application/json' || ['txt', 'json', 'log', 'md', 'csv', 'xml', 'ini'].includes(ext)) return 'doc';
    return 'unknown';
  }

  fileIconClass(mc: MiapMediaClass, fileName = ''): string {
    const ext = (fileName.split('.').pop() || '').toLowerCase();
    if (ext === 'zip' || ext === 'rar' || ext === '7z' || ext === 'tar' || ext === 'gz') return 'fas fa-file-zipper';
    switch (mc) {
      case 'image': return 'fas fa-file-image';
      case 'pdf': return 'fas fa-file-pdf';
      case 'audio': return 'fas fa-file-audio';
      case 'video': return 'fas fa-file-video';
      case 'secret': return 'fas fa-key';
      case 'doc': return 'fas fa-file-lines';
      case 'unknown': return 'fas fa-file-circle-question';
      default: return 'fas fa-file';
    }
  }

  mediaBadgeLabel(mc: MiapMediaClass): string {
    switch (mc) {
      case 'image': return 'IMAGEN';
      case 'pdf': return 'PDF';
      case 'audio': return 'AUDIO';
      case 'video': return 'VIDEO';
      case 'doc': return 'TXT/DOC';
      case 'unknown': return 'EXTERNO';
      case 'secret': return 'SECRETO';
      default: return 'TEXTO';
    }
  }

  // ===========================================================================
  // Envío de texto y archivos (Explorador o Bóveda)
  // ===========================================================================
  async send(): Promise<void> {
    const text = this.draft.trim();
    if (!text || !this.connected || !this.status) return;
    this.error = '';
    try {
      const wireBody = JSON.stringify({
        v: 1,
        kind: 'text',
        body: text,
        sent_at: Date.now()
      });
      const encoded = new TextEncoder().encode(wireBody);
      const sealed = await this.miap.sealEnvelope(this.sessionId, encoded, MIAP_FLAG_TEXT, 0);
      encoded.fill(0);
      await this.miap.sendEnvelope(sealed.envelope_hex);
      this.pushChat('local', 'text', text);
      this.draft = '';
      this.status = await this.miap.status(this.sessionId);
    } catch (e: any) {
      this.error = String(e?.message || e);
    }
  }

  triggerExplorerFile(): void {
    if (!this.connected || !this.status) return;
    this.filePicker?.nativeElement?.click();
  }

  async onFileSelected(ev: Event): Promise<void> {
    const input = ev.target as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file) return;
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      await this.encryptUploadAndSendBytes(buf, file.name, file.type || 'application/octet-stream');
      buf.fill(0);
    } catch (e: any) {
      this.error = String(e?.message || e);
      this.audio.playSound('error');
    } finally {
      if (input) input.value = '';
    }
  }

  async shareVaultDoc(doc: VaultStoredDoc): Promise<void> {
    if (!this.connected || !this.status) {
      this.error = 'Conecta y empareja un canal privado MIAP antes de compartir desde la Bóveda.';
      return;
    }
    try {
      const cipherBytes = this.base64ToBytes(doc.cipherB64);
      const plainList = await this.miap.decryptBucketPayload({
        cipher_bytes: cipherBytes,
        dek_b64: doc.dekB64,
        nonce_b64: doc.nonceB64,
        sha256_plain: doc.sha256Plain,
        sha256_cipher: doc.sha256Cipher,
        orig_mime: doc.origMime
      });
      const plain = new Uint8Array(plainList);
      await this.encryptUploadAndSendBytes(plain, doc.origName, doc.origMime, true);
      plain.fill(0);
      this.showVaultModal = false;
    } catch (e: any) {
      this.error = `No se pudo compartir desde Bóveda: ${String(e?.message || e)}`;
    }
  }

  private async encryptUploadAndSendBytes(
    plainBytes: Uint8Array,
    origName: string,
    origMime: string,
    fromVault = false
  ): Promise<void> {
    this.uploadingFile = true;
    this.error = '';
    try {
      const out = await this.miap.encryptBucketPayload(plainBytes, origMime || 'application/octet-stream');
      const bucketId = `miap-${this.sessionId.slice(0, 12)}`;
      await this.miap.uploadBucketBytes({
        bucketId,
        objectName: out.meta.object_name,
        cipherBytes: out.cipher_bytes,
        apiHost: this.apiHost.trim() || undefined,
        apiPort: Number(this.apiPort) || undefined,
        jwt: this.resolveJwt() || undefined
      });

      const fileRef: MiapFileRef = {
        v: 1,
        kind: 'file_ref',
        bucket_id: bucketId,
        object_name: out.meta.object_name,
        orig_name: origName,
        orig_mime: origMime || 'application/octet-stream',
        size_plain: out.meta.size_plain,
        size_cipher: out.meta.size_cipher,
        sha256_plain: out.meta.sha256_plain,
        sha256_cipher: out.meta.sha256_cipher,
        dek_b64: out.meta.dek_b64,
        nonce_b64: out.meta.nonce_b64,
        cipher: 'AES-256-GCM',
        sent_at: Date.now()
      };

      const encoded = new TextEncoder().encode(JSON.stringify(fileRef));
      const sealed = await this.miap.sealEnvelope(this.sessionId, encoded, MIAP_FLAG_FILE_REF, 0);
      encoded.fill(0);
      await this.miap.sendEnvelope(sealed.envelope_hex);

      const mediaClass = this.classifyMedia(origMime, origName);
      this.pushChat('local', mediaClass, origName, fileRef, this.formatBytes(out.meta.size_plain));
      this.status = await this.miap.status(this.sessionId);
      this.recordForensic(
        fromVault ? 'COMPARTIDO_DESDE_BOVEDA' : 'SUBIDO_MIAP',
        origName,
        out.meta.sha256_plain,
        out.meta.sha256_cipher
      );
      this.audio.playSound('attach_upload');
    } finally {
      this.uploadingFile = false;
    }
  }

  // ===========================================================================
  // Recepción: Ver en tiempo real (RAM) o Guardar cifrado en Bóveda
  // ===========================================================================
  private async fetchAndDecryptRef(ref: MiapFileRef): Promise<Uint8Array> {
    const cipherVec = await this.miap.downloadBucketBytes({
      bucketId: ref.bucket_id,
      objectName: ref.object_name,
      apiHost: this.apiHost.trim() || undefined,
      apiPort: Number(this.apiPort) || undefined,
      jwt: this.resolveJwt() || undefined
    });
    const plainVec = await this.miap.decryptBucketPayload({
      cipher_bytes: new Uint8Array(cipherVec),
      dek_b64: ref.dek_b64,
      nonce_b64: ref.nonce_b64,
      sha256_plain: ref.sha256_plain,
      sha256_cipher: ref.sha256_cipher,
      orig_mime: ref.orig_mime
    });
    return new Uint8Array(plainVec);
  }

  private async hydrateInlineImagePreview(msgId: string, ref: MiapFileRef): Promise<void> {
    try {
      const plainBytes = await this.fetchAndDecryptRef(ref);
      const blob = new Blob([plainBytes.slice().buffer], { type: ref.orig_mime || 'image/png' });
      plainBytes.fill(0);
      const objectUrl = URL.createObjectURL(blob);
      this.activeBlobUrls.add(objectUrl);
      const safeUrl = this.sanitizer.bypassSecurityTrustResourceUrl(objectUrl);
      this.zone.run(() => {
        this.messages = this.messages.map((m) =>
          m.id === msgId ? { ...m, inlinePreviewUrl: safeUrl, rawObjectUrl: objectUrl } : m
        );
      });
    } catch {}
  }

  async viewFileInRam(msg: MiapMsg): Promise<void> {
    if (!msg.fileRef || msg.isLoading) return;
    this.error = '';
    this.setMsgLoading(msg.id, true);
    try {
      const plainBytes = await this.fetchAndDecryptRef(msg.fileRef);
      const blob = new Blob([plainBytes.slice().buffer], { type: msg.fileRef.orig_mime || 'application/octet-stream' });
      plainBytes.fill(0);
      const objectUrl = URL.createObjectURL(blob);
      this.activeBlobUrls.add(objectUrl);
      const mc = this.classifyMedia(msg.fileRef.orig_mime, msg.fileRef.orig_name);
      if (mc === 'unknown') {
        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = msg.fileRef.orig_name || 'archivo.bin';
        a.click();
      } else {
        const targetUrl = mc === 'pdf' ? `${objectUrl}#toolbar=0&navpanes=0` : objectUrl;
        window.open(targetUrl, '_blank', 'noopener');
      }
      this.recordForensic(
        'RECIBIDO_RAM',
        msg.fileRef.orig_name,
        msg.fileRef.sha256_plain,
        msg.fileRef.sha256_cipher
      );
    } catch (e: any) {
      this.error = `No se pudo abrir en memoria: ${String(e?.message || e)}`;
    } finally {
      this.setMsgLoading(msg.id, false);
    }
  }

  private setMsgLoading(msgId: string, loading: boolean): void {
    this.messages = this.messages.map((m) => (m.id === msgId ? { ...m, isLoading: loading } : m));
  }

  async promptSaveToVault(msg: MiapMsg): Promise<void> {
    if (!msg.fileRef) return;
    this.error = '';
    try {
      const plainBytes = await this.fetchAndDecryptRef(msg.fileRef);
      const mc = this.classifyMedia(msg.fileRef.orig_mime, msg.fileRef.orig_name);
      this.saveVaultCandidate = {
        fileRef: msg.fileRef,
        plainBytes,
        label: msg.fileRef.orig_name,
        category: mc === 'image' || mc === 'audio' || mc === 'video' ? 'Multimedia' : mc === 'pdf' ? 'Documento PDF' : 'Documento'
      };
    } catch (e: any) {
      this.error = `No se pudo preparar documento para Bóveda: ${String(e?.message || e)}`;
    }
  }

  async confirmSaveToVault(): Promise<void> {
    const cand = this.saveVaultCandidate;
    if (!cand) return;
    try {
      const encrypted = await this.miap.encryptBucketPayload(cand.plainBytes, cand.fileRef.orig_mime);
      cand.plainBytes.fill(0);

      const doc: VaultStoredDoc = {
        id: `v_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
        label: cand.label.trim() || cand.fileRef.orig_name,
        category: cand.category,
        origName: cand.fileRef.orig_name,
        origMime: cand.fileRef.orig_mime,
        mediaClass: this.classifyMedia(cand.fileRef.orig_mime, cand.fileRef.orig_name),
        sizePlain: encrypted.meta.size_plain,
        sizeLabel: this.formatBytes(encrypted.meta.size_plain),
        sha256Plain: encrypted.meta.sha256_plain,
        sha256Cipher: encrypted.meta.sha256_cipher,
        dekB64: encrypted.meta.dek_b64,
        nonceB64: encrypted.meta.nonce_b64,
        cipherB64: this.bytesToBase64(new Uint8Array(encrypted.cipher_bytes)),
        sourcePeer: this.activePeer?.displayName || this.activePeer?.login || 'Par MIAP',
        savedAt: new Date().toISOString()
      };
      this.vaultDocs = [doc, ...this.vaultDocs];
      this.persistVaultDocs();
      this.recordForensic('GUARDADO_BOVEDA', doc.origName, doc.sha256Plain, doc.sha256Cipher);
      this.saveVaultCandidate = null;
      this.audio.playSound('success');
      this.pushTrace(`Documento guardado cifrado en Bóveda (${doc.label}, SHA-256 ${doc.sha256Plain.slice(0, 12)}…).`);
    } catch (e: any) {
      this.error = `Error guardando en Bóveda: ${String(e?.message || e)}`;
    }
  }

  cancelSaveToVault(): void {
    if (this.saveVaultCandidate) {
      this.saveVaultCandidate.plainBytes.fill(0);
      this.saveVaultCandidate = null;
    }
  }

  async openVaultDoc(doc: VaultStoredDoc): Promise<void> {
    try {
      const plainVec = await this.miap.decryptBucketPayload({
        cipher_bytes: this.base64ToBytes(doc.cipherB64),
        dek_b64: doc.dekB64,
        nonce_b64: doc.nonceB64,
        sha256_plain: doc.sha256Plain,
        sha256_cipher: doc.sha256Cipher,
        orig_mime: doc.origMime
      });
      const plainBytes = new Uint8Array(plainVec);
      const blob = new Blob([plainBytes.slice().buffer], { type: doc.origMime || 'application/octet-stream' });
      plainBytes.fill(0);
      const objectUrl = URL.createObjectURL(blob);
      this.activeBlobUrls.add(objectUrl);
      const targetUrl = doc.mediaClass === 'pdf' ? `${objectUrl}#toolbar=0&navpanes=0` : objectUrl;
      window.open(targetUrl, '_blank', 'noopener');
    } catch (e: any) {
      this.error = `Error abriendo documento de Bóveda: ${String(e?.message || e)}`;
    }
  }

  savePreviewToDisk(): void {
    if (!this.previewModal?.objectUrl || !this.previewModal.fromVault) return;
    const a = document.createElement('a');
    a.href = this.previewModal.objectUrl;
    a.download = this.previewModal.name;
    a.click();
    this.recordForensic('DESCARGA_DEMANDA', this.previewModal.name, this.previewModal.sha256Plain, 'vault-export');
  }

  deleteVaultDoc(doc: VaultStoredDoc): void {
    this.vaultDocs = this.vaultDocs.filter((d) => d.id !== doc.id);
    this.persistVaultDocs();
    this.recordForensic('ELIMINADO_BOVEDA', doc.origName, doc.sha256Plain, doc.sha256Cipher);
  }

  private openPreviewFromBytes(
    plainBytes: Uint8Array,
    name: string,
    mime: string,
    sha256Plain: string,
    fromVault: boolean
  ): void {
    this.closePreviewModal();
    const mediaClass = this.classifyMedia(mime, name);
    const blob = new Blob([plainBytes.slice().buffer], { type: mime || 'application/octet-stream' });
    const objectUrl = URL.createObjectURL(blob);
    this.activeBlobUrls.add(objectUrl);

    let textContent: string | undefined;
    if (mediaClass === 'doc' && (mime.startsWith('text/') || mime === 'application/json' || /\.(txt|json|log|md|csv|xml|ini)$/i.test(name))) {
      textContent = new TextDecoder('utf-8', { fatal: false }).decode(plainBytes);
    }
    plainBytes.fill(0);

    this.previewModal = {
      name,
      mime: mime || 'application/octet-stream',
      mediaClass,
      sizeLabel: this.formatBytes(blob.size),
      sha256Plain,
      objectUrl,
      safeUrl: this.sanitizer.bypassSecurityTrustResourceUrl(objectUrl),
      textContent,
      fromVault
    };
  }

  closePreviewModal(): void {
    if (this.previewModal?.objectUrl) {
      try {
        URL.revokeObjectURL(this.previewModal.objectUrl);
        this.activeBlobUrls.delete(this.previewModal.objectUrl);
      } catch {}
    }
    this.previewModal = null;
  }

  private revokeAllBlobs(): void {
    for (const u of this.activeBlobUrls) {
      try {
        URL.revokeObjectURL(u);
      } catch {}
    }
    this.activeBlobUrls.clear();
  }

  // ===========================================================================
  // Conexión, Directorio, Invitaciones y Tramas
  // ===========================================================================
  private randomSessionId(): string {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  newSessionId(): void {
    this.sessionId = this.randomSessionId();
    this.pushTrace(`Nuevo session_id generado: ${this.sessionId.slice(0, 12)}…`);
  }

  private pushChat(
    from: MiapMsg['from'],
    mediaClass: MiapMediaClass,
    text: string,
    fileRef?: MiapFileRef,
    sizeLabel?: string,
    customId?: string
  ): void {
    this.messages = [
      ...this.messages.slice(-120),
      { id: customId || `${Date.now()}_${Math.random()}`, from, mediaClass, text, at: new Date(), fileRef, sizeLabel }
    ];
    setTimeout(() => {
      try {
        if (this.chatScroll?.nativeElement) {
          this.chatScroll.nativeElement.scrollTop = this.chatScroll.nativeElement.scrollHeight;
        }
      } catch {}
    }, 30);
  }

  private pushTrace(text: string): void {
    this.traceLogs = [
      ...this.traceLogs.slice(-120),
      { id: `tr_${Date.now()}_${Math.random()}`, from: 'system', mediaClass: 'system', text, at: new Date() }
    ];
  }

  private decodePublicKeyB64(raw: string): Uint8Array {
    const value = (raw || '').trim();
    if (!value) throw new Error('Falta la clave pública.');
    const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? b64 : b64 + '='.repeat(4 - (b64.length % 4));
    const bin = atob(pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (bytes.length !== 32) {
      throw new Error(`La clave pública debe tener 32 bytes (recibidos ${bytes.length}).`);
    }
    return bytes;
  }

  async generateMyKey(silent = false): Promise<void> {
    this.error = '';
    try {
      this.localPublic = silent
        ? await this.miap.generateLocalPublic()
        : await this.miap.regenerateLocalPublic();
      this.decodePublicKeyB64(this.localPublic);
      if (!silent) {
        this.status = null;
        this.pushTrace('Clave pública X25519 renovada en Bóveda Rust.');
      }
    } catch (e: any) {
      this.error = String(e?.message || e);
    }
  }

  async connect(): Promise<void> {
    this.error = '';
    this.connecting = true;
    try {
      if (this.localBytes !== 32) {
        await this.generateMyKey(true);
      }
      this.pushTrace('Solicitando ticket MIAP y abriendo WSS /miap…');

      const out = await this.miap.connectRelay({
        session_id_hex: this.sessionId,
        api_host: this.apiHost.trim() || undefined,
        api_port: Number(this.apiPort) || undefined,
        wss_host: this.wssHost.trim() || undefined,
        wss_port: Number(this.wssPort) || undefined,
        jwt: this.bearerToken.trim() || undefined,
        ticket: this.manualTicket.trim() || undefined
      });

      this.connected = true;
      this.activeEndpoint = out.endpoint;
      this.localPublic = out.local_public_b64 || this.localPublic;
      this.manualTicket = '';
      this.pushTrace(`Ticket emitido (${out.api_used}). Canal abierto en ${out.endpoint}`);
      this.pushTrace(`TX → ${out.hello_sent}`);
      await this.refreshDirectory(true);
    } catch (e: any) {
      this.connected = false;
      this.error = String(e?.message || e);
      this.pushTrace(`Error conectando: ${this.error}`);
    } finally {
      this.connecting = false;
    }
  }

  async ping(): Promise<void> {
    if (!this.connected) return;
    this.error = '';
    try {
      await this.miap.sendControl('MIAP/1.0 PING');
      this.pushTrace('TX → MIAP/1.0 PING');
    } catch (e: any) {
      this.error = String(e?.message || e);
    }
  }

  async createSession(): Promise<void> {
    this.error = '';
    this.busy = true;
    try {
      const peer = this.decodePublicKeyB64(this.peerPublic);
      const peerB64 = btoa(String.fromCharCode(...peer));
      if (this.localBytes !== 32) await this.generateMyKey(true);
      this.status = await this.miap.createSession(this.sessionId, peerB64, 64);
      this.localPublic = this.status.local_public_b64 || this.localPublic;
      this.pushTrace(`Sesión E2EE derivada manualmente (${this.status.session_id.slice(0, 12)}…).`);
    } catch (e: any) {
      this.error = String(e?.message || e);
    } finally {
      this.busy = false;
    }
  }

  async disconnect(silent = false): Promise<void> {
    try {
      await this.miap.disconnectRelay();
    } catch {}
    if (this.sessionId) {
      await this.miap.close(this.sessionId).catch(() => {});
    }
    this.wipeSessionTraces(silent ? '' : 'Desconectado. Chat y rastros en RAM limpiados.');
  }

  private wipeSessionTraces(traceReason: string): void {
    this.connected = false;
    this.status = null;
    this.activeEndpoint = '';
    this.activePeer = null;
    this.messages = [];
    this.draft = '';
    this.error = '';
    this.cancelSaveToVault();
    this.closePreviewModal();
    this.revokeAllBlobs();
    if (traceReason) {
      this.pushTrace(traceReason);
    }
  }

  async closeSession(): Promise<void> {
    if (!this.status) return;
    try {
      await this.miap.close(this.sessionId);
      this.status = null;
      this.pushTrace('Sesión cifrada local descartada.');
    } catch (e: any) {
      this.error = String(e?.message || e);
    }
  }

  clearLog(): void {
    this.traceLogs = [];
  }

  async copy(field: 'localPublic' | 'sessionId'): Promise<void> {
    const value = this[field];
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      this.copied = field;
      setTimeout(() => {
        if (this.copied === field) this.copied = '';
      }, 1500);
    } catch {}
  }

  private resolveJwt(): string | null {
    const raw =
      this.bearerToken.trim() ||
      localStorage.getItem('token') ||
      sessionStorage.getItem('token') ||
      localStorage.getItem('access_token') ||
      sessionStorage.getItem('access_token') ||
      '';
    return raw ? raw : null;
  }

  private resolveSelfIdentity(): { login: string; name: string } {
    const rustLogin = (this.connectionInfo?.self_login || '').trim();
    if (rustLogin) {
      return { login: rustLogin, name: rustLogin };
    }
    const token = this.resolveJwt();
    if (token && token.split('.').length === 3) {
      try {
        const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(b64));
        const login = String(payload?.login || payload?.usuario || payload?.sub || '').trim();
        const name = String(payload?.nombre || payload?.name || login).trim();
        if (login) return { login, name: name || login };
      } catch {}
    }
    return { login: this.connectionInfo?.connection_name || 'sdc-desktop', name: 'Sandra Desktop' };
  }

  async refreshDirectory(silent = false): Promise<void> {
    if (!this.apiHost || !this.apiPort) return;
    if (!silent) this.loadingPeers = true;
    const token = this.resolveJwt();
    try {
      const [sessionsResp, invitesResp] = await Promise.all([
        this.sdc.apiGetRequest(this.apiHost, Number(this.apiPort), 'v1/api/sandra_sessions', '', token).catch(() => null),
        this.sdc.apiGetRequest(this.apiHost, Number(this.apiPort), 'v1/api/miap/invites/pending', '', token).catch(() => null)
      ]);

      const rawPeers = Array.isArray(sessionsResp?.message)
        ? sessionsResp.message
        : Array.isArray(sessionsResp?.clients)
          ? sessionsResp.clients
          : Array.isArray(sessionsResp)
            ? sessionsResp
            : [];

      this.zone.run(() => {
        const selfLogin = this.resolveSelfIdentity().login.toLowerCase();
        const prevInvCount = this.pendingInvites.length;
        this.connectedPeers = rawPeers
          .map((p: any) => ({
            id: String(p?.id || p?.login || p?.name || ''),
            login: String(p?.login || p?.name || ''),
            displayName: String(p?.display_name || p?.displayName || p?.name || p?.login || 'Operador'),
            role: String(p?.role || 'Operador'),
            domain: String(p?.domain || 'sandra.core'),
            status: String(p?.status || 'online'),
            presence: String(p?.presence || 'available'),
            transports: Array.isArray(p?.transports) ? p.transports : ['Web'],
            miapCapable: Boolean(p?.miap_capable ?? p?.miapCapable),
            remoteAddr: String(p?.remote_addr || p?.mac_address || '')
          }))
          .filter((p: MiapConnectedPeer) => p.login && p.login.toLowerCase() !== selfLogin);

        const rawInvites = Array.isArray(invitesResp?.invites) ? invitesResp.invites : [];
        this.pendingInvites = rawInvites
          .map((raw: any) => {
            const sid = String(raw?.meta?.session_id || raw?.session_id || '');
            return {
              session_id: sid,
              code: String(raw?.meta?.code || sid.slice(0, 8)),
              from_login: String(raw?.meta?.from_login || raw?.from || ''),
              from_name: String(raw?.meta?.from_name || raw?.from || ''),
              from_role: String(raw?.meta?.from_role || 'Operador'),
              from_domain: String(raw?.meta?.from_domain || 'sandra.core'),
              from_transport: String(raw?.meta?.from_transport || 'Web')
            };
          })
          .filter((i: MiapPendingInvite) => i.session_id && i.from_login);

        if (this.pendingInvites.length > prevInvCount) {
          this.audio.playSound('new_mail_priority');
        }
      });
    } finally {
      if (!silent) this.loadingPeers = false;
    }
  }

  async invitePeer(peer: MiapConnectedPeer): Promise<void> {
    if (!peer?.login) return;
    this.error = '';
    this.activePeer = peer;
    if (this.connected) {
      await this.disconnect(true);
    }
    this.sessionId = this.randomSessionId();
    await this.connect();
    if (!this.connected) return;

    const self = this.resolveSelfIdentity();
    const token = this.resolveJwt();
    try {
      await this.sdc.apiPostRequest(
        this.apiHost,
        Number(this.apiPort),
        'v1/api/sandra_send-message',
        {
          type: 'miap_invite',
          clientId: '',
          to: peer.login,
          from: self.login,
          message: 'Invitación a Canal Privado MIAP 1.0 desde Sandra Desktop',
          meta: {
            session_id: this.sessionId,
            code: this.sessionId.slice(0, 8),
            from_login: self.login,
            from_name: self.name,
            from_role: 'Desktop SDC',
            from_domain: 'sandra.sdc',
            from_transport: 'SDC'
          }
        },
        '',
        token
      );
      this.pushChat('system', 'system', `Invitación miap://${this.sessionId.slice(0, 8)} enviada a ${peer.displayName}. Esperando aceptación…`);
    } catch (e: any) {
      this.error = `No se pudo enviar invitación: ${String(e?.message || e)}`;
    }
  }

  async acceptInvite(inv: MiapPendingInvite): Promise<void> {
    if (!inv?.session_id) return;
    this.error = '';
    this.pendingInvites = this.pendingInvites.filter((i) => i.session_id !== inv.session_id);
    if (this.connected) {
      await this.disconnect(true);
    }
    this.sessionId = inv.session_id;
    this.activePeer = this.connectedPeers.find((p) => p.login.toLowerCase() === inv.from_login.toLowerCase()) || {
      id: inv.from_login,
      login: inv.from_login,
      displayName: inv.from_name || inv.from_login,
      role: inv.from_role,
      domain: inv.from_domain,
      status: 'online',
      presence: 'available',
      transports: [inv.from_transport || 'Web'],
      miapCapable: true,
      remoteAddr: ''
    };

    const self = this.resolveSelfIdentity();
    const token = this.resolveJwt();
    await this.sdc.apiPostRequest(
      this.apiHost,
      Number(this.apiPort),
      'v1/api/sandra_send-message',
      {
        type: 'miap_signal',
        clientId: '',
        to: inv.from_login,
        from: self.login,
        message: 'Invitación MIAP 1.0 aceptada desde Sandra Desktop',
        meta: {
          session_id: inv.session_id,
          action: 'accept'
        }
      },
      '',
      token
    ).catch(() => {});

    await this.connect();
    if (this.connected) {
      this.pushChat('system', 'system', `Invitación miap://${inv.code} aceptada. Emparejando túnel E2EE…`);
    }
  }

  async rejectInvite(inv: MiapPendingInvite): Promise<void> {
    this.pendingInvites = this.pendingInvites.filter((i) => i.session_id !== inv.session_id);
    const self = this.resolveSelfIdentity();
    const token = this.resolveJwt();
    await this.sdc.apiPostRequest(
      this.apiHost,
      Number(this.apiPort),
      'v1/api/sandra_send-message',
      {
        type: 'miap_signal',
        clientId: '',
        to: inv.from_login,
        from: self.login,
        message: 'Invitación MIAP 1.0 rechazada desde Sandra Desktop',
        meta: {
          session_id: inv.session_id,
          action: 'reject'
        }
      },
      '',
      token
    ).catch(() => {});
  }

  // ===========================================================================
  // Utilidades Bóveda + Auditoría Forense
  // ===========================================================================
  private loadVaultAndForensic(): void {
    try {
      const rawDocs = localStorage.getItem(VAULT_STORAGE_KEY);
      if (rawDocs) this.vaultDocs = JSON.parse(rawDocs);
    } catch {}
    try {
      const rawLog = localStorage.getItem(FORENSIC_STORAGE_KEY);
      if (rawLog) this.forensicLog = JSON.parse(rawLog);
    } catch {}
  }

  private persistVaultDocs(): void {
    try {
      localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(this.vaultDocs.slice(0, 100)));
    } catch {}
  }

  private recordForensic(
    action: ForensicAuditEntry['action'],
    fileName: string,
    sha256Plain: string,
    sha256Cipher: string
  ): void {
    const entry: ForensicAuditEntry = {
      id: `f_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      action,
      fileName,
      sha256Plain,
      sha256Cipher,
      sessionId: this.sessionId.slice(0, 12),
      peer: this.activePeer?.login || 'direct'
    };
    this.forensicLog = [entry, ...this.forensicLog].slice(0, 250);
    try {
      localStorage.setItem(FORENSIC_STORAGE_KEY, JSON.stringify(this.forensicLog));
    } catch {}
  }

  private formatBytes(bytes: number): string {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  private bytesToBase64(bytes: Uint8Array): string {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  private base64ToBytes(b64: string): Uint8Array {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
}
