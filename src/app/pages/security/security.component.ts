import { Component, OnInit, OnChanges, SimpleChanges, Input, ViewChild, ElementRef, ChangeDetectorRef, HostListener } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ModalService } from '../../core/services/modal.service';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { debounceTime, distinctUntilChanged, firstValueFrom } from 'rxjs';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { appDataDir, join } from '@tauri-apps/api/path';
import {
  SecurityService,
  MailboxMessage,
  SecurityConfig,
  ProxyRoute
} from '../../core/services/security.service';
import { AppStateService } from '../../core/services/app-state.service';
import { FileService } from '../../core/services/file.service';
import { SdcService } from '../../core/services/sdc.service';
import { DataStreamService } from '../../core/services/data-stream.service';
import { readFile } from '@tauri-apps/plugin-fs';
import { MAIL_TEMPLATES, TemplateData } from './templates/mail-templates';
import { SnapService } from '../../core/services/snap.service';
import { MailFormatService, BodyFormat } from '../../core/services/mail-format.service';
import { MailGuardService, GuardCheck, GuardReport } from '../../core/services/mail-guard.service';
import { MailAuditService } from '../../core/services/mail-audit.service';
import { ContactsService } from '../../core/services/contacts.service';
import { MailDraftService } from '../../core/services/mail-draft.service';
import { AudioService } from '../../core/services/audio.service';
import {
  DEFAULT_DOC_LAYOUT,
  DocLayoutMeta,
  extractDocumentEnvelope,
  wrapCanonicalDocumentHtml,
} from './document-editor/models/document-model';
import { DocPdfExporterService } from './document-editor/services/doc-pdf-exporter.service';
import { DocumentEditorComponent } from './document-editor/components/document-editor.component';
import { DocumentReaderViewComponent } from './document-editor/components/document-reader-view.component';

// Interfaz para la configuración de acceso
interface SdcConfig {
  access: {
    jwtStorage: 'localStorage' | 'sessionStorage';
    jwtVariableName: string;
  };
}

@Component({
  selector: 'app-security',
  standalone: true,
  imports: [CommonModule, FormsModule, DocumentEditorComponent, DocumentReaderViewComponent],
  templateUrl: './security.component.html',
  styleUrls: ['./security.component.css'],
})
export class SecurityComponent implements OnInit, OnChanges {
  @Input() activeConnection: any;
  machineName: string = 'Sandra Node';

  activeTab: 'mailbox' | 'config' | 'proxy' | 'contacts' = 'mailbox';
  clientId: string = '';
  currentMailbox: 'Red' | 'Entrada' | 'Salida' | 'Config' | 'Boveda' = 'Entrada';
  history: any[] = [];

  // Mailbox Data
  messages: MailboxMessage[] = [];
  selectedMessage: MailboxMessage | null = null;
  @ViewChild('editor') editorElement?: ElementRef;

  // Helper para contador de vida del Workflow
  getWorkflowUptime(createdAtStr: string): string {
    if (!createdAtStr) return '';
    try {
      const createdDate = new Date(createdAtStr);
      if (isNaN(createdDate.getTime())) return '';
      const diffMs = Math.abs(new Date().getTime() - createdDate.getTime());
      const diffHrs = Math.floor(diffMs / (1000 * 60 * 60));
      const diffDays = Math.floor(diffHrs / 24);

      if (diffDays > 0) {
        return `${diffDays}d ${diffHrs % 24}h`;
      } else if (diffHrs > 0) {
        const diffMins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
        return `${diffHrs}h ${diffMins}m`;
      } else {
        const diffMins = Math.floor(diffMs / (1000 * 60));
        return `${diffMins} min`;
      }
    } catch { return ''; }
  }
  highlightedMessage: MailboxMessage | null = null;
  parsedContent: any = null;
  mailboxDirection: 'inbox' | 'outbox' | 'notifications' = 'inbox';

  // Estado del Autor y UI
  authorProfile: any = { nombre: '', usuario: '', correo: '', sistema: '', cargo: '' };
  currentAuthorName: string = 'E. Admin (Sandra)';
  systemMac: string = '';
  showTrace: boolean = false;
  isComposing: boolean = false;
  searchText: string = '';
  statusFilter: string = 'all';
  isBaseNodeExpanded: boolean = false;
  selectedIds: Set<number> = new Set<number>();

  // Modales y Estados de Acción
  showDeleteModal: boolean = false;
  messagesToDelete: MailboxMessage[] = [];
  routeToDelete: ProxyRoute | null = null;
  deleteType: 'messages' | 'route' = 'messages';
  certificationMap: Map<string, any> = new Map();

  // Pagination State
  currentPage: number = 1;
  pageSize: number = 10;
  showErrorModal: boolean = false;
  errorMessage: string = '';
  sendingStatusMessage: string = '';
  showReauthModal: boolean = false;
  revisionCount: number = 0;
  reauthUsername: string = '';
  reauthPassword: string = '';

  // Autocomplete State
  availableUsers = ['Admin Central', 'Seguridad TI', 'Auditoría Interna', 'Gerencia Operativa', 'Soporte Técnico', 'Analista de Riesgos', 'Oficial de Cumplimiento'];
  filteredUsers: any[] = [];
  showAutocomplete = false;

  // Sending Process State
  isSending = false;
  sendProgress = 0;
  editorCharCount = 0;
  readonly MAX_EDITOR_CHARS = 10000;
  showSendConfirmModal = false;
  sendSdrMode: 'keep_encrypted' | 'decrypt_before_send' = 'keep_encrypted';
  includeSdrKeyInMailJson = true;
  private exportedMailKeyInfo: { key_tag: string; dek_hex: string } | null = null;
  showSecureVaultModal = false;
  vaultFilter: 'DOCS' | 'SSE' | 'RECENT' = 'DOCS';
  viewerActiveTab: 'global' | 'mailbox' = 'global';
  viewerSearchText: string = '';
  expandedGroups: Set<string> = new Set();
  replyingToMessage: MailboxMessage | null = null; // Track message being replied to

  toggleGroup(groupId: string) {
    if (this.expandedGroups.has(groupId)) {
      this.expandedGroups.delete(groupId);
    } else {
      this.expandedGroups.add(groupId);
    }
  }

  showCertificationModal = false;
  selectedCertification: any = null;
  downloadingStatus: Map<string, number> = new Map();

  // Rich Text Editor Content (Hidden Model)
  editorContent = '';
  editorInitialContent = ''; // Separate variable for initial load to avoid cursor jump binding loop

  // Fase B: compositor multiformato, validación, cuarentena y auditoría
  editorMode: 'html' | 'md' | 'json' | 'code' = 'html';
  formatSource = '';
  codeLang = 'text';

  // Editor Word-Grade (DocumentEditorComponent desacoplado)
  docLayout: DocLayoutMeta = { ...DEFAULT_DOC_LAYOUT };
  get isDocumentMode(): boolean {
    return this.docLayout.isDocumentMode;
  }
  set isDocumentMode(val: boolean) {
    this.docLayout = { ...this.docLayout, isDocumentMode: val };
  }
  totalDocPages = 1;
  editorWordCount = 0;
  isBodyFullscreen = false;
  isGeneratingPdf = false;
  showValidationPanel = false;
  validationChecks: GuardCheck[] = [];
  validationBlocks: GuardCheck[] = [];
  validationWarnings: GuardCheck[] = [];
  isScanningAttachment = false;
  showAuditTimeline = false;
  auditTimeline: any[] = [];
  auditLoading = false;
  readerContactsOpen = false;

  get currentUserLogin(): string {
    return (this.securityService.getCurrentUserLogin() || this.authorProfile?.usuario || 'default').toLowerCase();
  }

  get connectionHash(): string {
    return this.activeConnection?.hash || '';
  }

  get mailBodyFormat(): 'html' | 'md' | 'json' | 'code' {
    const env = this.parsedContent?.message_envelope;
    const fmt = env?.body_format;
    return (fmt === 'md' || fmt === 'json' || fmt === 'code') ? fmt : 'html';
  }

  get mailBodySource(): string {
    const env = this.parsedContent?.message_envelope;
    return typeof env?.body_source === 'string' ? env.body_source : '';
  }

  get hasValidationIssues(): boolean {
    return this.validationBlocks.length > 0 || this.validationWarnings.length > 0;
  }

  countDirection(dir: 'inbox' | 'outbox' | 'notifications'): number {
    return this.messages.filter(m => {
      const mDir = m.direction || 'inbox';
      const isNotification = (m.author || '').includes('HSF Ticket Seguro') || (m.author || '') === 'Ejecución de Función';
      if (dir === 'notifications') return isNotification;
      if (dir === 'inbox') return mDir === 'inbox' && !isNotification;
      return mDir === 'outbox';
    }).length;
  }

  get unreadCount(): number {
    return this.messages.filter(m => {
      const mDir = m.direction || 'inbox';
      const isNotification = (m.author || '').includes('HSF Ticket Seguro') || (m.author || '') === 'Ejecución de Función';
      return mDir === 'inbox' && !isNotification && (!m.is_read || !m.status || m.status === 'Pending');
    }).length;
  }

  get mailContacts(): any[] {
    const map = new Map<string, any>();
    const cs = this.contactsService.getAll(this.connectionHash, this.currentUserLogin, this.activeConnection?.id) || [];
    for (const c of cs) {
      const key = (c.usuario || c.correo || c.nombre || '').toLowerCase();
      if (!key) continue;
      map.set(key, {
        nombre: c.nombre || key, usuario: c.usuario || key, correo: c.correo || `${c.usuario || key}@${this.authorProfile?.sistema || 'app'}`,
        cargo: c.cargo || '', favorite: c.favorite, online: c.online || this.contactsService.isOnline(c.usuario || key)
      });
    }
    for (const c of (this.contacts || [])) {
      const key = (c.usuario || c.login || c.correo || c.nombre || '').toLowerCase();
      if (!key) continue;
      const prev = map.get(key) || {};
      map.set(key, {
        ...prev,
        nombre: c.nombre || c.name || prev.nombre || key,
        usuario: c.usuario || c.login || prev.usuario || key,
        correo: c.correo || c.email || prev.correo || `${c.usuario || c.login || key}@${this.authorProfile?.sistema || 'app'}`,
        cargo: c.cargo || c.profile || prev.cargo || '',
        favorite: c.favorite ?? prev.favorite, online: c.online ?? prev.online
      });
    }
    return Array.from(map.values()).sort((a, b) => (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0) || (a.nombre || '').localeCompare(b.nombre || ''));
  }

  addContactToCompose(c: any) {
    if (!this.isComposing) this.startCompose();
    const label = c?.correo || c?.usuario;
    if (!label) return;
    if (!this.newMessage.selectedRecipients.includes(label)) {
      this.newMessage.selectedRecipients.push(label);
      this.saveDraft();
    }
  }

  get readerAuditGuid(): string {
    return this.getMessageGuid(this.selectedMessage?.content || '') || this.selectedMessage?.sid || '';
  }

  private audit(action: string, guid: string | null, details?: any) {
    this.mailAudit.record(action, {
      guid: guid ? String(guid) : null,
      userLogin: this.currentUserLogin,
      connectionHash: this.connectionHash || null,
      details
    });
  }

  setEditorMode(mode: 'html' | 'md' | 'json' | 'code') {
    if (mode === 'html' && this.editorMode === 'html') {
      if (this.docLayout.isDocumentMode) {
        this.docLayout = { ...this.docLayout, isDocumentMode: false };
        this.isBodyFullscreen = false;
        this.saveDraft();
      }
      return;
    }
    this.docLayout = { ...this.docLayout, isDocumentMode: false };
    this.isBodyFullscreen = false;
    if (mode === this.editorMode) return;
    const prev = this.editorMode;
    if (prev === 'html') {
      if (!this.formatSource.trim()) {
        const plain = (this.editorContent || '')
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
          .replace(/<[^>]+>/g, '')
          .replace(/&nbsp;/g, ' ')
          .trim();
        this.formatSource = plain;
      }
    } else if (mode === 'html') {
      const html = this.mailFormat.flattenToHtml(prev as BodyFormat, this.formatSource);
      this.editorContent = html;
      this.editorInitialContent = html;
    }
    this.editorMode = mode;
    if (mode !== 'html' && !this.previewHtml()) {
      this.syncSourceToCanonical();
    }
    this.saveDraft();
  }

  syncSourceToCanonical(): void {
    if (this.editorMode === 'html') return;
    const html = this.mailFormat.flattenToHtml(this.editorMode as BodyFormat, this.formatSource);
    this.editorContent = html;
  }

  onFormatSourceInput() {
    this.syncSourceToCanonical();
    const plain = this.formatSource || '';
    this.editorCharCount = plain.length;
    this.saveDraft();
  }

  previewHtml(): string {
    if (this.editorMode === 'html') return this.mailFormat.sanitizeDocumentHtml(this.editorContent);
    try {
      return this.mailFormat.flattenToHtml(this.editorMode as BodyFormat, this.formatSource);
    } catch { return ''; }
  }

  getFormatPreviewTrusted() {
    return this.sanitizer.bypassSecurityTrustHtml(this.previewHtml());
  }

  onRawPasteDetected(text: string) {
    if (this.editorMode !== 'html' || !text || text.trim().length < 12) return;
    const detected = this.mailFormat.detectClipboardFormat(text);
    if (detected === 'html' || detected === 'plain') return;
    this.formatSource = text.trim();
    this.editorMode = detected as 'md' | 'json' | 'code';
    this.onFormatSourceInput();
    this.snapService.show(`Contenido detectado como ${detected.toUpperCase()} y convertido`, undefined, 'info');
  }

  async runAttachmentGuard(att: any): Promise<GuardReport | null> {
    if (!att?.path) return null;
    if (att.guard) return att.guard as GuardReport;
    this.isScanningAttachment = true;
    try {
      const sizeBytes = typeof att.size === 'number' ? att.size : undefined;
      const report = await this.mailGuard.validateAttachment(att.path, att.name, sizeBytes);
      att.guard = report;
      att.sha256 = report.meta?.sha256 || att.sha256 || null;
      att.blocked = report.blocks.length > 0;
      if (report.blocks.length > 0) {
        this.audioService.playSound('validation_error');
        this.showTopRightToast('Adjunto bloqueado', `${att.name}: ${report.blocks[0].message}`, 'error');
      } else if (report.warnings.length > 0) {
        this.showTopRightToast('Advertencia en adjunto', `${att.name}: ${report.warnings[0].message}`, 'warning');
      } else if (report.meta?.sealVerified) {
        this.audioService.playSound('seal_verified');
      }
      return report;
    } catch (e) {
      console.warn('[MailGuard] Error validando adjunto', e);
      return null;
    } finally {
      this.isScanningAttachment = false;
    }
  }

  renderMessageBody(rawBody?: string) {
    const env = this.parsedContent?.message_envelope;
    const fmt = this.mailBodyFormat;
    if (fmt !== 'html' && this.mailBodySource) {
      return this.sanitizer.bypassSecurityTrustHtml(this.mailFormat.flattenToHtml(fmt, this.mailBodySource));
    }
    const body = rawBody || env?.body || this.parsedContent?.payload?.body_content || env?.body_source || '';
    return this.sanitizer.bypassSecurityTrustHtml(this.mailFormat.sanitizeDocumentHtml(body));
  }

  getMessageRawBody(): string {
    const env = this.parsedContent?.message_envelope;
    return env?.body || this.parsedContent?.payload?.body_content || env?.body_source || '';
  }

  getMessageDocLayout(): Partial<DocLayoutMeta> | null {
    return this.parsedContent?.message_envelope?.doc_layout || null;
  }

  async loadAuditTimeline(guid?: string | null) {
    const targetGuid = guid || this.getMessageGuid(this.selectedMessage?.content || '') || this.selectedMessage?.sid || null;
    if (!targetGuid) { this.auditTimeline = []; return; }
    this.auditLoading = true;
    try {
      this.auditTimeline = await this.mailAudit.list({ guid: targetGuid, userLogin: this.currentUserLogin, limit: 100 });
    } finally {
      this.auditLoading = false;
    }
  }

  async toggleAuditTimeline() {
    this.showAuditTimeline = !this.showAuditTimeline;
    if (this.showAuditTimeline) await this.loadAuditTimeline();
  }

  translateAuditAction(action: string): string {
    const map: Record<string, string> = {
      SEND: 'Envío seguro', RECEIVE: 'Recepción', READ: 'Lectura',
      THREAT_DETECTED: 'Amenaza detectada', QUARANTINE: 'Cuarentena',
      RELEASE_QUARANTINE: 'Liberado de cuarentena', VALIDATION: 'Validación pre-envío',
      WORKFLOW_DECISION: 'Decisión de flujo', SEAL_VERIFIED: 'Sello verificado',
      SEAL_FAILED: 'Sello inválido', DOWNLOAD: 'Descarga de adjunto'
    };
    return map[action] || action;
  }

  getQuarantineAttachments(): any[] {
    const env = this.parsedContent?.message_envelope;
    return env?.attachments || this.parsedContent?.payload?.documents || this.selectedMessage?.attachments || [];
  }

  async releaseQuarantine(msg: MailboxMessage) {
    if (!msg?.sid) return;
    await this.securityService.setMailboxQuarantine(msg.sid, this.currentUserLogin, false);
    msg.quarantined = false;
    this.parsedContent = this.parsedContent ? { ...this.parsedContent } : this.parsedContent;
    this.audit('RELEASE_QUARANTINE', this.getMessageGuid(msg.content) || msg.sid, { user: this.currentUserLogin });
    this.audioService.playSound('seal_verified');
    this.snapService.show('Mensaje liberado de cuarentena', undefined, 'success');
    await this.loadMessages();
  }

  get filteredSecureDocs() {
    let list = this.history;

    // Filtro por Tab Principal (Global vs Mailbox)
    if (this.viewerActiveTab === 'global') {
      list = list.filter((d: any) => !d.source || d.source === 'GLOBAL');
      // Subfiltro original para Global
      if (this.vaultFilter === 'SSE') list = list.filter((d: any) => d.file_name.toLowerCase().endsWith('.sse'));
      if (this.vaultFilter === 'DOCS') list = list.filter((d: any) => !d.file_name.toLowerCase().endsWith('.sse'));
    } else {
      list = list.filter((d: any) => d.source === 'MAILBOX');
    }

    // Filtro de Texto (Buscador del Visor)
    if (this.viewerSearchText) {
      const lower = this.viewerSearchText.toLowerCase();
      list = list.filter((d: any) =>
        (d.file_name && d.file_name.toLowerCase().includes(lower)) ||
        (d.remote_code && d.remote_code.toLowerCase().includes(lower))
      );
    }

    const mapped = list.map((d: any) => ({
      ...d,
      name: d.file_name,
      size: d.file_size || 'Vault',
      date: d.opened_at || d.created_at,
    }));


    // Nueva Lógica de Agrupación nativa por group_name (Sincronizada con secure-viewer)
    const result: any[] = [];
    const groupsMap = new Map<string, any>();

    mapped.forEach((item: any) => {
      if (item.group_name) {
        if (!groupsMap.has(item.group_name)) {
          const group = {
            isGroup: true, // we use isGroup for template compatibility
            isFolder: true,
            id: 'folder-' + item.group_name,
            name: item.group_name,
            items: [],
            date: item.date,
            size: 0
          };
          groupsMap.set(item.group_name, group);
          result.push(group);
        }
        const group = groupsMap.get(item.group_name);
        group.items.push(item);
        group.size = group.items.length;
        // Keep the most recent date for the group
        if (new Date(item.date) > new Date(group.date)) group.date = item.date;
      } else {
        result.push({ ...item, isGroup: false });
      }
    });

    return result.sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }

  get groupedFilteredDocs() {
    return this.filteredSecureDocs;
  }

  setVaultFilter(filter: 'DOCS' | 'SSE' | 'RECENT') {
    this.vaultFilter = filter;
  }

  get filteredMessages(): MailboxMessage[] {
    let filtered = this.messages;

    // Filter by Direction (Inbox/Outbox/Notifications)
    if (this.mailboxDirection) {
      filtered = filtered.filter(m => {
        const mDir = m.direction || 'inbox';
        const isNotification = (m.author || '').includes('HSF Ticket Seguro') || (m.author || '') === 'Ejecución de Función';

        if (this.mailboxDirection === 'notifications') {
          return isNotification;
        } else if (this.mailboxDirection === 'inbox') {
          return mDir === 'inbox' && !isNotification;
        } else {
          // Outbox
          return mDir === 'outbox';
        }
      });
    }

    // Status Filter
    if (this.statusFilter && this.statusFilter !== 'all') {
      filtered = filtered.filter(m => {
        if (this.statusFilter === 'Pending') {
          return !m.status || m.status === 'Pending';
        }
        return m.status === this.statusFilter;
      });
    }

    // Text Filter
    if (this.searchText) {
      const lower = this.searchText.toLowerCase();
      filtered = filtered.filter(m =>
        (m.sid && m.sid.toLowerCase().includes(lower)) ||
        (m.author && m.author.toLowerCase().includes(lower)) ||
        (m.responsible && m.responsible.toLowerCase().includes(lower)) ||
        (m.content && m.content.toLowerCase().includes(lower))
      );
    }

    return filtered;
  }

  get paginatedMessages(): MailboxMessage[] {
    const startIndex = (this.currentPage - 1) * this.pageSize;
    return this.filteredMessages.slice(startIndex, startIndex + this.pageSize);
  }

  get totalPages(): number {
    return Math.ceil(this.filteredMessages.length / this.pageSize) || 1;
  }

  get itemRange(): string {
    if (this.filteredMessages.length === 0) return '0 de 0';
    const start = (this.currentPage - 1) * this.pageSize + 1;
    const end = Math.min(this.currentPage * this.pageSize, this.filteredMessages.length);
    return `${start}-${end} de ${this.filteredMessages.length}`;
  }

  isWorkflowMessage(msg: MailboxMessage): boolean {
    if (!msg.content) return false;
    try {
      const content = JSON.parse(msg.content);
      return !!content.workflow;
    } catch {
      return false;
    }
  }

  get isAllSelected(): boolean {
    return this.filteredMessages.length > 0 && this.selectedIds.size === this.filteredMessages.length;
  }

  get isAnySelected(): boolean {
    return this.selectedIds.size > 0;
  }

  newMessage = {
    selectedRecipients: [] as any[],
    recipientInput: '',
    sid: '',
    content: '',
    attachments: [] as any[]
  };

  onEditorInput(html: string) {
    if (this.editorMode !== 'html') return;
    this.editorContent = html;
    // Strip HTML tags for accurate character counting
    const plainText = html.replace(/<[^>]*>/g, '');
    this.editorCharCount = plainText.length;
    this.saveDraft();
  }

  getMessageSnippet(content: string): string {
    if (!content) return '';
    try {
      const parsed = JSON.parse(content);
      let htmlBody = '';

      if (parsed?.message_envelope?.body) {
        htmlBody = parsed.message_envelope.body;
      } else if (parsed?.payload?.body_content) {
        htmlBody = parsed.payload.body_content;
      } else if (parsed?.payload?.body_html) {
        htmlBody = parsed.payload.body_html;
      }

      if (htmlBody) {
        // Simple regex to strip HTML tags for preview
        const stripped = htmlBody.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
        return stripped || 'Contenido Seguro Adjunto';
      }
      return 'Datos Estructurados (JSON)';
    } catch {
      return content.trim();
    }
  }

  getAttachmentCount(content: string): number {
    if (!content) return 0;
    try {
      const parsed = JSON.parse(content);
      const atts = parsed?.message_envelope?.attachments || parsed?.payload?.attachments || [];
      return Array.isArray(atts) ? atts.length : 0;
    } catch {
      return 0;
    }
  }

  getMessageSubject(content: string): string {
    if (!content) return '';
    try {
      const parsed = JSON.parse(content);
      return parsed?.message_envelope?.subject || parsed?.sid || '';
    } catch { return ''; }
  }

  getMessageGuid(content: string): string {
    if (!content) return '';
    try {
      const parsed = JSON.parse(content);
      return parsed?.manifest?.guid || parsed?.id || '';
    } catch { return ''; }
  }

  getMessageMacAddress(content: string): string {
    if (!content) return '';
    try {
      const parsed = JSON.parse(content);
      return parsed?.manifest?.macaddress || '';
    } catch { return ''; }
  }

  getMessageUuid(content: string): string {
    if (!content) return '';
    try {
      const parsed = JSON.parse(content);
      return parsed?.manifest?.uuid || parsed?.manifest?.guid || '';
    } catch { return ''; }
  }

  maskUuid(uuid: string): string {
    if (!uuid) return '';
    // Show first 8 and last 4 for traceability but hide middle
    if (uuid.length > 12) {
      return `${uuid.substring(0, 8)}...${uuid.substring(uuid.length - 4)}`;
    }
    return uuid;
  }

  // Config Data
  config: SecurityConfig = {
    id: 0,
    password_format_regex: '',
    reporting_level: '',
    audit_level: '',
    cache_enabled: true
  };

  // Proxy Routes Data
  proxyRoutes: ProxyRoute[] = [];
  newRoute: any = {
    route_path: '',
    target_database: 'NO',
    code: '',
    description: ''
  };
  isEditing: boolean = false;

  // --- Contacts State ---
  contacts: any[] = [];
  contactSearchText: string = '';
  contactAppFilter: string = '';
  contactAreaFilter: string = '';
  contactView: 'grid' | 'table' = 'grid';
  contactPage: number = 1;
  contactPageSize: number = 12;
  isContactsSyncing: boolean = false;
  contactSyncMessage: string = '';

  /** Storage key scoped to the active connection's hash */
  private get contactStorageKey(): string {
    const hash = this.activeConnection?.hash || 'offline';
    return `sdc_contacts_${hash}`;
  }

  /** Label of the active connection shown in the tab */
  get activeConnectionLabel(): string {
    if (!this.activeConnection) return '';
    return `${this.activeConnection.ip_address}:${this.activeConnection.port}`;
  }

  // Contact Form
  showContactForm: boolean = false;
  editingContactId: number | null = null;
  contactForm: any = this.emptyContactForm();

  // Contact Delete
  showDeleteContactModal: boolean = false;
  contactToDelete: any = null;

  get contactApplications(): string[] {
    return [...new Set(this.contacts.map(c => c.sistema || c.aplicacion).filter(Boolean))].sort();
  }

  get contactAreas(): string[] {
    return [...new Set(this.contacts.map(c => c.Perfil?.descripcion || c.perfil_grupo).filter(Boolean))].sort();
  }

  get filteredContacts(): any[] {
    let list = this.contacts;
    if (this.contactSearchText) {
      const q = this.contactSearchText.toLowerCase();
      list = list.filter(c =>
        (c.login || '').toLowerCase().includes(q) ||
        (c.nombre || '').toLowerCase().includes(q) ||
        (c.cargo || '').toLowerCase().includes(q) ||
        (c.correo || '').toLowerCase().includes(q) ||
        (c.descripcion || '').toLowerCase().includes(q) ||
        (c.Perfil?.descripcion || '').toLowerCase().includes(q) ||
        (c.perfil_grupo || '').toLowerCase().includes(q) ||
        (c.sistema || '').toLowerCase().includes(q) ||
        (c.aplicacion || '').toLowerCase().includes(q) ||
        (c.firmadigital?.direccionmac || '').toLowerCase().includes(q)
      );
    }
    if (this.contactAppFilter) {
      list = list.filter(c => (c.sistema || c.aplicacion) === this.contactAppFilter);
    }
    if (this.contactAreaFilter) {
      list = list.filter(c => (c.Perfil?.descripcion || c.perfil_grupo) === this.contactAreaFilter);
    }
    return list;
  }

  get paginatedContacts(): any[] {
    const start = (this.contactPage - 1) * this.contactPageSize;
    return this.filteredContacts.slice(start, start + this.contactPageSize);
  }

  get totalContactPages(): number {
    return Math.ceil(this.filteredContacts.length / this.contactPageSize) || 1;
  }

  private emptyContactForm() {
    return { login: '', nombre: '', correo: '', descripcion: '', cargo: '', perfil_grupo: '', aplicacion: '', Perfil: { descripcion: '' } };
  }

  constructor(
    public securityService: SecurityService,
    private appState: AppStateService,
    private modalService: ModalService,
    private fileService: FileService,
    private sdcService: SdcService,
    private sanitizer: DomSanitizer,
    private snapService: SnapService,
    public mailFormat: MailFormatService,
    public mailGuard: MailGuardService,
    public mailAudit: MailAuditService,
    public contactsService: ContactsService,
    private mailDraft: MailDraftService,
    private audioService: AudioService,
    private docPdfExporter: DocPdfExporterService,
    private cdr: ChangeDetectorRef
  ) { }

  async ngOnInit() {
    if (!this.checkAuth()) return;

    // 1. Initial Load (Unified)
    await this.loadConfig();
    this.loadMessages();
    this.loadHistory();
    this.loadProxyRoutes();
    this.generateUniqueCode();
    this.extractAuthorFromJwt();
    await this.loadSystemIdentity();
    this.loadContactsLocal();
    this.loadDraft();

    this.securityService.incomingVaultDraft$.subscribe(() => {
      this.activeTab = 'mailbox';
      this.selectedMessage = null;
      this.replyingToMessage = null;
      this.loadDraft();
    });

    // 2. Event Listeners
    listen('mailbox-download-progress', (event: any) => {
      const { remote_code, progress, status } = event.payload;
      this.downloadingStatus.set(remote_code, progress);
      if (status === 'completed') {
        setTimeout(() => this.downloadingStatus.delete(remote_code), 3000);
        this.loadHistory(); // Refresh history to update UI indicators
      }
    });

    // 3. Reactive Streams
    // Suscripción al trigger de refresco global (SDC Sync Pulses) con debounce para evitar sobrecarga
    this.securityService.mailboxRefreshTrigger$.pipe(
      debounceTime(2000)
    ).subscribe((reason) => {
      console.log("[Security] Trigger de refresco recibido. Razón:", reason);
      if (reason === 'workflow-sync-complete') {
        this.loadMessages(); // Refresco local de hilos
      } else {
        this.syncMailbox(); // Sincronización remota estándar
      }
    });

    // Suscripción al estado de sincronización global para refrescar la vista
    this.securityService.syncStatus$.subscribe(status => {
      if (status === 'completed') {
        this.loadMessages();
      }
    });

    // 4. Revision Count Subscription
    this.securityService.revisionCount$.subscribe(count => {
      this.revisionCount = count;
    });

    // Sincronización inicial al entrar
    this.syncMailbox();
  }

  ngOnChanges(changes: SimpleChanges): void {
    // Detectar cambios en el perfil del autor para sincronizar el buzón
    if (changes['authorProfile'] && this.authorProfile?.usuario) {
      this.syncMailbox();
    }

    // When the active connection changes, reload contacts scoped to the new connection
    if (changes['activeConnection'] && !changes['activeConnection'].firstChange) {
      this.contacts = [];
      this.contactSearchText = '';
      this.contactAppFilter = '';
      this.contactAreaFilter = '';
      this.contactPage = 1;
      this.loadContactsLocal();
      // Re-sync if we're on the contacts tab
      if (this.activeTab === 'contacts' && this.activeConnection?.hash) {
        this.syncContacts();
      }
      this.syncMailbox(); // También sincronizar buzón al cambiar conexión
    }
  }

  private async loadSystemIdentity() {
    try {
      const stats = await this.sdcService.getSystemTelemetry();
      this.systemMac = stats.mac_address || '00:00:00:00:00:00';
      this.clientId = await this.sdcService.getClientId();

      // Load machine identity from setup
      const setup = await this.sdcService.getSetupStatus();
      if (setup && setup.machine_name) {
        this.machineName = setup.machine_name;
      }
    } catch (e) {
      console.warn("No se pudo obtener identidad del sistema", e);
    }
  }

  private extractAuthorFromJwt() {
    if (this.activeConnection && this.activeConnection.jwt) {
      try {
        const payloadPart = this.activeConnection.jwt.split('.')[1];
        if (payloadPart) {
          // JWT utiliza Base64Url (sustituir '-' por '+' y '_' por '/')
          // Añadir padding '=' si es necesario para atob en todos los motores
          let base64 = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
          while (base64.length % 4) {
            base64 += '=';
          }
          const decodedPayload = JSON.parse(atob(base64));
          const userData = decodedPayload.Usuario;
          if (userData) {
            this.authorProfile = {
              nombre: userData.nombre || userData.name || userData.Nombre || 'Usuario',
              usuario: userData.usuario || userData.Login || 'persona',
              correo: userData.correo || userData.email || '',
              sistema: userData.sistema || 'consola',
              cargo: userData.cargo || userData.descripcion || (userData.Perfil ? userData.Perfil.descripcion : 'Autorizado')
            };
            this.currentAuthorName = `${this.authorProfile.nombre} (${this.authorProfile.cargo})`;
          }
        }
      } catch (e) {
        console.warn("No se pudo extraer autor del JWT (Base64Url Fix):", e);
      }
    }
  }

  private checkAuth(): boolean {
    const configStr = localStorage.getItem('sdc_ui_config');
    const isRealJwt = (t: any) => t && t.length > 20 && t.includes('.');

    if (configStr) {
      try {
        const config: SdcConfig = JSON.parse(configStr);
        const storage = config.access.jwtStorage === 'sessionStorage' ? sessionStorage : localStorage;
        const token = storage.getItem(config.access.jwtVariableName);

        if (!isRealJwt(token)) {
          console.warn("Security: Acceso denegado. Token no válido.");
          this.appState.setActiveTab('dashboard');
          return false;
        }
      } catch (e) {
        console.error("Error validando auth en Security", e);
        this.appState.setActiveTab('dashboard');
        return false;
      }
    } else {
      // Si no hay configuración guardada, por seguridad bloqueamos
      console.warn("Security: Configuración no encontrada.");
      this.appState.setActiveTab('dashboard');
      return false;
    }
    return true;
  }

  // --- Draft Logic (Resiliente en SQLite + localStorage sin QuotaExceededError) ---
  saveDraft() {
    const draft = {
      newMessage: this.newMessage,
      editorContent: this.editorContent,
      editorMode: this.editorMode,
      formatSource: this.formatSource,
      isDocumentMode: this.docLayout.isDocumentMode,
      docLayout: this.docLayout,
    };
    this.mailDraft.writeLocalSafe(draft);
    if (this.isComposing && (this.newMessage.sid || this.editorContent || this.formatSource)) {
      clearTimeout(this.draftSaveTimer);
      this.draftSaveTimer = setTimeout(() => {
        this.mailDraft.save(this.currentUserLogin, this.connectionHash, this.newMessage.sid || '', draft, this.editorMode);
      }, 900);
    }
  }

  private draftSaveTimer: any = null;

  async loadDraft() {
    let draft = this.mailDraft.loadLocal();
    if (draft?.__sqliteDeferred) {
      const sqliteDraft = await this.mailDraft.loadLatestFromSqlite(this.currentUserLogin, this.connectionHash);
      if (sqliteDraft) draft = sqliteDraft;
    }
    if (draft && !draft.__sqliteDeferred) {
      try {
        this.newMessage = draft.newMessage || {
          selectedRecipients: [],
          recipientInput: '',
          sid: '',
          content: '',
          attachments: []
        };
        this.editorContent = draft.editorContent || '';
        this.editorInitialContent = this.editorContent;
        this.editorMode = (draft.editorMode === 'md' || draft.editorMode === 'json' || draft.editorMode === 'code') ? draft.editorMode : 'html';
        this.formatSource = draft.formatSource || '';

        const isDoc = Boolean(draft.docLayout?.isDocumentMode ?? draft.isDocumentMode) && this.editorMode === 'html';
        if (draft.docLayout) {
          this.docLayout = {
            ...DEFAULT_DOC_LAYOUT,
            ...draft.docLayout,
            isDocumentMode: isDoc,
          };
        } else {
          // Retrocompatibilidad con borradores de versión previa
          const legacyMargin = Number(draft.docCustomMarginPx) || 56;
          this.docLayout = {
            ...DEFAULT_DOC_LAYOUT,
            isDocumentMode: isDoc,
            pageSize: draft.docPageSize && draft.docPageSize !== 'fluid' ? draft.docPageSize : 'letter',
            marginPreset: draft.docMargins || 'normal',
            marginLeftPx: legacyMargin,
            marginRightPx: legacyMargin,
            showRuler: draft.showDocRuler !== undefined ? Boolean(draft.showDocRuler) : true,
            headerEnabled: Boolean(draft.docHeaderEnabled),
            headerText: draft.docHeaderText || DEFAULT_DOC_LAYOUT.headerText,
            footerEnabled: Boolean(draft.docFooterEnabled),
            footerText: draft.docFooterText || DEFAULT_DOC_LAYOUT.footerText,
            watermarkText: draft.docWatermark || '',
          };
        }

        if (this.editorMode !== 'html' && this.formatSource && !this.editorContent) {
          this.syncSourceToCanonical();
        }
        const plainText = (this.editorMode === 'html' ? this.editorContent : this.formatSource).replace(/<[^>]*>/g, '');
        this.editorCharCount = plainText.length;
        if (this.newMessage.sid || this.newMessage.content || this.editorContent || (this.newMessage.attachments && this.newMessage.attachments.length > 0)) {
          this.activeTab = 'mailbox';
          this.selectedMessage = null;
          this.isComposing = true;
        }
      } catch (e) {
        console.warn("Failed to load draft", e);
      }
    }
  }

  clearDraft() {
    localStorage.removeItem('sandra_security_draft');
    this.mailDraft.clearLocal();
  }

  async loadHistory() {
    try {
      this.history = await invoke('get_document_history', { userLogin: this.securityService.getCurrentUserLogin() });
      // Trigger lazy verification for history items
      this.history.forEach(doc => {
        if (doc.file_path) this.verifyAttachmentCertification(doc.file_path);
      });
    } catch (e) {
      console.warn("Could not load vault history", e);
    }
  }

  async refreshAll() {
    try {
      await this.securityService.syncMailbox();
      await Promise.all([
        this.loadMessages(),
        this.loadConfig(),
        this.loadProxyRoutes(),
        this.loadHistory()
      ]);
    } catch (error) {
      console.error('Error loading security data:', error);
    }
  }

  async syncMailbox() {
    if ((await firstValueFrom(this.securityService.isSyncing$)) || !this.activeConnection) return;

    if (!this.clientId) {
      this.clientId = await this.sdcService.getClientId();
    }

    // Iniciar sincronización industrial global mediante el servicio centralizado
    this.securityService.startMailboxSync(this.activeConnection, this.authorProfile, this.clientId);
  }

  // --- Mailbox Logic ---
  async loadMessages() {
    this.messages = await this.securityService.getMailboxMessages(this.authorProfile.usuario);
    
    // LOG DE DIAGNÓSTICO: Auditoría de base de datos
    console.groupCollapsed("[Auditoría BD] Documentos Cargados desde SQLite");
    console.log(`Total de mensajes cargados: ${this.messages.length}`);
    const outboxRevision = this.messages.filter(m => m.direction === 'outbox' && (m.status === 'REVISION' || m.status === 'Pending' || m.status === 'Read'));
    console.log("Documentos enviados (Outbox) con estados críticos:", outboxRevision.map(m => ({
      id_local: m.id,
      sid_uuid: m.sid,
      estado_sqlite: m.status,
      timestamp: m.created_at,
      resumen: this.getMessageSubject(m.content)
    })));
    console.groupEnd();
    
    // Si hay un mensaje seleccionado, refrescamos su referencia para actualizar el contenido (hilos)
    if (this.selectedMessage) {
      const updated = this.messages.find(m => m.id === this.selectedMessage?.id);
      if (updated) {
        this.selectedMessage = updated;
        this.parsedContent = this.parseJsonContent(updated.content);
        console.log(`[UI] Mensaje Abierto Actualizado (Refresco en vivo) -> ID: ${updated.id} | Nuevo Estado BD: ${updated.status}`, {
          parsedHilos: this.parsedContent?.hilos?.length || 0,
          rawJson: this.parsedContent
        });
      }
    }
  }

  resetPagination() {
    this.currentPage = 1;
  }

  nextPage() {
    if (this.currentPage < this.totalPages) {
      this.currentPage++;
    }
  }

  prevPage() {
    if (this.currentPage > 1) {
      this.currentPage--;
    }
  }

  onPageSizeChange(size: number) {
    this.pageSize = size;
    this.resetPagination();
  }

  highlightMessage(msg: MailboxMessage) {
    this.highlightedMessage = msg;
  }

  async selectMessage(msg: MailboxMessage) {
    this.selectedMessage = msg;
    this.highlightedMessage = msg;
    this.isComposing = false;
    this.replyingToMessage = null; // Clear reply context when selecting a new message
    this.parsedContent = this.parseJsonContent(msg.content);
    this.showTrace = false;

    console.groupCollapsed(`[UI] Abriendo Documento: ${msg.sid}`);
    console.log(`Estado en Base de Datos (SQLite): ${msg.status}`);
    console.log(`Hilos detectados en el JSON:`, this.parsedContent?.hilos || 'Ninguno');
    console.log(`Objeto crudo parseado:`, this.parsedContent);
    console.groupEnd();

    // MARCAR COMO LEÍDO si es nuevo o está pendiente
    if (!msg.status || msg.status === 'Pending' || msg.status === 'PENDIENTE') {
      try {
        msg.status = 'Read';
        await this.securityService.updateMailboxStatus(msg.id, 'Read', 'Auto-marcado como leído al abrir');
      } catch (e) {
        console.warn("No se pudo marcar como leído automáticamente:", e);
      }
    }
    if (msg.id != null) {
      try {
        await this.securityService.setMailboxRead(msg.id, this.currentUserLogin);
        msg.is_read = true;
      } catch (e) {
        console.warn("set_mailbox_read falló:", e);
      }
    }
    this.showAuditTimeline = false;
    this.auditTimeline = [];
    this.audit('READ', this.getMessageGuid(msg.content) || msg.sid, { sid: msg.sid, status: msg.status });
    this.loadAuditTimeline(this.getMessageGuid(msg.content) || msg.sid);
  }

  setTab(tab: any) {
    if (tab !== 'outbox') {
      this.activeTab = tab;
    }
    this.selectedIds.clear();
    this.selectedMessage = null;
    this.isComposing = false;

    if (tab === 'contacts' && this.contacts.length === 0) {
      this.syncContacts();
    }

    if (tab === 'mailbox') {
      this.mailboxDirection = 'inbox';
      this.loadMessages();
    } else if (tab === 'outbox') {
      this.activeTab = 'mailbox';
      this.mailboxDirection = 'outbox';
      this.loadMessages();
    } else {
      // Reset filters when leaving mailbox
      this.statusFilter = 'all';
      this.searchText = '';
    }
  }

  openContactsFromCompose() {
    this.activeTab = 'contacts';
    if (this.contacts.length === 0) {
      this.syncContacts();
    }
  }

  closeContacts() {
    this.activeTab = 'mailbox';
  }

  setMailboxDirection(dir: 'inbox' | 'outbox' | 'notifications') {
    this.mailboxDirection = dir;
    this.resetPagination();
  }

  async trackOutboxThreads() {
    if (!this.activeConnection?.hash) return;
    
    // Invocación a través del servicio para centralizar la lógica y actualizar el contador
    await this.securityService.syncWorkflowThreads(this.activeConnection, this.clientId);
    
    // Forzamos recarga de mensajes locales para reflejar los estados actualizados en la BD
    this.loadMessages();
  }

  backToMailbox() {
    this.selectedMessage = null;
    this.isComposing = false;
    this.replyingToMessage = null;
  }

  // --- Selection Logic ---
  toggleSelectAll(event: Event) {
    event.stopPropagation();
    if (this.isAllSelected) {
      this.selectedIds.clear();
    } else {
      this.filteredMessages.forEach(m => this.selectedIds.add(m.id));
    }
  }

  toggleSelection(msg: MailboxMessage, event: Event) {
    event.stopPropagation();
    if (this.selectedIds.has(msg.id)) {
      this.selectedIds.delete(msg.id);
    } else {
      this.selectedIds.add(msg.id);
    }
  }

  // --- Deletion Logic ---
  deleteMessage(msg: MailboxMessage, event: Event) {
    event.stopPropagation();
    this.deleteType = 'messages';
    this.messagesToDelete = [msg];
    this.showDeleteModal = true;
  }

  deleteSelected() {
    if (this.selectedIds.size === 0) return;
    this.deleteType = 'messages';
    this.messagesToDelete = this.messages.filter(m => this.selectedIds.has(m.id));
    this.showDeleteModal = true;
  }

  cancelDelete() {
    this.showDeleteModal = false;
    this.messagesToDelete = [];
    this.routeToDelete = null;
  }

  async confirmDelete() {
    this.securityService.playDeleteSound();
    if (this.deleteType === 'messages') {
      if (!this.messagesToDelete.length) return;
      const idsToDelete = new Set(this.messagesToDelete.map(m => m.id));
      for (const id of idsToDelete) {
        await this.securityService.deleteMailboxMessage(id);
      }
      this.messages = this.messages.filter(m => !idsToDelete.has(m.id));
      if (this.selectedMessage && idsToDelete.has(this.selectedMessage.id)) {
        this.selectedMessage = null;
      }
      if (this.highlightedMessage && idsToDelete.has(this.highlightedMessage.id)) {
        this.highlightedMessage = null;
      }
      this.selectedIds.clear();
    } else if (this.deleteType === 'route' && this.routeToDelete) {
      this.executeDeleteRoute(this.routeToDelete.id);
    }
    this.cancelDelete();
  }

  async executeDeleteRoute(id: number) {
    try {
      await this.securityService.deleteProxyRoute(id);
      await this.loadProxyRoutes();
    } catch (e) {
      console.error('Error al eliminar ruta', e);
    }
  }

  // --- Compose Logic ---
  private resetComposeState() {
    this.newMessage = {
      selectedRecipients: [],
      recipientInput: '',
      sid: '',
      content: '',
      attachments: []
    };
    this.editorContent = '';
    this.editorInitialContent = ''; // Clear initial content
    this.editorMode = 'html';
    this.formatSource = '';
    this.docLayout = { ...DEFAULT_DOC_LAYOUT };
    this.isBodyFullscreen = false;
    this.editorCharCount = 0;
    this.editorWordCount = 0;
    this.totalDocPages = 1;
    this.validationChecks = [];
    this.validationBlocks = [];
    this.validationWarnings = [];
    this.showValidationPanel = false;
    this.sendProgress = 0;
    this.isSending = false;
    this.nuevoWorkflowTipo = ''; // Resetear estado de workflow
  }

  startCompose(preserveMessage: boolean = false) {
    this.isComposing = true;
    if (!preserveMessage) {
      this.selectedMessage = null;
      this.replyingToMessage = null;
    }
    this.resetComposeState();
  }

  cancelCompose() {
    if (this.draftSaveTimer) {
      clearTimeout(this.draftSaveTimer);
      this.draftSaveTimer = null;
    }
    this.resetComposeState();
    this.clearDraft();
    this.showAutocomplete = false;
    this.filteredUsers = [];
    this.replyingToMessage = null;
    this.isComposing = false;
  }

  replyMessage(msg: MailboxMessage) {
    this.replyingToMessage = msg;
    this.startCompose(true); // Preserve selectedMessage reference

    // 1. Asignar Destinatario
    this.newMessage.selectedRecipients = [msg.author];

    // 2. Formatear Asunto
    const currentSubject = this.getMessageSubject(msg.content) || msg.sid || 'Requerimiento';
    this.newMessage.sid = currentSubject.toUpperCase().startsWith('RE:') ? currentSubject : `Re: ${currentSubject}`;

    // 3. Formatear Cita del mensaje anterior
    const oldContent = this.parsedContent?.message_envelope?.body ||
      this.parsedContent?.payload?.body_content ||
      this.getMessageSnippet(msg.content);

    const dateStr = new Date(msg.created_at).toLocaleString();

    const guid = this.getMessageGuid(msg.content) || msg.sid || 'N/A';
    this.editorInitialContent = `<br><br><br>
        <div style="margin-top: 40px; padding-top: 10px; border-top: 1px dashed #e2e8f0; color: #94a3b8; font-family: 'JetBrains Mono', monospace; font-size: 0.75rem;">
            REFERENCIA TÉCNICA (GUID): ${guid}
        </div>`;

    this.editorContent = this.editorInitialContent;
  }

  forwardMessage(msg: MailboxMessage) {
    this.startCompose(); // New message context

    // Asunto con prefijo Fwd:
    const currentSubject = this.getMessageSubject(msg.content) || msg.sid || 'Requerimiento';
    this.newMessage.sid = currentSubject.toUpperCase().startsWith('FWD:') ? currentSubject : `Fwd: ${currentSubject}`;

    // Cita del mensaje anterior
    const oldContent = this.parsedContent?.message_envelope?.body ||
      this.parsedContent?.payload?.body_content ||
      this.getMessageSnippet(msg.content);

    const dateStr = new Date(msg.created_at).toLocaleString();

    this.editorInitialContent = `<br><br>
        <div class="gmail_quote" style="font-family: Arial, sans-serif; color: #555;">
            <div style="padding-bottom: 10px; border-bottom: 1px dashed #ccc; margin-bottom: 10px;">
                ---------- Mensaje reenviado ----------<br>
                De: <strong>${msg.author}</strong><br>
                Fecha: ${dateStr}<br>
                Asunto: ${currentSubject}<br>
            </div>
            <div style="padding-top: 10px;">
                ${oldContent}
            </div>
        </div>`;

    this.editorContent = this.editorInitialContent;
  }

  filterUsers() {
    const val = this.newMessage.recipientInput.toLowerCase();
    if (!val) {
      this.filteredUsers = [];
      this.showAutocomplete = false;
      return;
    }

    // Filter from local contacts
    const matchingContacts = this.contacts.filter(c => {
      const match =
        (c.login || '').toLowerCase().includes(val) ||
        (c.nombre || '').toLowerCase().includes(val) ||
        (c.correo || '').toLowerCase().includes(val) ||
        (c.cargo || '').toLowerCase().includes(val) ||
        (c.descripcion || '').toLowerCase().includes(val) ||
        (c.Perfil?.descripcion || '').toLowerCase().includes(val) ||
        (c.perfil_grupo || '').toLowerCase().includes(val) ||
        (c.aplicacion || '').toLowerCase().includes(val);

      const notSelected =
        !this.newMessage.selectedRecipients.includes(c.login || '') &&
        !this.newMessage.selectedRecipients.includes(c.correo || '') &&
        !this.newMessage.selectedRecipients.includes(c.nombre || '');

      return match && notSelected;
    });

    const groups: { [key: string]: any[] } = {};
    matchingContacts.forEach(c => {
      const gName = c.Perfil?.descripcion || c.perfil_grupo || 'Sin Perfil';
      if (!groups[gName]) groups[gName] = [];
      groups[gName].push(c);
    });

    const profiles: any[] = [];
    const individuals: any[] = [];

    // Main Sections Headers
    const result: any[] = [];

    // 1. Collect Profiles/Groups
    Object.keys(groups).sort().forEach(groupName => {
      profiles.push({
        isHeader: true,
        name: groupName,
        isGroup: true,
        detail: `Enviar campaña a todo el perfil (${groups[groupName].length} contactos)`
      });
    });

    // 2. Collect Individual Users
    matchingContacts.sort((a, b) => (a.nombre || a.login).localeCompare(b.nombre || b.login)).forEach(c => {
      individuals.push({
        isHeader: false,
        name: c.nombre || c.login,
        profile: c.Perfil?.descripcion || c.perfil_grupo || 'Sin Perfil',
        detail: `${c.login.trim().toLowerCase() + '@' + c.sistema.trim().toLowerCase() || ''}`,
        initials: this.getContactInitials(c.nombre || c.login || c.correo),
        isContact: true
      });
    });

    // Assemble final result with main separators (Individuals FIRST, then Profiles)
    if (individuals.length > 0) {
      result.push({ isMainSeparator: true, name: 'Contactos Individuales' });
      result.push(...individuals);
    }
    if (profiles.length > 0) {
      result.push({ isMainSeparator: true, name: 'Campaña por Perfiles (Campaña)' });
      result.push(...profiles);
    }

    this.filteredUsers = result;
    this.showAutocomplete = this.filteredUsers.length > 0;
  }

  selectUser(userObj: any) {
    if (!userObj || userObj.isMainSeparator) return;
    const label = userObj.isGroup ? `[PERFIL] ${userObj.name}` : userObj.detail;
    if (!this.newMessage.selectedRecipients.includes(label)) {
      this.newMessage.selectedRecipients.push(label);
    }
    this.newMessage.recipientInput = '';
    this.showAutocomplete = false;
  }

  removeRecipient(index: number) {
    this.securityService.playDeleteSound();
    this.newMessage.selectedRecipients.splice(index, 1);
  }

  // --- Send Logic ---
  async requestSend() {
    if (!this.newMessage.sid || this.newMessage.selectedRecipients.length === 0) return;
    const ok = await this.validateBeforeSend();
    if (!ok) return;
    this.showSendConfirmModal = true;
  }

  async validateBeforeSend(): Promise<boolean> {
    const checks: GuardCheck[] = [];
    const blocks: GuardCheck[] = [];
    const warnings: GuardCheck[] = [];
    const add = (c: GuardCheck) => {
      checks.push(c);
      if (c.kind === 'block') blocks.push(c);
      if (c.kind === 'warn') warnings.push(c);
    };

    if (!this.newMessage.sid || !this.newMessage.sid.trim()) {
      add({ kind: 'block', code: 'SUBJECT_REQUIRED', message: 'El asunto es obligatorio.' });
    } else {
      add({ kind: 'ok', code: 'SUBJECT', message: 'Asunto definido.' });
    }

    if (!this.newMessage.selectedRecipients.length) {
      add({ kind: 'block', code: 'RECIPIENTS_REQUIRED', message: 'Debe indicar al menos un destinatario.' });
    } else {
      const unknown = this.newMessage.selectedRecipients.filter((r: any) => {
        const raw = typeof r === 'string' ? r : r?.email || r?.detail || '';
        if (!raw) return false;
        if (raw.startsWith('[PERFIL]')) return false;
        const found = this.contactsService.resolve(this.connectionHash, this.currentUserLogin, raw, this.activeConnection?.id);
        return !found;
      });
      if (unknown.length > 0) {
        add({ kind: 'warn', code: 'RECIPIENT_UNKNOWN', message: `Destinatarios fuera de la agenda: ${unknown.length}.`, detail: unknown });
      } else {
        add({ kind: 'ok', code: 'RECIPIENTS', message: 'Destinatarios reconocidos en la agenda.' });
      }
    }

    if (this.editorMode === 'json') {
      const v = this.mailFormat.validateJson(this.formatSource || '');
      if (!v.ok) add({ kind: 'block', code: 'JSON_INVALID', message: 'El cuerpo JSON no es válido.', detail: v.error });
      else add({ kind: 'ok', code: 'JSON_VALID', message: 'JSON válido.' });
    }

    const bodyText = this.editorMode === 'html'
      ? (this.editorContent || '').replace(/<[^>]+>/g, '')
      : (this.formatSource || '');
    if (!bodyText.trim()) {
      add({ kind: 'warn', code: 'BODY_EMPTY', message: 'El cuerpo del mensaje está vacío.' });
    } else {
      add({ kind: 'ok', code: 'BODY', message: 'Cuerpo con contenido.' });
    }
    if (this.editorCharCount > this.MAX_EDITOR_CHARS) {
      add({ kind: 'warn', code: 'BODY_TOO_LONG', message: 'El cuerpo supera el límite recomendado de caracteres.' });
    }

    for (const att of this.newMessage.attachments || []) {
      if (att.source === 'LOCAL' && att.path) {
        const report = await this.runAttachmentGuard(att);
        if (report) {
          for (const c of report.checks) add({ ...c, code: `ATT:${att.name}:${c.code}`, message: `${att.name}: ${c.message}` });
        }
      } else if (att.guard) {
        for (const c of (att.guard.checks || [])) add({ ...c, code: `ATT:${att.name}:${c.code}`, message: `${att.name}: ${c.message}` });
      }
    }

    this.validationChecks = checks;
    this.validationBlocks = blocks;
    this.validationWarnings = warnings;

    if (blocks.length > 0) {
      this.showValidationPanel = true;
      this.audioService.playSound('validation_error');
      this.audit('VALIDATION', null, { result: 'BLOCKED', blocks: blocks.map(b => b.code), warnings: warnings.map(w => w.code) });
      return false;
    }
    if (warnings.length > 0) {
      this.showValidationPanel = true;
      this.audit('VALIDATION', null, { result: 'WARN', warnings: warnings.map(w => w.code) });
    }
    return true;
  }

  cancelSend() {
    this.showSendConfirmModal = false;
  }

  get hasSdrAttachments(): boolean {
    return (this.newMessage.attachments || []).some((att: any) => {
      const n = (att?.name || '').toLowerCase().replace(/\.zst$/i, '');
      const ext = (att?.extension || att?.type || '').toLowerCase();
      return ext === 'sdr' || ext === 'sdrpack' || n.endsWith('.sdr') || n.endsWith('.sdrpack');
    });
  }

  async confirmSend() {
    this.showSendConfirmModal = false;
    this.isSending = true;
    this.sendProgress = 0;
    this.exportedMailKeyInfo = null;

    if (this.hasSdrAttachments) {
      if (this.sendSdrMode === 'decrypt_before_send') {
        this.sendingStatusMessage = 'Descifrando adjuntos .SDR antes de enviar...';
        for (const att of this.newMessage.attachments || []) {
          const cleanN = (att?.name || '').toLowerCase().replace(/\.zst$/i, '');
          if (cleanN.endsWith('.sdr') || cleanN.endsWith('.sdrpack')) {
            try {
              const res: any = await invoke('keys_explorer_unprotect', {
                targetPath: att.path,
                wipeEncrypted: false,
                verifyOnly: false,
              });
              if (res?.restored_path) {
                att.path = res.restored_path;
                att.name = res.restored_path.split(/[\\/]/).pop() || cleanN.replace(/\.(sdr|sdrpack)$/i, '');
                const newExt = att.name.split('.').pop()?.toUpperCase() || 'FILE';
                att.extension = newExt;
                att.type = newExt;
                att.status = 'PENDING';
              }
            } catch (e: any) {
              this.isSending = false;
              this.showTopRightToast(
                'No se pudo descifrar para envío',
                `${att.name}: abre la Bóveda antes o envía conservando el cifrado .SDR. (${e?.message || e})`,
                'error',
              );
              return;
            }
          }
        }
      } else if (this.includeSdrKeyInMailJson) {
        try {
          const k: any = await invoke('keys_export_share_key', {
            label: this.authorProfile?.usuario || 'Sandra',
          });
          if (k?.key_tag) {
            this.exportedMailKeyInfo = { key_tag: k.key_tag, dek_hex: k.dek_hex || '' };
          }
        } catch {
          // Si la bóveda está cerrada, se envía sin adjuntar dek_hex
        }
      }
    }

    // 1. Process Pending Uploads
    const pendingAttachments = this.newMessage.attachments.filter(a => a.status === 'PENDING' || a.status === 'ERROR');
    const totalPending = pendingAttachments.length;

    if (totalPending > 0) {
      for (let i = 0; i < totalPending; i++) {
        const att = pendingAttachments[i];
        this.sendingStatusMessage = `Firmando y transfiriendo: ${att.name}...`;

        // Brief "breathing" delay before starting each file
        await new Promise(resolve => setTimeout(resolve, 600));

        const baseProgress = (i / totalPending) * 80;

        try {
          await this.performDeferredUpload(att, (fileProgress) => {
            this.sendProgress = Math.round(baseProgress + (fileProgress / totalPending) * 0.8);
          });
        } catch (e: any) {
          console.error(`Failed to upload ${att.name}`, e);
          this.isSending = false;

          const errorMsg = e?.message || String(e);
          att.errorDetail = errorMsg;
          if (errorMsg.includes('403') || errorMsg.includes('token')) {
            this.errorMessage = 'Su sesión ha expirado. Por favor, re-valide sus credenciales para continuar con el envío seguro.';
            this.reauthUsername = this.activeConnection?.username || '';
            this.showReauthModal = true;
            this.showTopRightToast('Sesión expirada', 'Re-valida tus credenciales para continuar el envío.', 'warning');
          } else {
            this.showTopRightToast(`Error subiendo ${att.name}`, errorMsg, 'error');
          }
          return;
        }
      }
    }

    // Phase transition delay to allow user to see 100% upload
    this.sendingStatusMessage = "Integridad de archivos verificada. Preparando despacho...";
    this.sendProgress = 85;
    await new Promise(resolve => setTimeout(resolve, 1200));

    // 2. Final Dispatch
    this.sendingStatusMessage = "Transmitiendo reporte seguro a SDC_IMailBox...";
    this.sendProgress = 95;
    await this.executeSendMessage();

    this.sendingStatusMessage = "¡Reporte enviado exitosamente!";
    this.sendProgress = 100;

    setTimeout(() => {
      this.isSending = false;
      this.clearDraft();
    }, 1000);
  }

  closeErrorModal() {
    this.showErrorModal = false;
    this.errorMessage = '';
  }

  async retryAfterAuth() {
    if (!this.reauthUsername || !this.reauthPassword) return;

    try {
      this.sendingStatusMessage = "Re-validando credenciales...";
      this.isSending = true;
      const clientId = await this.sdcService.getClientId();

      // Intentamos conectar con las nuevas credenciales
      const connToRetry = {
        ...this.activeConnection,
        username: this.reauthUsername,
        password: this.reauthPassword
      };

      await this.sdcService.connectToServer(connToRetry, clientId);

      // Si llegamos aquí, la conexión fue exitosa (el backend de Rust habrá actualizado el hash/jwt)
      this.showReauthModal = false;
      this.reauthPassword = '';

      // Re-intentamos el proceso de envío completo
      await this.confirmSend();

    } catch (e) {
      console.error("Reauth failed", e);
      this.errorMessage = "Fallo en la autenticación. Por favor verifique su contraseña.";
      this.showErrorModal = true;
      this.isSending = false;
    }
  }

  cancelReauth() {
    this.showReauthModal = false;
    this.reauthPassword = '';
  }

  // Seguimiento y Workflow
  nuevoWorkflowTipo: string = '';

  async performDeferredUpload(att: any, progressCallback: (p: number) => void): Promise<void> {
    att.status = 'UPLOADING';

    const hashControl = `SDC-AUTO-${this.activeConnection.hash?.substring(0, 8)}`;
    const metadata = {
      hashcontrol: hashControl,
      original_name: att.name,
      name: this.currentAuthorName || 'User Session',
      timestamp: new Date().toISOString(),
      git: 'false',
      return: 'true'
    };
    att.hashControl = hashControl;

    return new Promise(async (resolve, reject) => {
      try {
        const upload$ = await this.fileService.uploadFileRust(att.path, metadata, this.activeConnection);
        upload$.subscribe({
          next: (event) => {
            att.progress = event.progress;
            progressCallback(event.progress);
            if (event.state === 'DONE') {
              att.status = 'DONE';
              console.log("Upload done", event);

              // 1. Extraer remoteCode desde 'contenido' si existe (Mapeo Original|Remoto)
              if (event.body?.contenido && Array.isArray(event.body.contenido)) {
                const match = event.body.contenido.find((c: string) =>
                  c.toLowerCase().includes(att.name.toLowerCase()) ||
                  c.toLowerCase().includes(att.path.toLowerCase().split(/[\\/]/).pop() || "")
                );
                if (match && match.includes('|')) {
                  att.remoteCode = match.split('|')[1];
                }
              }

              // 2. Fallback al 'msj' si no se encontró en contenido
              if (!att.remoteCode) {
                const msj = event.body?.Msj || event.body?.msj || '';
                if (msj.includes('|')) {
                  att.remoteCode = msj.split('|')[1];
                } else {
                  att.remoteCode = msj || event.body?.code || event.body?.hash || null;
                }
              }

              att.size = event.body?.size || 'V24-Ready';

              // Sincronizar nombre con estándar .zst para que el paquete seguro lo refleje
              if (att.name && !att.name.toLowerCase().endsWith(".zst")) {
                att.name += ".zst";
              }

              // Guardar en historial local como subida exitosa
              invoke('add_document_history', {
                fileName: att.name,
                filePath: att.path,
                fileSize: att.size,
                remoteCode: att.remoteCode || '',
                source: 'MAILBOX',
                userLogin: this.securityService.getCurrentUserLogin()
              }).then((finalPath: any) => {
                if (finalPath) att.path = finalPath;
              }).catch(e => console.warn("Historial local no actualizado", e));
              resolve();
            } else if (event.state === 'ERROR') {
              att.status = 'ERROR';
              const detail =
                typeof event.body === 'string'
                  ? event.body
                  : event.body?.message || event.body?.error || JSON.stringify(event.body || 'Error de transferencia');
              att.errorDetail = detail;
              reject(new Error(detail));
            }
          },
          error: (err) => {
            att.status = 'ERROR';
            const detail = err?.message || String(err || 'Error de red');
            att.errorDetail = detail;
            reject(new Error(detail));
          }
        });
      } catch (e) {
        att.status = 'ERROR';
        reject(e);
      }
    });
  }

  async generateDocumentSummary(specificAtt?: any): Promise<void> {
    const list = specificAtt ? [specificAtt] : this.newMessage.attachments;
    if (!list || list.length === 0) return;

    for (const att of list) {
      const ext = (att.type || att.extension || '').toUpperCase();
      if (ext !== 'CSV' && ext !== 'TXT') continue;

      try {
        const fileBytes = await readFile(att.path);
        if (!fileBytes || fileBytes.length === 0) continue;

        let textContent = '';
        try {
          textContent = new TextDecoder('utf-8', { fatal: true }).decode(fileBytes);
        } catch (e) {
          textContent = new TextDecoder('windows-1252').decode(fileBytes);
        }

        const lines = textContent.split(/\r?\n/).filter(l => l.trim().length > 0);
        const totalLines = lines.length;
        if (totalLines === 0) continue;

        const cleanFileName = att.name.replace(/\.zst$|\.gz$|\.zip$/i, '');
        const mdLine = ext === 'CSV'
          ? `\n> **Adjunto:** \`${cleanFileName}\` · ${(totalLines - 1).toLocaleString()} registros · **Bóveda Sandra**\n`
          : `\n> **Adjunto:** \`${cleanFileName}\` · ${totalLines.toLocaleString()} líneas · **Bóveda Sandra**\n`;
        if (this.editorMode === 'html') {
          const existingPlain = (this.editorContent || '').replace(/<[^>]*>/g, '').trim();
          this.editorMode = 'md';
          this.formatSource = existingPlain ? `${existingPlain}\n${mdLine}` : mdLine.trimStart();
        } else {
          this.formatSource = (this.formatSource || '') + mdLine;
        }
        this.onFormatSourceInput();


      } catch (err) {
        console.error("[Análisis] Error " + att.name, err);
      }
    }
  }

  async executeSendMessage() {
    // Cuerpo canónico: si es Modo Documento, empaquetar envoltura de hojas (.sdc-doc-envelope) + sanitizar Zero-Trust
    const preparedHtml = this.editorMode === 'html' && this.docLayout.isDocumentMode
      ? wrapCanonicalDocumentHtml(this.editorContent || '', this.docLayout)
      : (this.editorContent || '');
    const canonicalBody = this.editorMode === 'html'
      ? this.mailFormat.sanitizeDocumentHtml(preparedHtml)
      : this.mailFormat.flattenToHtml(this.editorMode as BodyFormat, this.formatSource || '');
    const bodyFormat = this.editorMode;
    const bodySource = this.editorMode === 'html' ? preparedHtml : (this.formatSource || '');
    // Ya no llamamos a generateDocumentSummary aquí, pues se hace al adjuntar
    const processedAttachments = this.newMessage.attachments.map((att, index) => ({
      sequence: index + 1,
      name: att.name,
      extension: att.type,
      remote_code: att.remoteCode, // THE CRITICAL PART
      viewer_config: {
        type: att.type === 'PDF' || att.type === 'SSE' ? 'pdf-viewer' : 'standard',
        isProtected: att.source === 'VAULT',
        security_icon: att.source === 'VAULT' ? 'assets/icons/lock.svg' : 'assets/icons/file.svg'
      },
      transfer_info: {
        path: att.path,
        source: att.source,
        hash_control: att.hashControl || null,
        sha256: att.sha256 || null
      }
    }));

    const dynamicMessageId = crypto.randomUUID();

    // INTERCEPTO: Hilo de Workflow / Aprobación (Reply Mode)
    const targetMsg = this.replyingToMessage || (this.selectedMessage && !this.isComposing ? this.selectedMessage : null);

    if (targetMsg && this.parsedContent?.workflow) {
      const isReply = !!this.replyingToMessage;
      const parent_guid = targetMsg.sid || targetMsg.id.toString();
      const miga_id = this.parsedContent.workflow.id_referencia_doc || dynamicMessageId;
      const secuencia = (this.parsedContent.hilos?.length || 0) + 1;

      const statusText = 'EN PROCESO';
      this.parsedContent.workflow.estado = statusText;
      
      const cuerpoConTrazabilidad = `<div style="padding: 15px; background: #f8fafc; border-radius: 8px; border-left: 4px solid #f59e0b; margin-bottom: 10px;">
                   <p style="margin: 0; font-weight: 700; color: #1e293b;">Respuesta Registrada</p>
                   <p style="margin: 5px 0 0; color: #64748b;">El flujo ha avanzado al estado: <strong style="color: #d97706;">${statusText}</strong>.</p>
                 </div>${canonicalBody}`;

      const nuevoHilo = {
        id_mensaje: dynamicMessageId,
        parent_guid: parent_guid,
        miga_id: miga_id,
        secuencia: secuencia,
        remitente: `${this.authorProfile.usuario}@${this.authorProfile.sistema}`.toLowerCase(),
        cuerpo: cuerpoConTrazabilidad,
        timestamp: new Date().toISOString(),
        tipo_respuesta: 'comentario' as const
      };

      if (!this.parsedContent.hilos) this.parsedContent.hilos = [];
      this.parsedContent.hilos.push(nuevoHilo);

      try {
        // Enviar a SDC a través del patrón UPSERT para evitar duplicados y actualizar la miga
        await this.upsertCorreoWorkflow(this.parsedContent);

        // Despachar señal de sincronización en tiempo real (sdc_sync) a los participantes
        const recipientsRaw = [...this.newMessage.selectedRecipients, { email: targetMsg.author }];
        const recipients = recipientsRaw.map(r => typeof r === 'string' ? r : (r as any).email);
        this.notifyRecipientsOfSync(recipients, miga_id);

        // Actualizar el estado maestro en comunicaciones_internas del Backend
        if (this.activeConnection?.hash) {
          const endpoint = `v1/api/crud:${this.activeConnection.hash}`;
          const payload = {
            "funcion": 'SDC_UUsers',
            "valores": JSON.stringify({
              "coleccion": "comunicaciones_internas",
              "operacion": "UPDATE",
              "filtro": { "id": this.parsedContent.id },
              "datos": {
                "workflow.estado": "EN PROCESO",
                "ultima_modificacion": new Date().toISOString()
              }
            })
          };

          await invoke('api_post_request', {
            ip: this.activeConnection.ip_address,
            port: Number(this.activeConnection.port),
            endpoint: endpoint,
            payload: payload,
            hash: this.activeConnection.hash,
            tempAuthToken: this.activeConnection.jwt
          });
        }

        // Guardar Localmente para Offline
        const updatedContentString = JSON.stringify(this.parsedContent);
        targetMsg.content = updatedContentString;
        targetMsg.status = 'EN PROCESO';

        await this.securityService.updateMailboxStatus(targetMsg.id, targetMsg.status, `Workflow Respuesta`);

        // Upsert por sid (conserva id, adjuntos y workflow)
        await this.securityService.updateMailboxFullBySid(targetMsg.sid, targetMsg.status, updatedContentString, targetMsg.tracking_info);
        this.audit('SEND', targetMsg.sid, { mode: 'workflow-reply', miga_id });
        this.audioService.playSound('compose_send');

        this.cancelCompose();
        await this.loadMessages();

        // Seleccionamos de nuevo para refrescar UI
        const reloaded = this.messages.find(m => m.sid === targetMsg.sid);
        if (reloaded) this.selectMessage(reloaded);

      } catch (e) {
        console.error('Error al procesar hilo de workflow:', e);
      }
      return; // Fin de flujo workflow
    }

    const securePackageV23 = {
      manifest: {
        version: '0.1.7-SEC',
        timestamp: new Date().toISOString(),
        guid: dynamicMessageId,
        sender: this.machineName || this.activeConnection?.name || 'Sandra Node',
        login: this.authorProfile.usuario,
        hash: this.activeConnection?.hash,
        macaddress: this.systemMac,
        uuid: this.clientId,
        estatus: 'Pending',
        para: this.newMessage.selectedRecipients,
        download_count: 0
      },
      message_envelope: {
        subject: this.newMessage.sid,
        author: `${this.authorProfile.usuario}@${this.authorProfile.sistema}`.toLowerCase(),
        recipients: this.newMessage.selectedRecipients,
        body: canonicalBody,
        body_format: bodyFormat,
        body_source: bodySource,
        ...(this.editorMode === 'html' && this.docLayout.isDocumentMode ? { doc_layout: this.docLayout } : {}),
        attachments: processedAttachments,
        ...(this.exportedMailKeyInfo ? { encryption_key: this.exportedMailKeyInfo } : {})
      },
      ...(this.exportedMailKeyInfo ? { encryption_key: this.exportedMailKeyInfo } : {})
    };

    // Inyección condicional si el usuario inicializó un nuevo Hilo
    if (this.nuevoWorkflowTipo && this.nuevoWorkflowTipo !== '') {
      (securePackageV23 as any).workflow = {
        id_referencia_doc: dynamicMessageId,
        tipo: this.nuevoWorkflowTipo,
        estado: 'PENDIENTE',
        requiere_accion: true
      };
      (securePackageV23 as any).hilos = [];
    }

    try {
      // 1. Send to Remote Sys-Mailbox Collection
      const remotePayload = {
        coleccion: "sdc-mailbox",
        objeto: securePackageV23,
        donde: `{"id":"${dynamicMessageId}"}`,
        driver: "MGDBA",
        upsert: true
      };

      const remoteEndpoint = 'v1/api/ccoleccion';

      const invokeOptions = {
        ip: this.activeConnection.ip_address,
        port: Number(this.activeConnection.port),
        endpoint: remoteEndpoint,
        payload: remotePayload, // Pasar el objeto directamente para que Rust lo reciba como Value::Object
        hash: this.activeConnection.hash,
        tempAuthToken: this.activeConnection.jwt
      };
      try {
        await invoke('api_post_request', invokeOptions);
        console.log("Mensaje sincronizado exitosamente con el backend.");

        // Despachar señal de sincronización en tiempo real (sdc_sync)
        this.notifyRecipientsOfSync(this.newMessage.selectedRecipients, dynamicMessageId);
      } catch (remoteError) {
        console.error("Fallo al sincronizar con sys-mailbox remoto, se guardará solo local.", remoteError);
        // Opcional: mostrar un Toast "Enviado con advertencia de sincronización"
      }

      // 2. Persist locally to the Outbox
      await this.securityService.createMailboxMessage({
        sid: dynamicMessageId,
        content: JSON.stringify(securePackageV23),
        author: `${this.authorProfile.usuario}@${this.authorProfile.sistema}`.toLowerCase(),
        responsible: this.newMessage.selectedRecipients.join(', ') || 'Draft',
        direction: 'outbox',
        user_login: this.authorProfile.usuario
      });
      this.audit('SEND', dynamicMessageId, {
        subject: this.newMessage.sid,
        format: bodyFormat,
        recipients: this.newMessage.selectedRecipients,
        attachments: processedAttachments.length
      });
      this.audioService.playSound('compose_send');

      this.cancelCompose();
      await this.loadMessages();
    } catch (e) {
      console.error('Failed to save message locally', e);
    }
  }

  // --- WORKFLOW / THREADING LOGIC --- //


  async upsertCorreoWorkflow(correoActualizado: any) {
    if (!this.activeConnection?.hash) throw new Error("No active connection hash");

    const hilos = correoActualizado.hilos || [];
    const lastHilo = hilos.length > 0 ? hilos[hilos.length - 1] : {};

    // MAPEO A VARIABLES (Patrón Hilos)
    const miga_id = lastHilo.miga_id || '';
    const id_mensaje = lastHilo.id_mensaje || '';
    const parent_guid = lastHilo.parent_guid || '';
    const remitente = lastHilo.remitente || '';
    const cuerpo = lastHilo.cuerpo || '';
    const tipo = lastHilo.tipo_respuesta || 'comentario';
    const secuencia = lastHilo.secuencia || 0;

    const limpiarCuerpo = (str: string) => {
      return str
        .replace(/\n/g, "\\n")  // Escapa saltos de línea reales
        .replace(/\r/g, "\\r")  // Escapa retornos de carro
        .replace(/\t/g, "\\t"); // Escapa tabulaciones
    };


    const cuerpoEscapado = limpiarCuerpo(lastHilo.cuerpo || '');
    let id_referencia_docString = correoActualizado.workflow.id_referencia_doc;
    let fechaactual = new Date().toISOString();

    const endpoint = `v1/api/crud:${this.activeConnection.hash}`;
    //array##${miga_id}
    const payload = {
      "funcion": 'SDC_UMailThread',
      "parametros": `0array##${id_referencia_docString}array##${id_mensaje}array##${parent_guid}array##${remitente}array##${cuerpoEscapado}array##${tipo}array##${secuencia}array##${fechaactual}`
    };

    console.log(payload);
    return invoke('api_post_request', {
      ip: this.activeConnection.ip_address,
      port: Number(this.activeConnection.port),
      endpoint: endpoint,
      payload: payload,
      hash: this.activeConnection.hash,
      tempAuthToken: this.activeConnection.jwt
    });
  }

  async updateWorkflowStatus(decision: 'APROBADO' | 'RECHAZADO' | 'CERRADO' | 'COMPLETADO' | 'CANCELADO' | 'ATENDIDO' | 'PENDIENTE', msg: MailboxMessage) {
    if (!this.parsedContent?.workflow) return;

    this.appState.setViewerLoading(true);
    try {
      this.parsedContent.workflow.estado = decision;
      this.parsedContent.workflow.requiere_accion = false; // Finalizar ciclo de acción

      const statusText = decision === 'APROBADO' || decision === 'COMPLETADO' ? 'AUTORIZADO' : (decision === 'RECHAZADO' ? 'DENEGADO' : decision);

      const nuevoHilo = {
        id_mensaje: crypto.randomUUID(),
        remitente: `${this.authorProfile.usuario}@${this.authorProfile.sistema}`.toLowerCase(),
        cuerpo: `<div style="padding: 15px; background: #f8fafc; border-radius: 8px; border-left: 4px solid #10b981;">
                   <p style="margin: 0; font-weight: 700; color: #1e293b;">Protocolo de Cierre Ejecutado</p>
                   <p style="margin: 5px 0 0; color: #64748b;">La autoridad ha dictaminado estado final: <strong style="color: #059669;">${statusText}</strong>.</p>
                 </div>`,
        timestamp: new Date().toISOString(),
        tipo_respuesta: (decision === 'APROBADO' || decision === 'COMPLETADO') ? 'aprobacion' : 'rechazo' as const
      };

      if (!this.parsedContent.hilos) this.parsedContent.hilos = [];
      this.parsedContent.hilos.push(nuevoHilo);

      // 1. Send the new thread node as a reply to the network via UPSERT
      await this.upsertCorreoWorkflow(this.parsedContent);

      // 2. Notify participants of the status update
      const syncRecipients = [msg.author, msg.responsible].filter((u): u is string => !!u);
      this.notifyRecipientsOfSync(syncRecipients, this.parsedContent.workflow.id_referencia_doc);

      // 2. Perform the localized CRUD UPDATE
      if (this.activeConnection?.hash) {
        const endpoint = `v1/api/crud:${this.activeConnection.hash}`;
        const payload = {
          "funcion": 'SDC_UUsers',
          "valores": JSON.stringify({
            "coleccion": "comunicaciones_internas",
            "operacion": "UPDATE",
            "filtro": { "id": this.parsedContent.id },
            "datos": {
              "workflow.estado": decision,
              "workflow.requiere_accion": false,
              "ultima_modificacion": new Date().toISOString()
            }
          })
        };

        await invoke('api_post_request', {
          ip: this.activeConnection.ip_address,
          port: Number(this.activeConnection.port),
          endpoint: endpoint,
          payload: payload,
          hash: this.activeConnection.hash,
          tempAuthToken: this.activeConnection.jwt
        });
      }

      // 3. Update local SQLite database (upsert por sid, sin perder adjuntos)
      const updatedContentString = JSON.stringify(this.parsedContent);
      msg.content = updatedContentString;
      msg.status = (decision === 'APROBADO' || decision === 'COMPLETADO') ? 'Approved' : 'Rejected';

      await this.securityService.updateMailboxFullBySid(msg.sid, msg.status, updatedContentString, `Workflow ${decision}`);
      this.audit('WORKFLOW_DECISION', this.parsedContent?.workflow?.id_referencia_doc || msg.sid, { decision, sid: msg.sid });
      this.audioService.playSound(decision === 'APROBADO' || decision === 'COMPLETADO' ? 'workflow_approve' : 'workflow_reject');

      this.snapService.show(`Flujo marcado como ${decision}`, undefined, 'success');
      this.appState.setViewerLoading(false);
      await this.loadMessages();

      const reloaded = this.messages.find(m => m.sid === msg.sid);
      if (reloaded) this.selectMessage(reloaded);

    } catch (error) {
      console.error("Error validando flujo de trabajo", error);
    } finally {
      this.appState.setViewerLoading(false);
    }
  }

  applyTemplate(type: string) {
    if (!type || !MAIL_TEMPLATES[type]) return;

    const data: TemplateData = {
      user: this.authorProfile.nombre || 'Personal Autorizado',
      cargo: this.authorProfile.cargo || 'Funcionario',
      date: new Date().toLocaleDateString()
    };

    const templateHtml = MAIL_TEMPLATES[type](data);
    if (templateHtml) {
      this.editorMode = 'html';
      this.formatSource = '';
      this.docLayout = {
        ...this.docLayout,
        isDocumentMode: true,
        pageSize: this.docLayout.pageSize === 'fluid' ? 'letter' : this.docLayout.pageSize,
      };
      this.editorContent = templateHtml;
      this.editorInitialContent = templateHtml;
      this.saveDraft();
    }
  }

  setDocumentMode(active: boolean) {
    if (active && this.editorMode !== 'html') {
      this.setEditorMode('html');
    }
    this.docLayout = {
      ...this.docLayout,
      isDocumentMode: active,
      pageSize: active && this.docLayout.pageSize === 'fluid' ? 'letter' : this.docLayout.pageSize,
    };
    if (!active) {
      this.isBodyFullscreen = false;
    }
    this.saveDraft();
  }

  onDocLayoutChange(nextLayout: DocLayoutMeta) {
    this.docLayout = { ...nextLayout };
    if (!nextLayout.isDocumentMode && this.isBodyFullscreen) {
      this.isBodyFullscreen = false;
    }
    this.saveDraft();
  }

  onDocStatsChange(stats: { charCount: number; wordCount: number; pageCount: number }) {
    this.editorCharCount = stats.charCount;
    this.editorWordCount = stats.wordCount;
    this.totalDocPages = stats.pageCount;
  }

  toggleBodyFullscreen(explicit?: boolean) {
    this.isBodyFullscreen = explicit !== undefined ? explicit : !this.isBodyFullscreen;
  }

  async printCurrentTemplate(options?: {
    mode?: 'preview' | 'sse-attach';
    html?: string;
    layout?: Partial<DocLayoutMeta>;
  }) {
    if (this.isGeneratingPdf) return;
    this.isGeneratingPdf = true;
    try {
      let sourceHtml = options?.html || '';
      let layoutMeta: Partial<DocLayoutMeta> | null = options?.layout || null;
      let docTitle = 'Documento_Sandra';

      if (this.isComposing && !options?.html) {
        sourceHtml = this.editorMode === 'html'
          ? this.editorContent
          : this.mailFormat.flattenToHtml(this.editorMode as BodyFormat, this.formatSource);
        layoutMeta = this.docLayout;
        docTitle = this.newMessage.sid?.trim() || 'Documento_Sandra';
      } else if (!sourceHtml && this.selectedMessage) {
        sourceHtml = this.getMessageRawBody() || this.selectedMessage.content || '';
        layoutMeta = this.getMessageDocLayout();
        docTitle = this.getMessageSubject(this.selectedMessage.content) || this.selectedMessage.sid || 'Mensaje_Recibido';
      }

      const pdfRes = await this.docPdfExporter.generatePdf(sourceHtml, layoutMeta, docTitle);

      if (options?.mode === 'sse-attach') {
        const pin = window.prompt('Defina el PIN de desbloqueo para el PDF Blindado (.SSE):', '1234');
        if (!pin) return;
        const savedPath = await this.docPdfExporter.saveAsProtectedSse(
          pdfRes,
          pin.trim(),
          this.authorProfile?.nombre || this.currentAuthorName
        );
        if (savedPath) {
          if (this.isComposing) {
            await this.processFileUpload(savedPath);
            this.snapService.show('PDF Blindado (.SSE) generado y adjuntado al correo', undefined, 'success');
          } else {
            this.snapService.show(`PDF Blindado (.SSE) guardado en ${savedPath}`, undefined, 'success');
          }
        }
        return;
      }

      const blobUrl = URL.createObjectURL(pdfRes.blob);
      const safeUrl = this.sanitizer.bypassSecurityTrustResourceUrl(blobUrl);
      this.isBodyFullscreen = false;
      if (this.isComposing) this.saveDraft();

      this.appState.addTab({
        id: `pdf-preview-${Date.now()}`,
        name: pdfRes.fileName,
        icon: 'fas fa-file-pdf',
        type: 'pdf-viewer',
        isProtected: false,
        content: safeUrl,
        mimeType: 'application/pdf',
        showToolbar: true,
      });
    } catch (e) {
      this.showTopRightToast('Error al generar PDF', String((e as any)?.message || e), 'error');
    } finally {
      this.isGeneratingPdf = false;
    }
  }

  // --- Enhanced Attachment Logic ---
  async attachFromPC() {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: true,
        filters: [{ name: 'Documentos', extensions: ['pdf', 'sse', 'gpg', 'csv', 'txt', 'png', 'jpg'] }]
      });

      if (selected && Array.isArray(selected)) {
        for (const path of selected) {
          await this.processFileUpload(path);
        }
      } else if (selected && typeof selected === 'string') {
        await this.processFileUpload(selected);
      }
    } catch (e) {
      console.error("Error seleccionando archivos de PC", e);
    }
  }

  attachFromSecureViewer() {
    this.showSecureVaultModal = true;
    this.loadHistory();
  }

  async processFileUpload(filePath: string) {
    const fileName = filePath.split(/[\\/]/).pop() || filePath;
    const ext = fileName.split('.').pop()?.toUpperCase() || 'FILE';
    const attachmentId = 'att-' + Math.random().toString(36).substring(7);

    const newAtt: any = {
      id: attachmentId,
      name: fileName,
      path: filePath,
      status: 'PENDING', // START AS PENDING
      progress: 0,
      remoteCode: null,
      source: 'LOCAL',
      type: ext,
      extension: ext,
      size: 'Local'
    };
    this.newMessage.attachments.push(newAtt);
    this.generateDocumentSummary(newAtt);
    this.saveDraft();
    this.verifyAttachmentCertification(filePath);
    void this.validateAndUploadAttachment(newAtt);
  }

  topRightToasts: Array<{ id: string; title: string; message: string; type: 'error' | 'warning' | 'success' | 'info' }> = [];

  showTopRightToast(title: string, message: string, type: 'error' | 'warning' | 'success' | 'info' = 'error') {
    const id = 'toast-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    this.topRightToasts = [{ id, title, message, type }, ...this.topRightToasts].slice(0, 4);
    if (type === 'error' || type === 'warning') {
      this.audioService.playSound(type);
    }
    setTimeout(() => this.dismissTopRightToast(id), 7000);
  }

  dismissTopRightToast(id: string) {
    this.topRightToasts = this.topRightToasts.filter((t) => t.id !== id);
  }

  async validateAndUploadAttachment(att: any) {
    const report = await this.runAttachmentGuard(att);
    if (report && report.blocks.length > 0) {
      att.status = 'ERROR';
      att.errorDetail = report.blocks[0].message;
      return;
    }
    if (this.activeConnection?.ip_address) {
      try {
        await this.performDeferredUpload(att, () => {});
        this.saveDraft();
      } catch (e: any) {
        const msg = e?.message || String(e);
        att.status = 'ERROR';
        att.errorDetail = msg;
        this.showTopRightToast(`Fallo al cargar ${att.name}`, msg, 'error');
      }
    }
  }

  async retryAttachmentUpload(att: any, event?: Event) {
    if (event) event.stopPropagation();
    await this.validateAndUploadAttachment(att);
  }

  async verifyAttachmentCertification(path: string) {
    try {
      const result = await invoke<any>('verify_file_seal', { filePath: path });
      if (result && result.status === 'VALID') {
        this.certificationMap.set(path, result);
        console.log("Certification found for attachment:", path, result);
      } else {
        this.certificationMap.delete(path);
      }
    } catch (e) {
      console.warn("Cert verify failed for attachment", e);
      this.certificationMap.delete(path);
    }
  }

  selectSecureDoc(doc: any) {
    const ext = doc.file_name.split('.').pop()?.toLowerCase() || 'file';
    const newAtt: any = {
      name: doc.file_name,
      type: ext.toUpperCase(),
      extension: ext.toUpperCase(),
      size: doc.file_size || 'Vault',
      date: doc.opened_at || doc.date || '',
      source: 'VAULT',
      path: doc.file_path,
      status: 'PENDING', // CAMBIADO DE 'DONE' A 'PENDING' PARA ACTIVAR CICLO DE FIRMA Y SUBIDA
      remoteCode: doc.remote_code || null,
      icon: this.getFileTypeConfig(doc.file_name).icon
    };
    this.newMessage.attachments.push(newAtt);
    this.generateDocumentSummary(newAtt);
    this.saveDraft();
    this.verifyAttachmentCertification(doc.file_path);
    void this.validateAndUploadAttachment(newAtt);
    this.closeSecureVaultModal();
  }

  openCertificationDetails(att: any, event: Event) {
    event.stopPropagation();
    const cert = this.certificationMap.get(att.path);
    if (cert) {
      this.selectedCertification = cert;
      this.selectedCertification.fileName = att.name;
      this.showCertificationModal = true;
    }
  }

  closeCertificationModal() {
    this.showCertificationModal = false;
    this.selectedCertification = null;
  }

  closeSecureVaultModal() {
    this.showSecureVaultModal = false;
    this.viewerSearchText = '';
  }

  async uploadToGlobal() {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        filters: [{ name: 'Documentos', extensions: ['pdf', 'sse', 'gpg', 'csv', 'txt', 'png', 'jpg'] }]
      });

      if (selected && typeof selected === 'string') {
        const fileName = selected.split(/[\\/]/).pop() || selected;
        // Simular registro en historial como Global
        await invoke('add_document_history', {
          fileName: fileName,
          filePath: selected,
          fileSize: 'Local',
          remoteCode: '',
          source: 'GLOBAL',
          userLogin: this.securityService.getCurrentUserLogin()
        });
        await this.loadHistory();
      }
    } catch (e) {
      console.error("Error subiendo a global", e);
    }
  }

  previewSecureAttachment(att: any) {
    this.openAttachment(att);
  }

  async attachDocument() {
    await this.attachFromPC();
  }

  parseJsonContent(content: string): any {
    try {
      const cleaned = content.trim();
      if ((cleaned.startsWith('{') && cleaned.endsWith('}')) ||
        (cleaned.startsWith('[') && cleaned.endsWith(']'))) {
        return JSON.parse(cleaned);
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  getSafeHtml(html: string) {
    if (!html) return '';
    return this.sanitizer.bypassSecurityTrustHtml(this.mailFormat.sanitizeDocumentHtml(html));
  }

  toggleTrace() {
    this.showTrace = !this.showTrace;
    if (this.showTrace) this.loadAuditTimeline();
  }

  isObject(val: any): boolean {
    return val !== null && typeof val === 'object';
  }

  getObjectKeys(obj: any): string[] {
    return Object.keys(obj);
  }

  async updateMessageStatus(msg: MailboxMessage, status: string) {
    try {
      await this.securityService.updateMailboxStatus(msg.id, status, msg.tracking_info);
      await this.loadMessages();
      if (this.selectedMessage && this.selectedMessage.id === msg.id) {
        this.selectedMessage.status = status as any;
      }
    } catch (e) {
      console.error('Failed to update status', e);
    }
  }

  getStatusClass(status: string): string {
    switch (status) {
      case 'Approved':
      case 'Completed': return 'status-approved';
      case 'Rejected': return 'status-rejected';
      case 'Read': return 'status-read';
      case 'Cancelled': return 'status-cancelled';
      case 'Archived': return 'status-archived';
      default: return 'status-pending';
    }
  }

  getStatusIcon(status: string): string {
    switch (status) {
      case 'Approved':
      case 'Completed': return 'fas fa-check-circle';
      case 'Rejected': return 'fas fa-times-circle';
      case 'Read': return 'fas fa-envelope-open';
      case 'Cancelled': return 'fas fa-minus-circle';
      case 'Archived': return 'fas fa-archive';
      default: return 'fas fa-clock';
    }
  }

  getFileTypeConfig(fileName: string) {
    const ext = fileName.toLowerCase().split('.').pop() || '';

    const configs: { [key: string]: { icon: string, colorClass: string, isMascot?: boolean } } = {
      'pdf': { icon: 'far fa-file-pdf', colorClass: 'icon-pdf' },
      'csv': { icon: 'fas fa-file-csv', colorClass: 'icon-csv' },
      'xls': { icon: 'fas fa-file-excel', colorClass: 'icon-excel' },
      'xlsx': { icon: 'fas fa-file-excel', colorClass: 'icon-excel' },
      'zip': { icon: 'fas fa-file-archive', colorClass: 'icon-zip' },
      'rar': { icon: 'fas fa-file-archive', colorClass: 'icon-zip' },
      '7z': { icon: 'fas fa-file-archive', colorClass: 'icon-zip' },
      'sse': { icon: '', colorClass: '', isMascot: true },
      'png': { icon: 'fas fa-file-image', colorClass: 'icon-img' },
      'jpg': { icon: 'fas fa-file-image', colorClass: 'icon-img' },
      'jpeg': { icon: 'fas fa-file-image', colorClass: 'icon-img' },
      'txt': { icon: 'fas fa-file-alt', colorClass: 'icon-txt' },
    };

    return configs[ext] || { icon: 'fas fa-shield-alt', colorClass: 'icon-protected' };
  }

  getFileExtension(fileName: string): string {
    return fileName.split('.').pop()?.toUpperCase() || 'FILE';
  }

  translateStatus(status: string): string {
    switch (status) {
      case 'Approved': return 'Aprobado';
      case 'Completed': return 'Completado';
      case 'Rejected': return 'Rechazado';
      case 'Read': return 'Leído';
      case 'Pending': return 'Pendiente';
      case 'Cancelled': return 'Cancelado';
      case 'Archived': return 'Archivado';
      default: return status;
    }
  }

  // --- Attachment Helpers ---

  isAttachmentDownloaded(att: any): boolean {
    if (!att) return false;
    // Prioridad 1: Si tiene path local es que ya se descargó o se envió desde aquí
    if (!!att.path && !att.path.startsWith('v1/api')) return true;

    // Prioridad 2: Si estamos en la bandeja de salida, el archivo SIEMPRE es local
    if (this.mailboxDirection === 'outbox') return true;

    // Prioridad 3: Verificar en el historial de boveda por remote_code
    if (att.remote_code) {
      return this.history.some(h => h.remote_code === att.remote_code);
    }

    return false;
  }

  hasPendingDownloads(msg: MailboxMessage): boolean {
    if (!msg || !msg.content) return false;
    try {
      const parsed = JSON.parse(msg.content);
      const atts = parsed?.message_envelope?.attachments || parsed?.payload?.attachments || [];
      if (!Array.isArray(atts)) return false;

      const authorId = parsed?.message_envelope?.author?.split('@')[0]?.toLowerCase();
      if (authorId === this.authorProfile.usuario.toLowerCase()) {
        return false; // El emisor local nunca tiene descargas pendientes de sus propios archivos
      }

      return atts.some(att => !this.isAttachmentDownloaded(att));
    } catch { return false; }
  }

  hasPayrollPayload(msg: MailboxMessage): boolean {
    if (!msg || msg.author !== 'Ejecución de Función' || !msg.tracking_info) return false;
    try {
      const payload = JSON.parse(msg.tracking_info);
      const hasTracking = !!(payload.trackingId || payload.tracking_id);
      const hasId = !!(payload.id || payload.id_nomina || payload.idNomina);
      return hasTracking && hasId;
    } catch {
      return false;
    }
  }

  getPayrollPayloadData(msg: MailboxMessage): any {
    if (!msg || !msg.tracking_info) return null;
    try {
      const payload = JSON.parse(msg.tracking_info);
      return {
        id: payload.id || payload.id_nomina || payload.idNomina,
        trackingId: payload.trackingId || payload.tracking_id
      };
    } catch {
      return null;
    }
  }

  async downloadPayrollFromMail(msg: MailboxMessage) {
    const data = this.getPayrollPayloadData(msg);
    if (!data) return;

    if (!this.activeConnection) {
      this.errorMessage = "No hay una conexión activa para descargar.";
      this.showErrorModal = true;
      return;
    }

    const taskId = `dl_${data.id}_${data.trackingId}`;
    this.downloadingStatus.set(taskId, 0);

    const unlisten = await listen('secure-download-progress', (event: any) => {
      if (event.payload.id === taskId) {
        this.downloadingStatus.set(taskId, event.payload.progress);
      }
    });

    try {
      const resultPath = await invoke<string>("procesar_descarga_segura", {
        idNomina: String(data.id),
        trackingId: String(data.trackingId),
        ip: this.activeConnection.ip_address,
        port: Number(this.activeConnection.port),
        hash: this.activeConnection.hash || "",
        tempAuthToken: this.activeConnection.jwt || null
      });

      this.snapService.show("Descarga Finalizada", undefined, "success");
      console.log("Archivos guardados en:", resultPath);

      // Refresh history
      await this.loadHistory();

    } catch (error: any) {
      console.error("Error en descarga segura:", error);
      this.errorMessage = typeof error === 'string' ? error : (error.message || "Error al procesar la descarga de nómina.");
      this.showErrorModal = true;
    } finally {
      unlisten();
      this.downloadingStatus.delete(taskId);
    }
  }

  async downloadAttachment(att: any, msg: MailboxMessage) {
    if (this.isAttachmentDownloaded(att)) {
      this.openAttachment(att);
      return;
    }

    const parsedContent = this.parseJsonContent(msg.content);
    const guid = parsedContent?.manifest?.hash || this.getMessageGuid(msg.content);
    if (!guid) {
      console.error("No GUID or Hash found for message, cannot download");
      return;
    }

    try {
      console.log("Downloading attachment:", att);
      console.log("Message GUID:", guid);
      console.log("Remote Code:", att.remote_code);

      this.downloadingStatus.set(att.remote_code, 0);
      const localPath = await invoke('mailbox_download_attachment', {
        ip: this.activeConnection.ip_address,
        port: Number(this.activeConnection.port),
        hash: this.activeConnection.hash,
        tempAuthToken: this.activeConnection.jwt,
        messageGuid: guid,
        remoteCode: att.remote_code,
        fileName: att.name,
        userLogin: this.securityService.getCurrentUserLogin() || 'persona'
      }) as string;

      console.log("Download complete:", localPath);

      const safeToOpen = await this.scanReceivedAttachment(att, localPath, msg);
      if (!safeToOpen) {
        this.downloadingStatus.delete(att.remote_code);
        return;
      }

      // Refresh history to ensure the local index knows about the new file
      await this.loadHistory();

      // Guardar el nombre limpio en la DB local (esto ya funcionaba antes)
      const cleanName = att.name.replace(/\.zst$|\.gz$|\.zip$/i, '');
      if (att.name !== cleanName) {
        let found = false;
        if (parsedContent.message_envelope?.attachments) {
          const a = parsedContent.message_envelope.attachments.find((x: any) => x.remote_code === att.remote_code);
          if (a) { a.name = cleanName; found = true; }
        }
        if (!found && parsedContent.payload?.documents) {
          const a = parsedContent.payload.documents.find((x: any) => x.remote_code === att.remote_code);
          if (a) { a.name = cleanName; found = true; }
        }
        if (!found && parsedContent.attachments) {
          const a = parsedContent.attachments.find((x: any) => x.remote_code === att.remote_code);
          if (a) { a.name = cleanName; found = true; }
        }

        if (found) {
          msg.content = JSON.stringify(parsedContent);
          await this.securityService.updateMailboxFullBySid(msg.sid, msg.status, msg.content, msg.tracking_info);
          att.name = cleanName;
        }
      }

      // Auto-open after download with the correct path
      const updatedAtt = { ...att, path: localPath, source: 'VAULT' };
      this.openAttachment(updatedAtt);

    } catch (e) {
      console.error("Error downloading attachment", e);
      this.downloadingStatus.delete(att.remote_code);
    }
  }

  async scanReceivedAttachment(att: any, localPath: string, msg: MailboxMessage): Promise<boolean> {
    try {
      const report = await this.mailGuard.validateAttachment(localPath, att.name || 'documento');
      const guid = this.getMessageGuid(msg.content) || msg.sid;
      if (report.blocks.length > 0) {
        this.audit('THREAT_DETECTED', guid, {
          sid: msg.sid,
          attachment: att.name,
          codes: report.blocks.map(b => b.code),
          messages: report.blocks.map(b => b.message)
        });
        try {
          await this.securityService.setMailboxQuarantine(msg.sid, this.currentUserLogin, true);
          msg.quarantined = true;
        } catch (e) {
          console.warn('No se pudo marcar cuarentena:', e);
        }
        this.audioService.playSound('validation_error');
        this.snapService.show(`Adjunto en cuarentena: ${att.name} — ${report.blocks[0].message}`, undefined, 'error');
        this.loadMessages();
        return false;
      }
      if (report.warnings.length > 0) {
        this.audit('SEAL_FAILED', guid, { sid: msg.sid, attachment: att.name, warnings: report.warnings.map(w => w.code) });
        this.snapService.show(`Advertencia de seguridad en ${att.name}: ${report.warnings[0].message}`, undefined, 'warning');
      } else {
        this.audit('SEAL_VERIFIED', guid, { sid: msg.sid, attachment: att.name, sha256: report.meta?.sha256 || null });
        this.audioService.playSound('seal_verified');
      }
      return true;
    } catch (e) {
      console.warn('[MailGuard] Error escaneando adjunto recibido', e);
      return true;
    }
  }

  sdrCeremonyModal = {
    show: false,
    att: null as any,
    path: '',
    fileName: '',
    vaultUnlocked: false,
    passphrase: '',
    showPassphrase: false,
    isProcessing: false,
    isForeignVault: false,
    signatureInfo: '',
    decryptedPath: '',
    errorMsg: '',
    step: 'unlock' as 'unlock' | 'done',
  };

  async startSdrCeremony(att: any, path: string, fileName: string) {
    let vaultUnlocked = false;
    let isForeignVault = false;
    let signatureInfo = '';
    try {
      const st: any = await invoke('keys_vault_status');
      vaultUnlocked = !!st?.unlocked;
    } catch {
      vaultUnlocked = false;
    }
    if (vaultUnlocked) {
      try {
        const hdr: any = await invoke('keys_explorer_header', { targetPath: path, action: 'inspect' });
        isForeignVault = hdr?.signature_valid === false || !!hdr?.foreign_vault;
        signatureInfo = hdr?.signature || '';
      } catch {
        // header opcional
      }
    }

    this.sdrCeremonyModal = {
      show: true,
      att,
      path,
      fileName,
      vaultUnlocked,
      passphrase: '',
      showPassphrase: false,
      isProcessing: false,
      isForeignVault,
      signatureInfo,
      decryptedPath: '',
      errorMsg: '',
      step: 'unlock',
    };
    this.audioService.playSound(isForeignVault ? 'warning' : 'alert');
    this.cdr.detectChanges();
  }

  closeSdrCeremony() {
    this.sdrCeremonyModal.show = false;
    this.sdrCeremonyModal.passphrase = '';
  }

  async executeSdrCeremony() {
    const m = this.sdrCeremonyModal;
    if (m.isProcessing) return;
    m.errorMsg = '';
    m.isProcessing = true;
    try {
      if (!m.vaultUnlocked) {
        if (!m.passphrase.trim()) {
          m.errorMsg = 'Ingresa la clave de la bóveda para desencriptar el documento.';
          m.isProcessing = false;
          return;
        }
        const unlockRes: any = await invoke('keys_vault_unlock', { passkey: m.passphrase });
        m.vaultUnlocked = !!unlockRes?.unlocked || true;
        try {
          const hdr: any = await invoke('keys_explorer_header', { targetPath: m.path, action: 'inspect' });
          m.isForeignVault = hdr?.signature_valid === false || !!hdr?.foreign_vault;
          m.signatureInfo = hdr?.signature || '';
        } catch {}
      }

      const opened = await this.openSdrWithPreview(m.path, m.fileName, m.att);
      if (opened) {
        this.audit('SDR_DECRYPT', this.selectedMessage?.sid || 'VAULT', {
          file: m.fileName,
          mode: 'in-memory-preview',
          foreignVault: m.isForeignVault,
        });
        this.audioService.playSound('seal_verified');
        this.showTopRightToast('Archivo .SDR desencriptado', 'Traza forense registrada correctamente.', 'success');
        this.closeSdrCeremony();
      }
    } catch (e: any) {
      const msg = e?.message || String(e);
      m.errorMsg = m.isForeignVault
        ? `No se pudo desencriptar con tu bóveda actual (firmado por otra bóveda). Usa el Explorador de Bóveda para gestionar su clave. (${msg})`
        : `No se pudo desencriptar el archivo .SDR: ${msg}`;
      this.audioService.playSound('error');
    } finally {
      m.isProcessing = false;
      this.cdr.detectChanges();
    }
  }

  async openSdrWithPreview(path: string, displayName: string, att?: any): Promise<boolean> {
    let res: any;
    try {
      res = await invoke<any>('keys_explorer_preview_local', {
        path,
        archiveEntry: null,
        ssePin: null,
      });
    } catch (primaryErr) {
      // Si la bóveda activa no pudo descifrar (ej. documento firmado por otra bóveda), probar Banco de Llaves Externas
      const extRes = await invoke<any>('keys_external_test_decrypt', {
        path,
        keyId: null,
      });
      res = extRes?.preview;
      if (extRes?.matched_label) {
        this.showTopRightToast(
          'Llave externa aplicada',
          `Descifrado con "${extRes.matched_label}" (${extRes.matched_key_tag}).`,
          'info',
        );
      }
    }

    const innerName = (res?.filename || res?.name || displayName || 'documento')
      .replace(/\.(sdr|sdrpack)$/i, '');
    const tabId = `sdr-${att?.id || Date.now()}-${innerName}`;

    if (res?.kind === 'pdf' && res?.base64) {
      const binary = atob(res.base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/pdf' });
      const content = this.sanitizer.bypassSecurityTrustResourceUrl(URL.createObjectURL(blob));
      this.appState.addTab({
        id: tabId,
        name: innerName,
        icon: 'fas fa-file-pdf',
        type: 'pdf-viewer',
        isProtected: false,
        content,
        mimeType: 'application/pdf',
        filePath: path,
        showToolbar: true,
      });
      return true;
    }

    if (res?.kind === 'image' && res?.base64) {
      const mime = res?.mime || 'image/png';
      const binary = atob(res.base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: mime });
      const content = this.sanitizer.bypassSecurityTrustResourceUrl(URL.createObjectURL(blob));
      this.appState.addTab({
        id: tabId,
        name: innerName,
        icon: 'fas fa-image',
        type: 'file-viewer',
        content,
        mimeType: mime,
        isProtected: false,
        filePath: path,
      });
      return true;
    }

    if (res?.kind === 'text' || (res?.text !== undefined && res?.text !== null && res?.kind !== 'pdf' && res?.kind !== 'image')) {
      this.appState.addTab({
        id: tabId,
        name: innerName,
        icon: 'fas fa-file-alt',
        type: 'file-viewer',
        content: undefined,
        mimeType: res?.mime || 'text/plain',
        isProtected: false,
        filePath: path,
        txtContent: res?.text || '',
      });
      return true;
    }

    this.showTopRightToast(
      'Contenedor .SDR listo',
      `El archivo "${innerName}" es un paquete/binario; ábrelo desde el Explorador de Bóveda.`,
      'info',
    );
    return false;
  }

  goToVaultExplorer() {
    this.closeSdrCeremony();
    this.appState.setActiveTab('keys');
  }

  openDecryptedSdrFile() {
    const outPath = this.sdrCeremonyModal.decryptedPath;
    if (!outPath) return;
    const fileName = outPath.split(/[\\/]/).pop() || 'documento';
    const ext = fileName.split('.').pop()?.toUpperCase() || 'FILE';
    this.closeSdrCeremony();
    void this.openAttachment({
      name: fileName,
      path: outPath,
      source: 'LOCAL',
      type: ext,
      extension: ext,
      status: 'DONE',
    });
  }

  async openAttachment(att: any) {
    this.appState.setViewerLoading(true);
    // Pequeño delay para permitir que Angular renderice el overlay antes del procesamiento pesado
    await new Promise(resolve => setTimeout(resolve, 100));
    try {
      // 0. Limpiar nombre de .zst para visor y metadatos
      let cleanName = (att.name || 'documento').replace(/\.zst$|\.gz$|\.zip$/i, '');
      let rawExt = (att.extension || att.type || '').toUpperCase();

      if (rawExt === 'ZST' || rawExt === '.ZST') {
        rawExt = cleanName.split('.').pop()?.toUpperCase() || 'FILE';
      }

      const ext = rawExt;
      let path = att.transfer_info?.path || att.path || att.file_path;

      // Si sabemos que está descargado (en el buzón), buscar SIEMPRE en el historial local por remote_code
      // para evitar punteros a UUIDs temporales o incorrectos
      if (att.remote_code) {
        const historyItem = this.history.find(h => h.remote_code === att.remote_code);
        if (historyItem && historyItem.file_path) {
          const historyPath = historyItem.file_path;
          if (path !== historyPath) {
            console.log(`Puntero de archivo corregido por historial (${att.remote_code}): ${path} -> ${historyPath}`);
            path = historyPath;
          }
        }
      }

      // NORMALIZACIÓN DE RUTA: Si la ruta contiene sandra_vault, asegurar que coincida con el usuario actual
      if (path && path.includes('sandra_vault')) {
        try {
          const parts = path.split(/[/\\]/);
          const vaultIdx = parts.indexOf('sandra_vault');
          if (vaultIdx !== -1 && vaultIdx + 1 < parts.length) {
            let fileName = parts[vaultIdx + 1];

            // Si tenemos remote_code, NO SOBRESCRIBIR si somos el remitente que adjuntó el original
            const isSender = this.selectedMessage && this.selectedMessage.author && this.authorProfile.usuario.toLowerCase() === this.selectedMessage.author.split('@')[0].toLowerCase();

            if (att.remote_code && !isSender) {
              const vaultExt = fileName.split('.').pop() || '';
              // Limpiar .zst del código remoto para coincidir con el guardado en Rust
              const cleanRC = att.remote_code.replace(/\.zst/gi, '');
              const rcBase = cleanRC.split('.')[0];
              fileName = vaultExt && vaultExt.toLowerCase() !== 'zst' ? `${rcBase}.${vaultExt}` : rcBase;
            }

            const currentDataDir = await appDataDir();

            // Intentar normalizar la ruta base
            const normalizedPath = await join(currentDataDir, 'sandra_vault', fileName);

            // Verificación extra: si el archivo físico tiene extensión pero la ruta no, o viceversa, corregir
            if (path !== normalizedPath) {
              console.log(`Normalizando ruta de bóveda: ${path} -> ${normalizedPath}`);
              path = normalizedPath;
            }
          }
        } catch (pathErr) {
          console.warn("Error normalizando ruta de bóveda:", pathErr);
        }
      }

      const isImage = ['PNG', 'JPG', 'JPEG', 'GIF'].includes(ext);
      const isPDF = ext === 'PDF';
      const isSSE = ext === 'SSE';
      const isSDR = ext === 'SDR' || ext === 'SDRPACK' || cleanName.toLowerCase().endsWith('.sdr') || cleanName.toLowerCase().endsWith('.sdrpack');

      if (isSDR) {
        if (!path) {
          this.appState.setViewerLoading(false);
          this.showTopRightToast('Archivo no disponible localmente', 'Descarga el archivo .SDR antes de abrirlo.', 'warning');
          return;
        }
        try {
          const st: any = await invoke('keys_vault_status');
          if (st?.unlocked) {
            const opened = await this.openSdrWithPreview(path, cleanName, att);
            if (opened) {
              this.audit('SDR_DECRYPT', this.selectedMessage?.sid || 'VAULT', {
                file: cleanName,
                mode: 'in-memory-preview',
              });
              this.audioService.playSound('seal_verified');
            }
            this.appState.setViewerLoading(false);
            return;
          }
        } catch {
          // Si falla la vista directa (ej. bóveda cerrada o firma distinta), abrir ceremonia moderna
        }
        this.appState.setViewerLoading(false);
        await this.startSdrCeremony(att, path, cleanName);
        return;
      }

      let mimeType = '';
      if (isPDF || isSSE) mimeType = 'application/pdf';
      else if (ext === 'PNG') mimeType = 'image/png';
      else if (['JPG', 'JPEG'].includes(ext)) mimeType = 'image/jpeg';
      else if (ext === 'GIF') mimeType = 'image/gif';
      else if (ext === 'CSV') mimeType = 'text/csv';
      else if (ext === 'TXT') mimeType = 'text/plain';

      let content: any = null;
      let csvHeaders: string[] = [];
      let csvRows: string[][] = [];
      let txtContent: string | undefined = undefined;
      let txtLines: string[] | undefined = undefined;
      let txtTotalLines: number | undefined = undefined;
      let txtIsTruncated = false;

      // Use Blob strategy for any file that is local/vault to avoid protocol issues (like unsupported URL error)
      const isLocalOrVault = att.source === 'LOCAL' || att.source === 'VAULT' ||
        (att.transfer_info && (att.transfer_info.source === 'LOCAL' || att.transfer_info.source === 'VAULT')) ||
        (path && (path.includes('sandra_vault') || path.includes('AppData'))) ||
        this.isAttachmentDownloaded(att);

      if (att.status === 'PENDING' || att.status === 'UPLOADING' || isLocalOrVault) {
        try {
          let blob: Blob;
          try {
            // Intentar usar comando Rust para saltar restricciones de scope de JS (forbidden path)
            const base64 = await invoke<string>('load_sse_document', { filePath: path });
            const binaryString = atob(base64);
            const bytes = new Uint8Array(binaryString.length);
            for (let i = 0; i < binaryString.length; i++) bytes[i] = binaryString.charCodeAt(i);
            blob = new Blob([bytes], { type: mimeType });
            console.log("Archivo leído exitosamente vía Rust Command.");
          } catch (err) {
            console.warn("Fallo load_sse_document, reintentando con readFile estándar:", err);
            const bytes = await readFile(path);
            blob = new Blob([bytes], { type: mimeType });
          }
          content = this.sanitizer.bypassSecurityTrustResourceUrl(URL.createObjectURL(blob));

          // Procesamiento extra para CSV y TXT (Para integrarse con csv-viewer y file-viewer premium)
          if (ext === 'CSV') {
            try {
              const { header, rows } = await this.fileService.parseCSV(blob);
              csvHeaders = header;
              csvRows = rows;
            } catch (csvErr) { console.error("Error parsing CSV:", csvErr); }
          } else if (ext === 'TXT') {
            try {
              const fullText = await blob.text();
              txtLines = fullText.split(/\r?\n/);
              txtTotalLines = txtLines.length;
              if (txtTotalLines > 1000) {
                txtIsTruncated = true;
                txtContent = txtLines.slice(0, 1000).join("\n");
              } else {
                txtContent = fullText;
              }
            } catch (txtErr) { console.error("Error reading TXT:", txtErr); }
          } else if (ext === 'CSV') {
            // También preparar txtContent como fallback para CSV
            try {
              txtContent = await blob.text();
            } catch (csvTxtErr) { console.error("Error reading CSV as text:", csvTxtErr); }
          }
        } catch (e) {
          console.error("Error reading file for preview via Blob strategy", e);
          // Fallback to convertFileSrc
          content = this.sanitizer.bypassSecurityTrustResourceUrl(convertFileSrc(path));
        }
      } else {
        // For remote or other files
        content = this.sanitizer.bypassSecurityTrustResourceUrl(convertFileSrc(path));
      }

      if (path) {
        this.verifyAttachmentCertification(path);
      }

      if (isSSE || isPDF) {
        this.appState.addTab({
          id: `doc-${att.id}-${cleanName}`,
          name: cleanName,
          icon: isSSE ? 'fas fa-shield-halved' : 'fas fa-file-pdf',
          type: 'pdf-viewer',
          isProtected: isSSE,
          content: content,
          mimeType: mimeType,
          filePath: path,
          showToolbar: true
        });
      } else if (ext === 'CSV') {
        if (csvHeaders.length > 0) {
          this.appState.addTab({
            id: `csv-${att.id}-${cleanName}`,
            name: cleanName,
            icon: 'fas fa-table-list',
            type: 'csv-viewer',
            content: content,
            mimeType: 'text/csv',
            isProtected: false,
            filePath: path,
            csvHeader: csvHeaders,
            csvRows: csvRows,
            showToolbar: true
          });
        } else {
          // Fallback a visor de texto si el parsing de CSV falló
          this.appState.addTab({
            id: `file-${att.id}-${cleanName}`,
            name: cleanName,
            icon: 'fas fa-file-csv',
            type: 'file-viewer',
            content: content,
            mimeType: 'text/plain',
            isProtected: false,
            filePath: path,
            txtContent: "No se pudieron detectar encabezados válidos en el CSV. Mostrando como texto.\n\n" + (txtContent || '')
          });
        }
      } else if (ext === 'TXT' || isImage) {
        this.appState.addTab({
          id: `file-${att.id}-${cleanName}`,
          name: cleanName,
          icon: isImage ? 'fas fa-image' : 'fas fa-file-alt',
          type: 'file-viewer',
          content: content,
          mimeType: mimeType,
          isProtected: false,
          filePath: path,
          txtContent,
          txtLines,
          txtTotalLines,
          txtIsTruncated,
          showToolbar: true
        });
      } else {
        // General Fallback
        this.appState.addTab({
          id: `file-${att.id}-${cleanName}`,
          name: cleanName,
          icon: 'fas fa-file',
          type: 'file-viewer',
          content: content,
          mimeType: mimeType,
          isProtected: false,
          filePath: path,
          showToolbar: true
        });
      }
    } finally {
      this.appState.setViewerLoading(false);
    }
  }

  async loadConfig() {
    this.config = await this.securityService.getSecurityConfig();
  }

  async saveConfig() {
    try {
      await this.securityService.updateSecurityConfig(this.config);
      this.modalService.showGenericModal("Seguridad", "Configuración guardada exitosamente", "success");
    } catch (e) {
      console.error('Error al guardar configuración', e);
    }
  }

  async loadProxyRoutes() {
    this.proxyRoutes = await this.securityService.getProxyRoutes();
  }

  async addProxyRoute() {
    if (!this.newRoute.route_path) return;
    try {
      await this.securityService.createProxyRoute(this.newRoute);
      this.resetProxyForm();
      await this.loadProxyRoutes();
    } catch (e) {
      console.error('Failed to process route', e);
    }
  }

  editProxyRoute(route: ProxyRoute) {
    this.isEditing = true;
    this.newRoute = { ...route };
  }

  cancelEdit() {
    this.resetProxyForm();
  }

  resetProxyForm() {
    this.isEditing = false;
    this.newRoute = { route_path: '', target_database: 'NO', code: '', description: '' };
    this.generateUniqueCode();
  }

  generateUniqueCode() {
    if (!this.isEditing) {
      const randomPart = Math.floor(1000 + Math.random() * 9000);
      const timestampPart = new Date().getTime().toString().slice(-4);
      this.newRoute.code = `SEC-${randomPart}-${timestampPart}`;
    }
  }

  async deleteProxyRoute(route: ProxyRoute) {
    this.deleteType = 'route';
    this.routeToDelete = route;
    this.showDeleteModal = true;
  }

  // =====================
  // CONTACTS MODULE
  // =====================

  loadContactsLocal() {
    try {
      const stored = localStorage.getItem(this.contactStorageKey);
      if (stored) {
        const all = JSON.parse(stored);
        const myId = `${this.authorProfile.usuario}`.toLowerCase();
        this.contacts = all.filter((c: any) => (c.login || '').toLowerCase() !== myId);
      } else {
        this.contacts = [];
      }
    } catch { this.contacts = []; }
  }

  saveContactsLocal() {
    localStorage.setItem(this.contactStorageKey, JSON.stringify(this.contacts));
  }

  async syncContacts() {
    if (this.isContactsSyncing) return;
    this.isContactsSyncing = true;

    // First load local
    this.loadContactsLocal();

    if (!this.activeConnection?.hash) {
      this.isContactsSyncing = false;
      return;
    }

    try {
      const endpoint = `v1/api/crud:${this.activeConnection.hash}`;
      const payload = {
        "funcion": 'SDC_CUsers',
        "parametros": this.contactAppFilter || ''
      };

      const response: any = await invoke('api_post_request', {
        ip: this.activeConnection.ip_address,
        port: Number(this.activeConnection.port),
        endpoint,
        payload,
        hash: this.activeConnection.hash,
        tempAuthToken: this.activeConnection.jwt
      });

      if (response && Array.isArray(response)) {
        // Merge remote data with local, remote takes precedence by login
        const remoteLogins = new Set(response.map((c: any) => (c.login || c.user_name || '').toLowerCase()));
        const localOnly = this.contacts.filter(c => !remoteLogins.has((c.login || '').toLowerCase()));
        const all = [...response, ...localOnly];
        const myId = `${this.authorProfile.usuario}@${this.authorProfile.sistema}`.toLowerCase();
        this.contacts = all.filter(c => (c.login || '').toLowerCase() !== myId);
        this.saveContactsLocal();
      } else if (response && response.data && Array.isArray(response.data)) {
        const myId = `${this.authorProfile.usuario}@${this.authorProfile.sistema}`.toLowerCase();
        this.contacts = response.data.filter((c: any) => (c.login || '').toLowerCase() !== myId);
        this.saveContactsLocal();
      } else if (response && response.msj === 'Ok' && response.contenido) {
        const arr = Array.isArray(response.contenido) ? response.contenido : [];
        const myId = `${this.authorProfile.usuario}@${this.authorProfile.sistema}`.toLowerCase();
        this.contacts = arr.filter((c: any) => (c.login || '').toLowerCase() !== myId);
        this.saveContactsLocal();
      }
    } catch (e) {
      console.warn('Contacts sync error (using local data):', e);
    } finally {
      this.isContactsSyncing = false;
    }
  }

  resetContactPagination() {
    this.contactPage = 1;
  }

  openContactForm() {
    this.editingContactId = null;
    this.contactForm = this.emptyContactForm();
    this.showContactForm = true;
  }

  editContact(contact: any) {
    this.editingContactId = contact.id || null;
    this.contactForm = { ...contact };
    this.showContactForm = true;
  }

  closeContactForm() {
    this.showContactForm = false;
    this.editingContactId = null;
    this.contactForm = this.emptyContactForm();
  }

  saveContact() {
    if (!this.contactForm.login) return;

    // Normalize and search for existing by login
    const targetLogin = (this.contactForm.login || '').trim().toLowerCase();
    const existingIdx = this.contacts.findIndex(c =>
      (c.login || '').trim().toLowerCase() === targetLogin
    );

    if (this.editingContactId) {
      // Direct edit mode
      const idx = this.contacts.findIndex(c => c.id === this.editingContactId);
      if (idx !== -1) {
        this.contacts[idx] = { ...this.contactForm, id: this.editingContactId };
      }
    } else if (existingIdx !== -1) {
      // Sync/Update mode: Duplicate login detected, merge attributes
      this.contacts[existingIdx] = {
        ...this.contacts[existingIdx],
        ...this.contactForm
      };
    } else {
      // New record mode
      const newContact = {
        ...this.contactForm,
        id: Date.now()
      };
      this.contacts.unshift(newContact);
    }

    this.saveContactsLocal();
    this.closeContactForm();
  }

  confirmDeleteContact(contact: any) {
    this.contactToDelete = contact;
    this.showDeleteContactModal = true;
  }

  executeDeleteContact() {
    if (!this.contactToDelete) return;
    this.securityService.playDeleteSound();
    this.contacts = this.contacts.filter(c => c.id !== this.contactToDelete.id);
    this.saveContactsLocal();
    this.showDeleteContactModal = false;
    this.contactToDelete = null;
  }

  getContactInitials(name: string): string {
    if (!name) return '?';
    const parts = name.trim().split(/[\s._-]+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return name.substring(0, 2).toUpperCase();
  }

  sendEmailToContact(contact: any) {
    if (!contact?.login || !contact?.sistema) return;

    // Format target email
    const email = `${contact.login.trim().toLowerCase()}@${contact.sistema.trim().toLowerCase()}`;

    // Switch to mailbox tab
    this.activeTab = 'mailbox';

    // Only reset/start new if we weren't already composing
    if (!this.isComposing) {
      this.startCompose();
    }

    // Add to list if not already present
    if (email && !this.newMessage.selectedRecipients.includes(email)) {
      this.newMessage.selectedRecipients.push(email);
    }
  }

  maskMacAddress(mac: string): string {
    if (!mac) return '';
    const parts = mac.split(':');
    if (parts.length > 3) {
      return `${parts[0]}:${parts[1]}:XX:XX:${parts[parts.length - 2]}:${parts[parts.length - 1]}`;
    }
    // Fallback if not standard MAC
    return mac.length > 8 ? `${mac.substring(0, 5)}...${mac.substring(mac.length - 3)}` : mac;
  }

  private async notifyRecipientsOfSync(recipients: string[], messageId: string) {
    if (!recipients?.length || !this.activeConnection?.hash) return;

    // 1. Mapear destinatarios (logins) a direcciones MAC desde la agenda local
    const macs = recipients.map(r => {
      const login = r.split('@')[0].toLowerCase();
      const contact = this.contacts.find(c => (c.login || c.user_name || '').toLowerCase() === login);
      return contact?.firmadigital?.direccionmac;
    }).filter(m => !!m);

    if (macs.length === 0) return;

    // 2. Consultar IDs de conexión (user_id) para esas MACs
    const macParam = `array##${macs.map(m => `"${m}"`).join(',')}`;
    const crudEndpoint = `v1/api/crud:${this.activeConnection.hash}`;

    try {
      const response: any = await this.sdcService.apiPostRequest(
        this.activeConnection.ip_address,
        Number(this.activeConnection.port),
        crudEndpoint,
        {
          funcion: 'SDC_CUsersMacAddress',
          parametros: macParam
        },
        this.activeConnection.hash,
        this.activeConnection.jwt
      );

      // 3. Despachar señales sdc_sync vía WebSocket para cada usuario online
      if (Array.isArray(response)) {
        for (const item of response) {
          if (item.status === 'online' && item.user_id) {
            console.log("Enviando señal de sincronización a usuario:", item.login, item.user_id);
            await this.sdcService.apiPostRequest(
              this.activeConnection.ip_address,
              Number(this.activeConnection.port),
              'v1/api/sandra_send-message',
              {
                type: 'sdc_sync',
                clientId: item.user_id,
                message: `UPD:${messageId}`,
                from: this.authorProfile.usuario,
                to: item.login || item.nombre_usuario || 'destinatario'
              },
              this.activeConnection.hash,
              this.activeConnection.jwt
            );
          }
        }
      }
    } catch (e) {
      console.warn('Sync notification failed (background trace):', e);
    }
  }

  // --- UI Helpers for Categorization ---
  getThreadType(msg: MailboxMessage): 'workflow' | 'seguimiento' | 'ordinario' | 'notificacion' {
    try {
      const content = JSON.parse(msg.content);
      if (content.tipo_canal) {
        return content.tipo_canal.toLowerCase() as any;
      }
      if (content.workflow) {
        return content.workflow.tipo === 'Seguimiento' ? 'seguimiento' : 'workflow';
      }
    } catch (e) { }
    return 'ordinario';
  }

  getThreadIcon(msg: MailboxMessage): string {
    const type = this.getThreadType(msg);
    switch (type) {
      case 'workflow': return 'fas fa-project-diagram';
      case 'seguimiento': return 'fas fa-info-circle';
      case 'notificacion': return 'fas fa-bell';
      default: return 'fas fa-envelope';
    }
  }

  forwardToSupport() {
    if (!this.selectedMessage) return;

    this.forwardMessage(this.selectedMessage);
    // Pre-fill the recipient with Support destination
    this.newMessage.selectedRecipients = [{ email: 'xterm@app.consola', displayValue: 'xterm@app.consola' }];
    this.snapService.show('Reenviando notificación a Soporte Técnico.', undefined, 'info');
  }

  isForumClosed(): boolean {
    if (!this.parsedContent?.workflow) return false;
    const estado = this.parsedContent.workflow.estado;
    return ['APROBADO', 'RECHAZADO', 'CERRADO', 'COMPLETADO', 'CANCELADO'].includes(estado);
  }


  getMessageClasses(msg: MailboxMessage) {
    return {
      'active': this.selectedMessage?.id === msg.id,
      'unread': !msg.is_read,
      'in-revision': msg.status === 'EN PROCESO' || msg.status === 'PENDIENTE' || msg.status === 'REVISION',
      ['thread-' + this.getThreadType(msg)]: true
    };
  }

  getMessageIndicator(msg: MailboxMessage): string {
    return (this.mailboxDirection === 'outbox' ? msg.responsible : msg.author) || 'Sistema';
  }
}
