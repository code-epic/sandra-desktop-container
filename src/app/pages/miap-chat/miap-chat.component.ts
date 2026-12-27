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
import { AppStateService } from '../../core/services/app-state.service';
import { ChatBubbleComponent } from './components/chat-bubble/chat-bubble.component';
import { MiapMediaLightboxComponent } from './components/chat-bubble/miap-media-lightbox.component';
import {
  BubbleAttachmentKind,
  ChatBubbleAttachment,
  ChatBubbleMessage,
  LightboxMediaPayload
} from './components/chat-bubble/chat-bubble.models';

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
  miapOnline: boolean;
  pendingInvite: boolean;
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
  imports: [CommonModule, FormsModule, ChatBubbleComponent, MiapMediaLightboxComponent],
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

  // Visor efímero en memoria RAM con progreso y animación
  previewModal: PreviewModalState | null = null;
  lightboxMedia: LightboxMediaPayload | null = null;
  viewerLoading = false;
  viewerProgress = 0;

  bubbleMessages: ChatBubbleMessage[] = [];
  readonly msgById = new Map<string, MiapMsg>();

  // Confirmación segura al abandonar/desconectar Bóveda con conversación activa
  showDisconnectConfirm = false;
  savingRecentsOnExit = false;

  // Estado de invitación saliente pendiente
  outgoingInviteSessionId = '';
  outgoingInvitePeerLogin = '';

  // Bóveda cifrada + Auditoría forense
  vaultDocs: VaultStoredDoc[] = [];
  forensicLog: ForensicAuditEntry[] = [];

  private get activeBlobUrls(): Set<string> {
    return this.miap.vaultStore.activeBlobUrls;
  }
  private get openedMiapTabIds(): Set<string> {
    return this.miap.vaultStore.openedMiapTabIds;
  }
  private discoveryTimer: ReturnType<typeof setInterval> | null = null;
  private detachVaultConsumers: (() => void) | null = null;

  constructor(
    private miap: MiapService,
    private sdc: SdcService,
    private audio: AudioService,
    private appState: AppStateService,
    private sanitizer: DomSanitizer,
    private zone: NgZone
  ) {}

  async ngOnInit(): Promise<void> {
    this.loadVaultAndForensic();

    if (this.miap.vaultStore.initialized) {
      this.restoreFromVaultStore();
    } else {
      this.sessionId = this.randomSessionId();
      this.bearerToken = this.resolveJwt() || '';
      await this.loadConnectionDefaults();
      await this.generateMyKey(true);
      this.miap.vaultStore.initialized = true;
      this.syncToVaultStore();
      this.pushTrace('Identidad X25519 lista en Bóveda Rust. Pulsa «Conectar al servidor» para sincronizar pares.');
    }

    this.detachVaultConsumers = await this.miap.attachVaultConsumers(
      (ev) => {
        this.zone.run(() => {
          void this.handleRelayEvent(ev);
        });
      },
      (sig) => {
        this.zone.run(() => {
          void this.handleSignalingEvent(sig);
        });
      }
    );

    if (this.connected) {
      void this.refreshDirectory(true);
    }

    this.discoveryTimer = setInterval(() => {
      if (this.connected) {
        void this.refreshDirectory(true);
      }
    }, 6000);
  }

  ngOnDestroy(): void {
    this.syncToVaultStore();
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer);
      this.discoveryTimer = null;
    }
    if (this.detachVaultConsumers) {
      this.detachVaultConsumers();
      this.detachVaultConsumers = null;
    }
    this.closePreviewModal();
    // NO desconectar el relay ni cerrar las pestañas PDF/TXT abiertas al cambiar de pestaña dentro de SDC.
  }

  private syncToVaultStore(): void {
    const s = this.miap.vaultStore;
    s.initialized = true;
    s.sessionId = this.sessionId;
    s.localPublic = this.localPublic;
    s.peerPublic = this.peerPublic;
    s.apiHost = this.apiHost;
    s.apiPort = this.apiPort;
    s.wssHost = this.wssHost;
    s.wssPort = this.wssPort;
    s.bearerToken = this.bearerToken;
    s.activeEndpoint = this.activeEndpoint;
    s.status = this.status;
    s.connected = this.connected;
    s.outgoingInviteSessionId = this.outgoingInviteSessionId;
    s.outgoingInvitePeerLogin = this.outgoingInvitePeerLogin;
    s.connectedPeers = [...this.connectedPeers];
    s.pendingInvites = [...this.pendingInvites];
    s.activePeer = this.activePeer;
    s.messages = [...this.messages];
    s.traceLogs = [...this.traceLogs];
  }

  private restoreFromVaultStore(): void {
    const s = this.miap.vaultStore;
    this.sessionId = s.sessionId || this.randomSessionId();
    this.localPublic = s.localPublic;
    this.peerPublic = s.peerPublic;
    this.apiHost = s.apiHost;
    this.apiPort = s.apiPort;
    this.wssHost = s.wssHost;
    this.wssPort = s.wssPort;
    this.bearerToken = s.bearerToken || this.resolveJwt() || '';
    this.activeEndpoint = s.activeEndpoint;
    this.status = s.status;
    this.connected = s.connected;
    this.outgoingInviteSessionId = s.outgoingInviteSessionId;
    this.outgoingInvitePeerLogin = s.outgoingInvitePeerLogin;
    this.connectedPeers = [...s.connectedPeers];
    this.pendingInvites = [...s.pendingInvites];
    this.activePeer = s.activePeer;
    this.messages = [...s.messages];
    this.traceLogs = [...s.traceLogs];
    this.rebuildBubbleMessages();
    this.scrollToBottom();
    void this.loadConnectionDefaults();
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

  /** Una sola fila por contacto: invitaciones sin presencia aún se fusionan como contacto. */
  get displayPeers(): MiapConnectedPeer[] {
    const base = this.filteredPeers;
    const known = new Set(base.map((p) => p.login.trim().toLowerCase()));
    const q = this.peerSearch.trim().toLowerCase();
    const extra: MiapConnectedPeer[] = [];
    for (const inv of this.pendingInvites) {
      const k = inv.from_login.trim().toLowerCase();
      if (!k || known.has(k)) continue;
      if (q && !k.includes(q) && !(inv.from_name || '').toLowerCase().includes(q)) continue;
      known.add(k);
      extra.push({
        id: inv.from_login,
        login: inv.from_login,
        displayName: inv.from_name || inv.from_login,
        role: inv.from_role,
        domain: inv.from_domain,
        status: 'online',
        presence: 'miap_ready',
        transports: [inv.from_transport || 'Web'],
        miapCapable: true,
        miapOnline: true,
        pendingInvite: true,
        remoteAddr: ''
      });
    }
    return extra.length ? [...extra, ...base] : base;
  }

  trackByLogin(_: number, p: MiapConnectedPeer): string {
    return p.login.toLowerCase();
  }

  private closingPeer = false;

  /**
   * Cierra sólo el canal entre pares (ambos extremos) y vuelve al directorio del servidor,
   * borrando conversación, blobs y pestañas efímeras.
   */
  async closePeerChannel(notifyPeer = true): Promise<void> {
    if (this.closingPeer) return;
    this.closingPeer = true;
    const peerLogin = this.activePeer?.login;
    const sid = this.sessionId;
    try {
      if (notifyPeer && peerLogin && sid) {
        const self = this.resolveSelfIdentity();
        void this.sdc.apiPostRequest(
          this.apiHost,
          Number(this.apiPort),
          'v1/api/sandra_send-message',
          {
            type: 'miap_signal',
            clientId: '',
            to: peerLogin,
            from: self.login,
            message: 'Canal privado MIAP cerrado',
            meta: { session_id: sid, action: 'bye' }
          },
          '',
          this.resolveJwt()
        ).catch(() => {});
      }
      this.messages = [];
      this.bubbleMessages = [];
      this.closePreviewModal();
      for (const tabId of this.openedMiapTabIds) {
        this.appState.closeTab(tabId);
      }
      this.openedMiapTabIds.clear();
      this.revokeAllBlobs();
      this.activePeer = null;
      this.peerPublic = '';
      this.outgoingInviteSessionId = '';
      this.outgoingInvitePeerLogin = '';
      await this.reconnectIdleDirectory();
      this.pushTrace(notifyPeer ? 'Canal entre pares cerrado. Conversación borrada de RAM.' : 'El par remoto cerró el canal. Conversación borrada de RAM.');
      if (!notifyPeer) {
        this.pushChat('system', 'system', `${peerLogin || 'El contacto'} cerró el canal privado.`);
      }
    } finally {
      this.closingPeer = false;
    }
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

  private async handleSignalingEvent(raw: any): Promise<void> {
    if (!raw || !this.connected) return;
    const msgType = String(raw?.type || raw?.Type || '').toLowerCase();
    const meta = raw?.meta || {};
    const sid = String(meta?.session_id || raw?.session_id || '').trim();
    const fromLogin = String(meta?.from_login || raw?.from || raw?.From || '').trim();
    const selfIds = this.getSelfIdentifiers();

    if (msgType === 'miap_invite') {
      if (!sid || !fromLogin || selfIds.has(fromLogin.toLowerCase())) return;
      const exists = this.pendingInvites.some((i) => i.session_id === sid);
      const nextInv: MiapPendingInvite = {
        session_id: sid,
        code: String(meta?.code || sid.slice(0, 8)),
        from_login: fromLogin,
        from_name: String(meta?.from_name || fromLogin),
        from_role: String(meta?.from_role || 'Operador'),
        from_domain: String(meta?.from_domain || 'sandra.core'),
        from_transport: String(meta?.from_transport || 'Web')
      };
      this.pendingInvites = [
        ...this.pendingInvites.filter((i) => i.from_login.toLowerCase() !== fromLogin.toLowerCase()),
        nextInv
      ];
      if (!exists) {
        this.audio.playSound('new_mail_priority');
      }
      void this.refreshDirectory(true);
      this.syncToVaultStore();
      return;
    }

    if (msgType === 'miap_signal') {
      const action = String(meta?.action || meta?.status || '').toLowerCase();
      if (action === 'cancel') {
        this.pendingInvites = this.pendingInvites.filter(
          (i) => (sid ? i.session_id !== sid : i.from_login.toLowerCase() !== fromLogin.toLowerCase())
        );
        this.syncToVaultStore();
        return;
      }
      if (action === 'reject') {
        const matchesOutgoing =
          (sid && this.outgoingInviteSessionId === sid) ||
          (fromLogin && this.outgoingInvitePeerLogin.toLowerCase() === fromLogin.toLowerCase());
        if (matchesOutgoing) {
          this.outgoingInviteSessionId = '';
          this.outgoingInvitePeerLogin = '';
          this.activePeer = null;
          this.audio.playSound('warning');
          this.pushChat('system', 'system', `Invitación rechazada por ${fromLogin || 'el contacto'}.`);
          await this.reconnectIdleDirectory();
        }
        return;
      }
      if (action === 'bye') {
        const matchesActive =
          (sid && this.sessionId === sid) ||
          (fromLogin && this.activePeer?.login?.toLowerCase() === fromLogin.toLowerCase());
        if (matchesActive && this.status) {
          await this.closePeerChannel(false);
        }
      }
    }
  }

  private async reconnectIdleDirectory(): Promise<void> {
    try {
      await this.miap.disconnectRelay();
    } catch {}
    if (this.sessionId) {
      await this.miap.close(this.sessionId).catch(() => {});
    }
    this.status = null;
    this.sessionId = this.randomSessionId();
    await this.connect();
    this.syncToVaultStore();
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
      if (ev.verb === 'BYE') {
        if (this.status) {
          await this.closePeerChannel(false);
        }
      }
      return;
    }
    if (ev.kind === 'paired') {
      this.status = ev.status;
      this.outgoingInviteSessionId = '';
      this.outgoingInvitePeerLogin = '';
      this.peerPublic = ev.status.peer_public_b64 || this.peerPublic;
      this.audio.playSound('success');
      this.pushTrace(`Emparejado automáticamente (${ev.status.role}, SAS ${ev.status.fingerprint_sas}, epoch ${ev.status.epoch}).`);
      this.pushChat('system', 'system', `Túnel E2EE verificado (SAS ${ev.status.fingerprint_sas}). Comunicación protegida en RAM.`);
      this.syncToVaultStore();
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
      let inlinePreviewUrl: SafeResourceUrl | undefined;
      if (mediaClass === 'image') {
        const ext = (origName.split('.').pop() || '').toLowerCase();
        const imgMime = origMime && origMime !== 'application/octet-stream'
          ? origMime
          : (ext === 'svg' ? 'image/svg+xml' : ext === 'gif' ? 'image/gif' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/png');
        const blob = new Blob([plainBytes.slice().buffer], { type: imgMime });
        const objUrl = URL.createObjectURL(blob);
        this.activeBlobUrls.add(objUrl);
        inlinePreviewUrl = this.sanitizer.bypassSecurityTrustResourceUrl(objUrl);
      }
      this.pushChat('local', mediaClass, origName, fileRef, this.formatBytes(out.meta.size_plain), undefined, inlinePreviewUrl);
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

  private openInPlatformTab(plainBytes: Uint8Array, name: string, mime: string, mediaClass: 'pdf' | 'doc'): void {
    const ext = (name.split('.').pop() || '').toLowerCase();
    const tabId = `miap-doc-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    this.openedMiapTabIds.add(tabId);

    if (mediaClass === 'pdf') {
      const blob = new Blob([plainBytes.slice().buffer], { type: 'application/pdf' });
      plainBytes.fill(0);
      const objectUrl = URL.createObjectURL(blob);
      this.activeBlobUrls.add(objectUrl);
      const safeUrl = this.sanitizer.bypassSecurityTrustResourceUrl(`${objectUrl}#toolbar=0&navpanes=0&scrollbar=1`);
      this.appState.addTab({
        id: tabId,
        name,
        icon: 'fas fa-file-pdf',
        type: 'pdf-viewer',
        content: safeUrl,
        url: safeUrl,
        blobUrl: objectUrl,
        originalName: name,
        isProtected: true,
        isSavedToHistory: true,
        showToolbar: false,
        zoomLevel: 1.0,
        mimeType: 'application/pdf',
        source: 'MIAP'
      });
      return;
    }

    const decodedText = new TextDecoder('utf-8', { fatal: false }).decode(plainBytes);
    plainBytes.fill(0);
    if (ext === 'csv') {
      const lines = decodedText.split(/\r?\n/).filter((l) => l.length > 0);
      const rows = lines.map((l) => l.split(','));
      const header = rows.length > 0 ? rows[0] : [];
      const bodyRows = rows.length > 1 ? rows.slice(1) : [];
      this.appState.addTab({
        id: tabId,
        name,
        icon: 'fas fa-file-csv',
        type: 'csv-viewer',
        csvHeader: header,
        csvRows: bodyRows,
        csvFilteredRows: bodyRows,
        originalName: name,
        isProtected: true,
        isSavedToHistory: true,
        showToolbar: false,
        mimeType: mime || 'text/csv',
        source: 'MIAP'
      });
      return;
    }

    const txtLines = decodedText.split(/\r?\n/);
    this.appState.addTab({
      id: tabId,
      name,
      icon: 'fas fa-file-lines',
      type: 'file-viewer',
      txtContent: decodedText,
      txtFilteredContent: decodedText,
      txtLines,
      txtTotalLines: txtLines.length,
      originalName: name,
      isProtected: true,
      isSavedToHistory: true,
      showToolbar: false,
      mimeType: mime || 'text/plain',
      source: 'MIAP'
    });
  }

  private async hydrateInlineImagePreview(msgId: string, ref: MiapFileRef): Promise<void> {
    try {
      const plainBytes = await this.fetchAndDecryptRef(ref);
      const ext = (ref.orig_name.split('.').pop() || '').toLowerCase();
      const imgMime = ref.orig_mime && ref.orig_mime !== 'application/octet-stream'
        ? ref.orig_mime
        : (ext === 'svg' ? 'image/svg+xml' : ext === 'gif' ? 'image/gif' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/png');
      const blob = new Blob([plainBytes.slice().buffer], { type: imgMime });
      plainBytes.fill(0);
      const objectUrl = URL.createObjectURL(blob);
      this.activeBlobUrls.add(objectUrl);
      const safeUrl = this.sanitizer.bypassSecurityTrustResourceUrl(objectUrl);
      this.zone.run(() => {
        this.messages = this.messages.map((m) =>
          m.id === msgId ? { ...m, inlinePreviewUrl: safeUrl, rawObjectUrl: objectUrl } : m
        );
        this.rebuildBubbleMessages();
        this.scrollToBottom();
      });
    } catch {}
  }

  async viewFileInRam(msg: MiapMsg): Promise<void> {
    if (!msg.fileRef || msg.isLoading) return;
    this.error = '';
    this.setMsgLoading(msg.id, true);
    this.viewerLoading = true;
    this.viewerProgress = 15;
    const progTimer = setInterval(() => {
      if (this.viewerProgress < 88) this.viewerProgress += 12;
    }, 120);
    try {
      const plainBytes = await this.fetchAndDecryptRef(msg.fileRef);
      this.viewerProgress = 100;
      const mc = this.classifyMedia(msg.fileRef.orig_mime, msg.fileRef.orig_name);
      if (mc === 'unknown') {
        const blob = new Blob([plainBytes.slice().buffer], { type: msg.fileRef.orig_mime || 'application/octet-stream' });
        plainBytes.fill(0);
        const objectUrl = URL.createObjectURL(blob);
        this.activeBlobUrls.add(objectUrl);
        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = msg.fileRef.orig_name || 'archivo.bin';
        a.click();
      } else if (mc === 'pdf' || mc === 'doc') {
        this.openInPlatformTab(plainBytes, msg.fileRef.orig_name, msg.fileRef.orig_mime, mc);
      } else {
        this.openPreviewFromBytes(
          plainBytes,
          msg.fileRef.orig_name,
          msg.fileRef.orig_mime,
          msg.fileRef.sha256_plain,
          false
        );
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
      clearInterval(progTimer);
      this.viewerLoading = false;
      this.viewerProgress = 0;
      this.setMsgLoading(msg.id, false);
    }
  }

  private setMsgLoading(msgId: string, loading: boolean): void {
    this.messages = this.messages.map((m) => (m.id === msgId ? { ...m, isLoading: loading } : m));
    this.rebuildBubbleMessages();
  }

  private rebuildBubbleMessages(): void {
    this.msgById.clear();
    const out: ChatBubbleMessage[] = [];
    for (let i = 0; i < this.messages.length; i++) {
      const m = this.messages[i];
      this.msgById.set(m.id, m);
      const prev = i > 0 ? this.messages[i - 1] : null;
      const next = i < this.messages.length - 1 ? this.messages[i + 1] : null;

      const samePrev = Boolean(prev) && prev!.from === m.from && Math.abs(m.at.getTime() - prev!.at.getTime()) <= 120_000;
      const sameNext = Boolean(next) && next!.from === m.from && Math.abs(next!.at.getTime() - m.at.getTime()) <= 120_000;
      const stackPosition = samePrev && sameNext ? 'middle' : samePrev ? 'last' : sameNext ? 'first' : 'single';
      const dateSeparator = !prev || prev.at.toDateString() !== m.at.toDateString() ? this.formatDateSeparator(m.at) : undefined;

      const attachments: ChatBubbleAttachment[] = [];
      if (m.fileRef) {
        const kind: BubbleAttachmentKind =
          m.mediaClass === 'image' || m.mediaClass === 'pdf' || m.mediaClass === 'audio' || m.mediaClass === 'video' || m.mediaClass === 'doc'
            ? m.mediaClass
            : 'unknown';
        attachments.push({
          id: m.id,
          kind,
          name: m.fileRef.orig_name,
          mime: m.fileRef.orig_mime,
          sizeBytes: m.fileRef.size_plain,
          sizeLabel: m.sizeLabel || this.formatBytes(m.fileRef.size_plain),
          previewUrl: m.inlinePreviewUrl,
          loading: m.isLoading
        });
      }

      out.push({
        id: m.id,
        senderId: m.from === 'local' ? 'self' : (this.activePeer?.login || 'peer'),
        senderName: m.from === 'local' ? 'Tú' : (this.activePeer?.displayName || 'Par'),
        timestamp: m.at,
        status: 'delivered',
        direction: m.from === 'system' ? 'system' : m.from === 'local' ? 'outgoing' : 'incoming',
        type: attachments.length > 0 ? (attachments[0].kind === 'image' ? 'image' : attachments[0].kind === 'pdf' ? 'pdf' : 'file') : 'text',
        text: m.fileRef ? undefined : m.text,
        attachments: attachments.length > 0 ? attachments : undefined,
        encrypted: true,
        stackPosition,
        dateSeparator
      });
    }
    this.bubbleMessages = out;
  }

  private formatDateSeparator(d: Date): string {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    if (target === today) return 'Hoy';
    if (today - target === 86_400_000) return 'Ayer';
    return d.toLocaleDateString('es-ES', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  onBubblePreview(ev: { message: ChatBubbleMessage }): void {
    const raw = this.msgById.get(ev.message.id);
    if (raw) void this.viewFileInRam(raw);
  }

  onBubbleDownload(ev: { message: ChatBubbleMessage }): void {
    const raw = this.msgById.get(ev.message.id);
    if (raw) void this.viewFileInRam(raw);
  }

  onBubbleRetry(ev: { message: ChatBubbleMessage }): void {
    const raw = this.msgById.get(ev.message.id);
    if (raw) void this.viewFileInRam(raw);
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
    this.viewerLoading = true;
    this.viewerProgress = 30;
    try {
      const plainVec = await this.miap.decryptBucketPayload({
        cipher_bytes: this.base64ToBytes(doc.cipherB64),
        dek_b64: doc.dekB64,
        nonce_b64: doc.nonceB64,
        sha256_plain: doc.sha256Plain,
        sha256_cipher: doc.sha256Cipher,
        orig_mime: doc.origMime
      });
      this.viewerProgress = 100;
      const plainBytes = new Uint8Array(plainVec);
      if (doc.mediaClass === 'pdf' || doc.mediaClass === 'doc') {
        this.openInPlatformTab(plainBytes, doc.origName, doc.origMime, doc.mediaClass);
      } else {
        this.openPreviewFromBytes(plainBytes, doc.origName, doc.origMime, doc.sha256Plain, true);
      }
    } catch (e: any) {
      this.error = `Error abriendo documento de Bóveda: ${String(e?.message || e)}`;
    } finally {
      this.viewerLoading = false;
      this.viewerProgress = 0;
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

    const rawSafeSrc = mediaClass === 'pdf' ? `${objectUrl}#toolbar=0&navpanes=0&scrollbar=1` : objectUrl;
    this.previewModal = {
      name,
      mime: mime || 'application/octet-stream',
      mediaClass,
      sizeLabel: this.formatBytes(blob.size),
      sha256Plain,
      objectUrl,
      safeUrl: this.sanitizer.bypassSecurityTrustResourceUrl(rawSafeSrc),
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
    customId?: string,
    inlinePreviewUrl?: SafeResourceUrl
  ): void {
    this.messages = [
      ...this.messages.slice(-120),
      { id: customId || `${Date.now()}_${Math.random()}`, from, mediaClass, text, at: new Date(), fileRef, sizeLabel, inlinePreviewUrl }
    ];
    this.rebuildBubbleMessages();
    this.scrollToBottom();
  }

  private scrollToBottom(): void {
    setTimeout(() => {
      try {
        if (this.chatScroll?.nativeElement) {
          this.chatScroll.nativeElement.scrollTop = this.chatScroll.nativeElement.scrollHeight;
        }
      } catch {}
    }, 60);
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

  get chatFileMessages(): MiapMsg[] {
    return this.messages.filter((m) => Boolean(m.fileRef));
  }

  requestDisconnect(): void {
    if (this.messages.length > 0 || this.status !== null) {
      this.showDisconnectConfirm = true;
      return;
    }
    void this.disconnect(false);
  }

  cancelDisconnect(): void {
    this.showDisconnectConfirm = false;
  }

  async saveRecentsAndDisconnect(): Promise<void> {
    this.savingRecentsOnExit = true;
    try {
      for (const m of this.chatFileMessages) {
        if (!m.fileRef) continue;
        const alreadySaved = this.vaultDocs.some((d) => d.sha256Plain === m.fileRef!.sha256_plain);
        if (alreadySaved) continue;
        try {
          const plainBytes = await this.fetchAndDecryptRef(m.fileRef);
          const encrypted = await this.miap.encryptBucketPayload(plainBytes, m.fileRef.orig_mime);
          plainBytes.fill(0);
          const doc: VaultStoredDoc = {
            id: `v_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
            label: m.fileRef.orig_name,
            category: 'Recientes',
            origName: m.fileRef.orig_name,
            origMime: m.fileRef.orig_mime,
            mediaClass: this.classifyMedia(m.fileRef.orig_mime, m.fileRef.orig_name),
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
          this.recordForensic('GUARDADO_BOVEDA', doc.origName, doc.sha256Plain, doc.sha256Cipher);
        } catch {}
      }
      this.persistVaultDocs();
    } finally {
      this.savingRecentsOnExit = false;
      this.showDisconnectConfirm = false;
      await this.disconnect(false);
    }
  }

  async confirmWipeAndDisconnect(): Promise<void> {
    this.showDisconnectConfirm = false;
    await this.disconnect(false);
  }

  async disconnect(silent = false): Promise<void> {
    const peerToNotify = this.activePeer?.login;
    const sid = this.sessionId;
    try {
      await this.miap.disconnectRelay();
    } catch {}
    if (sid) {
      await this.miap.close(sid).catch(() => {});
    }
    if (peerToNotify && sid) {
      const self = this.resolveSelfIdentity();
      const token = this.resolveJwt();
      void this.sdc.apiPostRequest(
        this.apiHost,
        Number(this.apiPort),
        'v1/api/sandra_send-message',
        {
          type: 'miap_signal',
          clientId: '',
          to: peerToNotify,
          from: self.login,
          message: 'Canal privado MIAP cerrado',
          meta: { session_id: sid, action: 'bye' }
        },
        '',
        token
      ).catch(() => {});
    }
    this.wipeSessionTraces(silent ? '' : 'Desconectado. Chat y rastros en RAM limpiados.');
  }

  private wipeSessionTraces(traceReason: string): void {
    this.connected = false;
    this.status = null;
    this.activeEndpoint = '';
    this.activePeer = null;
    this.connectedPeers = [];
    this.pendingInvites = [];
    this.messages = [];
    this.bubbleMessages = [];
    this.draft = '';
    this.error = '';
    this.cancelSaveToVault();
    this.closePreviewModal();
    for (const tabId of this.openedMiapTabIds) {
      this.appState.closeTab(tabId);
    }
    this.openedMiapTabIds.clear();
    this.revokeAllBlobs();
    this.outgoingInviteSessionId = '';
    this.outgoingInvitePeerLogin = '';
    this.miap.clearBufferedVaultEvents();
    this.syncToVaultStore();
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

  private getSelfIdentifiers(): Set<string> {
    const ids = new Set<string>();
    const add = (val: unknown) => {
      if (typeof val === 'string') {
        const s = val.trim().toLowerCase();
        if (s) ids.add(s);
      }
    };

    add(this.connectionInfo?.self_login);

    const token = this.resolveJwt();
    if (token && token.split('.').length === 3) {
      try {
        const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(b64));
        add(payload?.login);
        add(payload?.usuario);
        add(payload?.user);
        add(payload?.username);
        add(payload?.preferred_username);
        add(payload?.sub);
        add(payload?.email);
        add(payload?.cedula);
        add(payload?.nombre);
        add(payload?.name);
        for (const container of [payload?.Usuario, payload?.usuario, payload?.user]) {
          if (container && typeof container === 'object') {
            add(container.Login);
            add(container.login);
            add(container.Usuario);
            add(container.usuario);
            add(container.Cedula);
            add(container.cedula);
            add(container.Nombre);
            add(container.nombre);
          }
        }
      } catch {}
    }

    return ids;
  }

  private isSelfPeer(peer: { id?: string; login?: string; displayName?: string }, selfIds: Set<string>): boolean {
    const login = (peer.login || '').trim().toLowerCase();
    const id = (peer.id || '').trim().toLowerCase();
    const display = (peer.displayName || '').trim().toLowerCase();
    if (login && selfIds.has(login)) return true;
    if (id && selfIds.has(id)) return true;
    if (display && selfIds.has(display)) return true;
    return false;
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
        const login = String(
          payload?.Usuario?.Login ||
            payload?.Usuario?.login ||
            payload?.usuario?.login ||
            payload?.user?.login ||
            payload?.login ||
            payload?.usuario ||
            payload?.username ||
            payload?.preferred_username ||
            payload?.sub ||
            ''
        ).trim();
        const name = String(
          payload?.Usuario?.Nombre || payload?.nombre || payload?.name || login
        ).trim();
        if (login) return { login, name: name || login };
      } catch {}
    }
    return { login: this.connectionInfo?.connection_name || 'sdc-desktop', name: 'Sandra Desktop' };
  }

  async refreshDirectory(silent = false): Promise<void> {
    if (!this.connected) {
      this.connectedPeers = [];
      this.pendingInvites = [];
      return;
    }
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
        const selfIds = this.getSelfIdentifiers();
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
            miapOnline: Boolean(p?.miap_online ?? p?.miapOnline),
            pendingInvite: Boolean(p?.pending_invite ?? p?.pendingInvite),
            remoteAddr: String(p?.remote_addr || p?.mac_address || '')
          }))
          .filter((p: MiapConnectedPeer) => {
            if (!p.login) return false;
            if (this.isSelfPeer(p, selfIds)) return false;
            return Boolean(p.miapOnline) || p.presence === 'miap_ready' || p.presence === 'in_private_channel';
          });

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
          .filter((i: MiapPendingInvite) => {
            if (!i.session_id || !i.from_login) return false;
            return !selfIds.has(i.from_login.trim().toLowerCase());
          });

        if (this.pendingInvites.length > prevInvCount) {
          this.audio.playSound('new_mail_priority');
        }
      });
    } finally {
      if (!silent) this.loadingPeers = false;
    }
  }

  pendingInviteForPeer(login: string): MiapPendingInvite | undefined {
    const k = (login || '').trim().toLowerCase();
    return this.pendingInvites.find((i) => i.from_login.trim().toLowerCase() === k);
  }

  isOutgoingInviteFor(login: string): boolean {
    return (
      !this.status &&
      Boolean(this.outgoingInvitePeerLogin) &&
      this.outgoingInvitePeerLogin.toLowerCase() === (login || '').trim().toLowerCase()
    );
  }

  async cancelOutgoingInvite(): Promise<void> {
    const targetLogin = this.outgoingInvitePeerLogin;
    const sid = this.outgoingInviteSessionId || this.sessionId;
    this.outgoingInviteSessionId = '';
    this.outgoingInvitePeerLogin = '';
    this.activePeer = null;

    if (targetLogin && sid) {
      const self = this.resolveSelfIdentity();
      const token = this.resolveJwt();
      await this.sdc.apiPostRequest(
        this.apiHost,
        Number(this.apiPort),
        'v1/api/sandra_send-message',
        {
          type: 'miap_signal',
          clientId: '',
          to: targetLogin,
          from: self.login,
          message: 'Invitación MIAP cancelada',
          meta: { session_id: sid, action: 'cancel' }
        },
        '',
        token
      ).catch(() => {});
    }
    this.pushChat('system', 'system', 'Invitación cancelada.');
    await this.reconnectIdleDirectory();
  }

  async invitePeer(peer: MiapConnectedPeer): Promise<void> {
    if (!peer?.login) return;
    if (this.isSelfPeer(peer, this.getSelfIdentifiers())) {
      this.error = 'No puedes enviarte una invitación a ti mismo.';
      return;
    }
    this.error = '';
    try {
      await this.miap.disconnectRelay();
    } catch {}
    if (this.sessionId) {
      await this.miap.close(this.sessionId).catch(() => {});
    }
    this.status = null;
    this.activePeer = peer;
    this.sessionId = this.randomSessionId();
    this.outgoingInviteSessionId = this.sessionId;
    this.outgoingInvitePeerLogin = peer.login;

    await this.connect();
    if (!this.connected) {
      this.outgoingInviteSessionId = '';
      this.outgoingInvitePeerLogin = '';
      return;
    }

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
      this.pushChat('system', 'system', `Invitación miap://${this.sessionId.slice(0, 8)} enviada a ${peer.displayName}. Esperando aprobación…`);
      this.syncToVaultStore();
    } catch (e: any) {
      this.outgoingInviteSessionId = '';
      this.outgoingInvitePeerLogin = '';
      this.error = `No se pudo enviar invitación: ${String(e?.message || e)}`;
    }
  }

  async acceptInvite(inv: MiapPendingInvite): Promise<void> {
    if (!inv?.session_id) return;
    this.error = '';
    this.pendingInvites = this.pendingInvites.filter((i) => i.session_id !== inv.session_id);
    this.outgoingInviteSessionId = '';
    this.outgoingInvitePeerLogin = '';
    try {
      await this.miap.disconnectRelay();
    } catch {}
    if (this.sessionId) {
      await this.miap.close(this.sessionId).catch(() => {});
    }
    this.status = null;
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
      miapOnline: true,
      pendingInvite: false,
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
      this.syncToVaultStore();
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
