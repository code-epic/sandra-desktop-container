import { Component, OnInit, OnDestroy, HostListener } from '@angular/core';
import { CommonModule } from '@angular/common';
import { invoke } from '@tauri-apps/api/core';
import { listen, emit, UnlistenFn } from '@tauri-apps/api/event';
import { FormsModule } from '@angular/forms';
import {
    SecurityService,
    AuthorizationTicket,
    SecurityConfig,
    TlsChannelAssessment,
    SandboxAuditEntry
} from '../../core/services/security.service';
import { AppStateService } from '../../core/services/app-state.service';
import { SnapService } from '../../core/services/snap.service';
import { AudioService } from '../../core/services/audio.service';
import { DesktopApp } from '../../core/services/desktop-apps.service';
import { StorageComponent } from '../../components/storage/storage.component';

interface MonitorSdcConfig {
    access: {
        jwtStorage: 'localStorage' | 'sessionStorage';
        jwtVariableName: string;
    };
}

interface MonitorLog {
    id?: number;
    app_id: string;
    log_type: string;
    message: string;
    source?: string;
    timestamp?: string;
    details?: any;
}

export type AnalyticsTab = 'tickets' | 'logs' | 'sandbox' | 'elements';

@Component({
    selector: 'app-monitor',
    standalone: true,
    imports: [CommonModule, FormsModule, StorageComponent],
    templateUrl: './monitor.component.html',
    styleUrls: ['./monitor.component.css']
})
export class MonitorComponent implements OnInit, OnDestroy {
    activeTab: AnalyticsTab = 'tickets';

    // Menú desplegable de Auditoría Saneada
    showAuditMenu = false;
    isExportingAudit = false;
    auditPreviewOpen = false;
    auditPreviewFormat: 'json' | 'text' = 'json';
    auditPreviewContent = '';
    auditPreviewLoading = false;
    transferFormat: 'json' | 'text' = 'json';

    // Logs Data
    logs: MonitorLog[] = [];
    loading = false;
    filterText = '';
    logTypeFilter = 'all';
    apps: string[] = ['App.SDC'];
    installedAppPolicies: DesktopApp[] = [];
    currentAppFilter = 'all';
    currentUserLogin = 'default';

    // Tickets Data
    tickets: AuthorizationTicket[] = [];
    loadingTickets = false;
    ticketStatusFilter = 'pendiente';
    ticketSearchText = '';
    selectedTicket: AuthorizationTicket | null = null;

    // Sandbox Audit Data
    sandboxEvents: SandboxAuditEntry[] = [];
    loadingSandbox = false;
    sandboxCategoryFilter = 'all';
    sandboxDecisionFilter = 'all';
    sandboxSearchText = '';
    selectedSandboxEvent: SandboxAuditEntry | null = null;

    // Secure Elements (TLS, Vault, Forensic Build Info)
    tlsChannels: TlsChannelAssessment[] = [];
    tlsProbeUrl = 'https://code-epic.com/consola/';
    tlsProbeResult: TlsChannelAssessment | null = null;
    securityPolicy: SecurityConfig | null = null;
    buildInfo: any = null;
    loadingElements = false;

    // Core DB (migrado desde Dashboard)
    dbStats: { connected: boolean; table_count: number; tables: string[]; size_bytes?: number } | null = null;
    showDbModal = false;

    // Modals & Timers
    selectedLog: MonitorLog | null = null;
    isConfirmModalOpen = false;
    isTransferModalOpen = false;
    ticketToDelete: AuthorizationTicket | null = null;
    isDeleteModalOpen = false;

    currentTime: Date = new Date();
    private timeInterval: any;
    private unlistenRefresh?: UnlistenFn;
    private unlistenSandbox?: UnlistenFn;

    constructor(
        private securityService: SecurityService,
        private appState: AppStateService,
        private snapService: SnapService,
        private audioService: AudioService
    ) {}

    @HostListener('document:click')
    onDocumentClick() {
        if (this.showAuditMenu) {
            this.showAuditMenu = false;
        }
    }

    toggleAuditMenu(event: MouseEvent) {
        event.stopPropagation();
        this.showAuditMenu = !this.showAuditMenu;
    }

    async ngOnInit() {
        if (!this.checkAuth()) return;

        await this.loadInstalledApps();
        await this.refreshAll();

        this.unlistenRefresh = await listen('refresh-monitor-data', () => {
            void this.refreshAll();
            if (this.selectedTicket) {
                const updated = this.tickets.find(t => t.auth_id === this.selectedTicket?.auth_id);
                if (updated) {
                    this.selectedTicket = { ...updated };
                }
            }
        });

        this.unlistenSandbox = await listen<SandboxAuditEntry>('sandbox:audit-event', (event) => {
            if (event.payload) {
                this.sandboxEvents = [event.payload, ...this.sandboxEvents].slice(0, 250);
            }
        });

        this.timeInterval = setInterval(() => {
            if (this.activeTab === 'tickets') {
                this.currentTime = new Date();
            }
        }, 1000);
    }

    private checkAuth(): boolean {
        const configStr = localStorage.getItem('sdc_ui_config');
        const isRealJwt = (t: any) => t && t.length > 20 && t.includes('.');

        if (configStr) {
            try {
                const config: MonitorSdcConfig = JSON.parse(configStr);
                const storage = config.access.jwtStorage === 'sessionStorage' ? sessionStorage : localStorage;
                const token = storage.getItem(config.access.jwtVariableName);

                if (!isRealJwt(token)) {
                    console.warn('Monitor: Acceso denegado. Token no válido o sesión no activa.');
                    this.appState.setActiveTab('dashboard');
                    return false;
                }

                try {
                    if (token) {
                        const payload = JSON.parse(atob(token.split('.')[1]));
                        this.currentUserLogin = payload.Usuario?.['usuario'] || payload.usuario || 'default';
                    }
                } catch {
                    this.currentUserLogin = 'default';
                }
            } catch (e) {
                console.error('Error validando auth en Monitor', e);
                this.appState.setActiveTab('dashboard');
                return false;
            }
        } else {
            console.warn('Monitor: Configuración no encontrada.');
            this.appState.setActiveTab('dashboard');
            return false;
        }
        return true;
    }

    ngOnDestroy() {
        if (this.timeInterval) {
            clearInterval(this.timeInterval);
        }
        if (this.unlistenRefresh) {
            this.unlistenRefresh();
        }
        if (this.unlistenSandbox) {
            this.unlistenSandbox();
        }
    }

    async refreshAll() {
        await Promise.all([
            this.refreshLogs(),
            this.loadTickets(),
            this.loadSandboxEvents(),
            this.loadSecureElements(),
            this.loadDbStats()
        ]);
    }

    async loadDbStats() {
        try {
            this.dbStats = await invoke<any>('get_db_stats');
        } catch {
            this.dbStats = null;
        }
    }

    openDbModal() {
        this.showAuditMenu = false;
        this.showDbModal = true;
    }

    closeDbModal() {
        this.showDbModal = false;
        void this.loadDbStats();
    }

    formatDbBytes(bytes?: number): string {
        if (!bytes || bytes <= 0) return 'SQLite Activo';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
    }

    setTab(tab: AnalyticsTab) {
        this.activeTab = tab;
        this.showAuditMenu = false;
    }

    // --- KPI Getters ---
    get pendingTicketsCount(): number {
        return this.tickets.filter(t => (t.status || '').toLowerCase() === 'pendiente').length;
    }

    get errorWarnLogsCount(): number {
        return this.logs.filter(l => ['ERROR', 'WARN'].includes((l.log_type || '').toUpperCase())).length;
    }

    get blockedSandboxCount(): number {
        return this.sandboxEvents.filter(e =>
            ['blocked', 'denied', 'error', 'quarantined'].includes((e.decision || '').toLowerCase())
        ).length;
    }

    get primaryTlsModeLabel(): string {
        const publicCh = this.tlsChannels.find(c => !c.lan_self_signed_fallback && c.is_https);
        return publicCh?.mode_label || this.tlsChannels[0]?.mode_label || 'TLS 1.2+ Estricto';
    }

    get isStrictPublicTls(): boolean {
        if (this.tlsChannels.length === 0) return true;
        return this.tlsChannels
            .filter(c => c.is_https && c.host && c.host !== 'localhost' && c.host !== '127.0.0.1')
            .every(c => c.strict_verification);
    }

    get corporateCaCount(): number {
        return this.tlsChannels[0]?.corporate_ca_count || 0;
    }

    // --- Apps & Policies ---
    async loadInstalledApps() {
        try {
            const installedApps = await invoke<DesktopApp[]>('get_all_apps');
            if (installedApps && Array.isArray(installedApps)) {
                this.installedAppPolicies = installedApps;
                const dynamicIds = installedApps
                    .map(a => a.app_id)
                    .filter(id => id && id !== 'App.SDC');
                this.apps = Array.from(new Set(['App.SDC', ...dynamicIds]));
            }
        } catch (error) {
            console.error('Error loading installed apps for Monitor:', error);
        }
    }

    // --- Tickets ---
    async loadTickets() {
        this.loadingTickets = true;
        try {
            const result = await this.securityService.getAuthorizationTickets(this.currentUserLogin);
            this.tickets = result.map(t => {
                if (t.created_at && t.created_at.length === 19 && t.created_at.includes(' ')) {
                    t.created_at = t.created_at.replace(' ', 'T') + 'Z';
                }
                return t;
            });
        } catch (error) {
            console.error('Error loading tickets:', error);
        } finally {
            this.loadingTickets = false;
        }
    }

    get filteredTickets(): AuthorizationTicket[] {
        const q = this.ticketSearchText.trim().toLowerCase();
        return this.tickets.filter(t => {
            const statusOk =
                this.ticketStatusFilter === 'all' ||
                (t.status || '').toLowerCase() === this.ticketStatusFilter.toLowerCase();
            if (!statusOk) return false;
            if (!q) return true;
            return (
                (t.auth_id || '').toLowerCase().includes(q) ||
                (t.status || '').toLowerCase().includes(q)
            );
        });
    }

    // --- Logs ---
    async refreshLogs() {
        this.loading = true;
        this.logs = [];

        try {
            const appsToFetch = this.currentAppFilter === 'all' ? this.apps : [this.currentAppFilter];
            let allLogs: MonitorLog[] = [];

            for (const appId of appsToFetch) {
                const appLogs = await invoke<MonitorLog[]>('get_app_logs', {
                    appId,
                    userLogin: this.securityService.getCurrentUserLogin()
                });
                allLogs = [...allLogs, ...appLogs];
            }

            this.logs = allLogs.sort((a, b) => {
                const dateA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
                const dateB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
                return dateB - dateA;
            });
        } catch (error) {
            console.error('Error cargando logs en monitor:', error);
        } finally {
            this.loading = false;
        }
    }

    get filteredLogs(): MonitorLog[] {
        const q = this.filterText.trim().toLowerCase();
        return this.logs.filter(l => {
            if (this.logTypeFilter !== 'all') {
                const t = (l.log_type || '').toUpperCase();
                if (this.logTypeFilter === 'LOG' && t !== 'LOG' && t !== 'INFO') return false;
                if (this.logTypeFilter !== 'LOG' && t !== this.logTypeFilter) return false;
            }
            if (!q) return true;
            return (
                (l.message || '').toLowerCase().includes(q) ||
                (l.app_id || '').toLowerCase().includes(q) ||
                (l.log_type || '').toLowerCase().includes(q)
            );
        });
    }

    // --- Sandbox Audit ---
    async loadSandboxEvents() {
        this.loadingSandbox = true;
        try {
            this.sandboxEvents = (await this.securityService.listSandboxAuditEvents(200)) || [];
        } catch (e) {
            console.error('Error cargando bitácora del sandbox:', e);
        } finally {
            this.loadingSandbox = false;
        }
    }

    get filteredSandboxEvents(): SandboxAuditEntry[] {
        const q = this.sandboxSearchText.trim().toLowerCase();
        return this.sandboxEvents.filter(ev => {
            if (this.sandboxCategoryFilter !== 'all' && ev.category !== this.sandboxCategoryFilter) {
                return false;
            }
            if (this.sandboxDecisionFilter !== 'all') {
                const isBlocked = ['blocked', 'denied', 'error', 'quarantined'].includes(
                    (ev.decision || '').toLowerCase()
                );
                if (this.sandboxDecisionFilter === 'blocked' && !isBlocked) return false;
                if (this.sandboxDecisionFilter === 'allowed' && isBlocked) return false;
            }
            if (!q) return true;
            return (
                (ev.category || '').toLowerCase().includes(q) ||
                (ev.action || '').toLowerCase().includes(q) ||
                (ev.target || '').toLowerCase().includes(q) ||
                (ev.decision || '').toLowerCase().includes(q)
            );
        });
    }

    viewSandboxEventDetails(ev: SandboxAuditEntry) {
        this.selectedSandboxEvent = ev;
    }

    closeSandboxEventModal() {
        this.selectedSandboxEvent = null;
    }

    // --- Secure Elements (TLS / BuildInfo / Vault Hygiene) ---
    async loadSecureElements() {
        this.loadingElements = true;
        try {
            const [cfg, tls, info, apps] = await Promise.all([
                this.securityService.getSecurityConfig(),
                this.securityService.getTlsStatus(),
                invoke<any>('get_build_info'),
                invoke<DesktopApp[]>('get_all_apps')
            ]);
            this.securityPolicy = cfg;
            this.tlsChannels = tls || [];
            this.buildInfo = info;
            if (Array.isArray(apps)) {
                this.installedAppPolicies = apps;
            }
        } catch (e) {
            console.error('Error cargando elementos seguros:', e);
        } finally {
            this.loadingElements = false;
        }
    }

    async probeTlsChannel() {
        const url = (this.tlsProbeUrl || '').trim();
        if (!url) return;
        try {
            this.tlsProbeResult = await this.securityService.assessTlsUrl(url);
        } catch {
            this.snapService.show('No se pudo evaluar el canal TLS indicado', undefined, 'error', 'fa-exclamation-circle');
        }
    }

    async lockMemoryVault() {
        this.showAuditMenu = false;
        try {
            await this.securityService.lockVaultSession();
            this.audioService.playSound('success');
            this.snapService.show('Bóveda RAM bloqueada y llaves limpiadas', undefined, 'info', 'fa-lock');
            await this.loadSandboxEvents();
        } catch (e) {
            this.snapService.show('Error al bloquear bóveda: ' + e, undefined, 'error', 'fa-times-circle');
        }
    }

    async purgeEphemeralSandbox() {
        this.showAuditMenu = false;
        try {
            await this.securityService.purgeSandboxEphemeral();
            this.audioService.playSound('success');
            this.snapService.show('Datos efímeros del sandbox purgados', undefined, 'success', 'fa-broom');
            await this.loadSandboxEvents();
        } catch (e) {
            this.snapService.show('Error purgando datos efímeros: ' + e, undefined, 'error', 'fa-times-circle');
        }
    }

    navigateToSection(tabId: string) {
        this.appState.setActiveTab(tabId);
    }

    async copyText(value: string, label = 'Copiado al portapapeles') {
        if (!value) return;
        try {
            await navigator.clipboard.writeText(value);
            this.snapService.show(label, undefined, 'success', 'fa-copy');
        } catch {
            this.snapService.show('No se pudo copiar al portapapeles', undefined, 'warning', 'fa-exclamation-triangle');
        }
    }

    // --- Sanitized Audit Menu Actions (JSON & Text) ---
    async exportSanitizedAudit(format: 'json' | 'text', event?: MouseEvent) {
        if (event) event.stopPropagation();
        this.showAuditMenu = false;
        if (this.isExportingAudit) return;

        this.isExportingAudit = true;
        try {
            const content = await this.securityService.exportSanitizedAudit(format, 2500);
            const ext = format === 'text' ? 'txt' : 'json';
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const { save } = await import('@tauri-apps/plugin-dialog');
            const targetPath = await save({
                defaultPath: `sandra_analytics_auditoria_saneada_${stamp}.${ext}`,
                filters: [
                    {
                        name: format === 'text' ? 'Auditoría Saneada (Texto)' : 'Auditoría Saneada (JSON)',
                        extensions: [ext]
                    }
                ]
            });

            if (targetPath) {
                const { writeFile } = await import('@tauri-apps/plugin-fs');
                await writeFile(targetPath, new TextEncoder().encode(content));
                this.audioService.playSound('success');
                this.snapService.show(
                    `Auditoría saneada (${ext.toUpperCase()}) exportada sin secretos`,
                    undefined,
                    'success',
                    'fa-shield-alt'
                );
                await this.loadSandboxEvents();
            }
        } catch (e) {
            console.error('Error exportando auditoría saneada:', e);
            this.snapService.show('No se pudo exportar la auditoría saneada', undefined, 'error', 'fa-times-circle');
        } finally {
            this.isExportingAudit = false;
        }
    }

    async openAuditPreview(format: 'json' | 'text' = 'json', event?: MouseEvent) {
        if (event) event.stopPropagation();
        this.showAuditMenu = false;
        this.auditPreviewFormat = format;
        this.auditPreviewOpen = true;
        await this.loadAuditPreviewContent(format);
    }

    async switchAuditPreviewFormat(format: 'json' | 'text') {
        if (this.auditPreviewFormat === format && this.auditPreviewContent) return;
        this.auditPreviewFormat = format;
        await this.loadAuditPreviewContent(format);
    }

    private async loadAuditPreviewContent(format: 'json' | 'text') {
        this.auditPreviewLoading = true;
        try {
            this.auditPreviewContent = await this.securityService.exportSanitizedAudit(format, 500);
        } catch (e) {
            this.auditPreviewContent = 'Error generando vista previa saneada: ' + e;
        } finally {
            this.auditPreviewLoading = false;
        }
    }

    closeAuditPreview() {
        this.auditPreviewOpen = false;
    }

    // --- Existing Modals & Actions ---
    requestClearLogs() {
        this.isConfirmModalOpen = true;
    }

    cancelClearLogs() {
        this.isConfirmModalOpen = false;
    }

    async confirmClearLogs() {
        this.isConfirmModalOpen = false;
        this.loading = true;
        try {
            for (const appId of this.apps) {
                await invoke('clear_app_logs', { appId });
            }
            await this.refreshLogs();
        } catch (err) {
            console.error('Error limpiando logs', err);
        } finally {
            this.loading = false;
        }
    }

    async dropDB() {
        this.isConfirmModalOpen = false;
        this.loading = true;
        try {
            await invoke('clear_app_logs', { appId: null });
            await this.refreshLogs();
        } catch (err) {
            console.error('Error limpiando logs', err);
        } finally {
            this.loading = false;
        }
    }

    openTransferModal() {
        this.showAuditMenu = false;
        this.isTransferModalOpen = true;
    }

    closeTransferModal() {
        this.isTransferModalOpen = false;
    }

    async confirmTransfer() {
        this.isTransferModalOpen = false;
        await this.exportSanitizedAudit(this.transferFormat);
    }

    viewLogDetails(log: MonitorLog) {
        this.selectedLog = log;
    }

    closeModal() {
        this.selectedLog = null;
    }

    getTimeElapsed(dateStr: string | undefined): string {
        if (!dateStr) return '-';
        const date = new Date(dateStr);
        const diffMs = this.currentTime.getTime() - date.getTime();
        if (diffMs < 0) return '00:00';

        const diffSecsTotal = Math.floor(diffMs / 1000);
        const diffMins = Math.floor(diffSecsTotal / 60);
        const diffSecs = diffSecsTotal % 60;

        return `${diffMins.toString().padStart(2, '0')}:${diffSecs.toString().padStart(2, '0')}`;
    }

    requestDeleteTicket(ticket: AuthorizationTicket) {
        this.ticketToDelete = ticket;
        this.isDeleteModalOpen = true;
    }

    cancelDeleteTicket() {
        this.ticketToDelete = null;
        this.isDeleteModalOpen = false;
    }

    async confirmDeleteTicket() {
        if (!this.ticketToDelete) return;
        this.securityService.playDeleteSound();
        try {
            await this.securityService.deleteAuthorizationTicket(this.ticketToDelete.auth_id);
            await this.loadTickets();
            await emit('refresh-monitor-data');
        } catch (error) {
            console.error('Error deleting ticket:', error);
        } finally {
            this.cancelDeleteTicket();
        }
    }

    async updateTicketStatus(authId: string, status: any) {
        try {
            await this.securityService.updateAuthorizationTicketStatus(authId, status);
            await this.loadTickets();
            await emit('refresh-monitor-data');
        } catch (error) {
            console.error('Error updating ticket status:', error);
        }
    }

    viewTicketDetails(ticket: AuthorizationTicket) {
        this.selectedTicket = ticket;
    }

    closeTicketModal() {
        this.selectedTicket = null;
    }

    formatJson(val: any): string {
        if (!val) return '';
        if (typeof val !== 'string') {
            try {
                return JSON.stringify(val, null, 2);
            } catch {
                return String(val);
            }
        }
        try {
            return JSON.stringify(JSON.parse(val), null, 2);
        } catch {
            return val;
        }
    }

    getTruncatedContent(text: string, maxLines: number = 5): string {
        if (!text) return '';
        const lines = text.split('\n');
        if (lines.length <= maxLines) return text;
        return lines.slice(0, maxLines).join('\n');
    }

    hasMoreLines(text: string, maxLines: number = 5): boolean {
        if (!text) return false;
        return text.split('\n').length > maxLines;
    }
}
