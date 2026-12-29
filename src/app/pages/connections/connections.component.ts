import {
  Component,
  OnInit,
  OnDestroy,
  ChangeDetectorRef,
} from "@angular/core";
import { CommonModule } from "@angular/common";
import { FormsModule } from "@angular/forms";
import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { SdcService } from "../../core/services/sdc.service";
import { SnapService } from "../../core/services/snap.service";
import { SecurityService } from "../../core/services/security.service";
import { AudioService } from "../../core/services/audio.service";
import { ISandraChallengeModel } from "../../core/models/security.model";
import { ChallengeBoxComponent } from "../../components/challenge-box/challenge-box.component";

interface Connection {
  id?: number;
  name: string;
  ip_address: string;
  port: number;
  username?: string;
  password?: string;
  last_connected?: string;
  wss_host?: string;
  wss_port?: number;
  is_connected?: boolean;
  jwt?: string;
  hash?: string;
}

export interface PortProbeResult {
  port: number;
  service_role: string;
  recommended_use: "api" | "wss" | "custom" | string;
  open: boolean;
  latency_ms?: number | null;
  protocol_hint: string;
  http_status?: number | null;
  detail: string;
}

export interface MiapProbeStatus {
  detected: boolean;
  enabled: boolean;
  protocol: string;
  status: "READY" | "DISABLED" | "UNSUPPORTED" | "UNREACHABLE" | string;
  handshake_verb?: string | null;
  transports: string[];
  suites: string[];
  ws_path?: string | null;
  max_envelope_bytes?: number | null;
  latency_ms?: number | null;
  detail: string;
}

export interface PortScanReport {
  host: string;
  resolved_ips: string[];
  is_private_lan: boolean;
  ports: PortProbeResult[];
  recommended_api_port?: number | null;
  recommended_wss_port?: number | null;
  miap?: MiapProbeStatus | null;
  total_duration_ms: number;
}

export interface ConnectionTraceStep {
  step: number;
  stage: string;
  target: string;
  status: "ok" | "warn" | "fail" | "skip" | string;
  latency_ms: number;
  detail: string;
}

export interface ConnectionTraceReport {
  host: string;
  api_port: number;
  wss_host: string;
  wss_port: number;
  resolved_ips: string[];
  is_private_lan: boolean;
  overall_ok: boolean;
  total_duration_ms: number;
  summary: string;
  miap?: MiapProbeStatus | null;
  steps: ConnectionTraceStep[];
}

@Component({
  selector: "app-connections",
  standalone: true,
  imports: [CommonModule, FormsModule, ChallengeBoxComponent],
  templateUrl: "./connections.component.html",
  styleUrls: ["./connections.component.css"],
})
export class ConnectionsComponente implements OnInit, OnDestroy {
  // Identity
  clientId: string = "---";
  localIp: string = "---";

  // List
  savedConnections: Connection[] = [];
  serverAvailability: Record<number, "checking" | "online" | "offline"> = {};
  isScanningServers: boolean = false;

  // Form (Defaults ecosistema Sandra: HTTPS 443 + WSS 8443)
  form: Connection = {
    name: "Nueva Conexión",
    ip_address: "",
    port: 443,
    wss_host: "",
    wss_port: 8443,
    username: "",
    password: "",
  };

  // Logic State
  verifyStatus: "idle" | "checking" | "success" | "error" = "idle";
  isHostAvailable: boolean = false;
  connectionState: "disconnected" | "connecting" | "connected" | "error" =
    "disconnected";

  // Modal Flotante Sonar / Radar (Puertos 80·443·8443 & Sonda de Traza)
  showSonarModal: boolean = false;
  sonarMode: "ports" | "trace" = "ports";
  sonarPhase: "scanning" | "summary" = "scanning";
  sonarStatusLine: string = "";
  sonarError: string | null = null;
  isScanningPorts: boolean = false;
  portScanReport: PortScanReport | null = null;
  isTracingRoute: boolean = false;
  traceReport: ConnectionTraceReport | null = null;
  activeMiapStatus: MiapProbeStatus | null = null;

  // Connection Progress Modal State
  showModal: boolean = false;
  connProgress: number = 0;
  connStatusMsg: string = "";

  // Challenge Gate Modal (Validación de Conexión v1/api/captcha/*)
  showChallengeGateModal: boolean = false;
  verifiedConnectionChallenge: ISandraChallengeModel | null = null;
  isExecutingConnect: boolean = false;

  // Welcome Modal
  showWelcomeModal: boolean = false;

  // Generic Feedback Modal
  showFeedbackModal: boolean = false;
  feedbackType: "success" | "info" | "error" = "info";
  feedbackTitle: string = "";
  feedbackMessage: string = "";

  // Confirm Modal
  showConfirmModal: boolean = false;
  confirmTitle: string = "";
  confirmMessage: string = "";
  pendingAction: (() => void) | null = null;
  confirmBtnParams: { text: string; class: string; icon: string } = {
    text: "Confirmar",
    class: "btn-setup-next",
    icon: "fa-check",
  };

  private unlistenStatus?: UnlistenFn;
  private unlistenAuth?: UnlistenFn;
  private debounceTimer: any;
  private sonarTicker?: any;
  private sonarRunToken = 0;

  constructor(
    private cdr: ChangeDetectorRef,
    private sdcService: SdcService,
    private snapService: SnapService,
    private securityService: SecurityService,
    private audioService: AudioService,
  ) {}

  requestConfirm(
    title: string,
    msg: string,
    action: () => void,
    btnParams?: any,
  ) {
    this.confirmTitle = title;
    this.confirmMessage = msg;
    this.pendingAction = action;
    this.confirmBtnParams = btnParams || {
      text: "Confirmar",
      class: "btn-setup-next",
      icon: "fa-check",
    };
    this.showConfirmModal = true;
    this.audioService.playSound("warning");
  }

  executeConfirm() {
    if (this.pendingAction) this.pendingAction();
    this.closeConfirm();
  }

  closeConfirm() {
    this.showConfirmModal = false;
    this.pendingAction = null;
  }

  async ngOnInit() {
    void this.loadSystemData();
    void this.loadSavedConnections();
    void this.refreshPreviewHashIfNeeded();

    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }

    this.unlistenStatus = await listen("connection-status", (event: any) => {
      const status = event.payload as string;
      this.connectionState = status as any;

      if (status === "connecting") {
        this.showModal = true;
        this.connStatusMsg = "Estableciendo enlace seguro...";
        this.connProgress = 30;
      } else if (status === "connected") {
        this.connProgress = 100;
        this.connStatusMsg = "¡Conectado!";

        if (this.form) {
          this.form.is_connected = true;
        }

        setTimeout(() => {
          this.showModal = false;
          this.showWelcomeModal = true;
          this.audioService.playSound("success");
          this.loadSavedConnections().then(() => this.syncFormStatus());
        }, 800);
      } else if (status === "awaiting_auth") {
        this.connProgress = 100;
        this.connStatusMsg =
          "Perfil seleccionado. Inicie sesión JWT para abrir el canal WebSocket.";
        if (this.form) {
          this.form.is_connected = true;
        }
        setTimeout(() => {
          this.showModal = false;
          this.openFeedback(
            "info",
            "Autenticación Requerida",
            "El servidor requiere un ticket emitido con sesión JWT para abrir el canal WebSocket. Inicie sesión desde el botón superior «Iniciar Sesión».",
          );
          this.loadSavedConnections().then(() => this.syncFormStatus());
        }, 500);
      } else if (status === "auth_expired") {
        this.connStatusMsg = "Sesión JWT expirada o inválida.";
        this.verifyStatus = "error";
        setTimeout(() => {
          this.showModal = false;
        }, 1200);
        this.loadSavedConnections().then(() => this.syncFormStatus());
      } else if (status === "error") {
        this.connStatusMsg = "Error en la conexión.";
        this.verifyStatus = "error";
        this.audioService.playSound("error");
        setTimeout(() => {
          this.showModal = false;
        }, 2000);
        this.loadSavedConnections().then(() => this.syncFormStatus());
      } else if (status === "disconnected") {
        this.loadSavedConnections().then(() => this.syncFormStatus());
      }
      this.cdr.detectChanges();
    });

    this.unlistenAuth = await listen("connection-authorized", (event: any) => {
      const payload = event.payload;
      if (payload && payload.jwt) {
        if (this.form.is_connected) {
          this.form.jwt = payload.jwt;
        }
        void this.loadSavedConnections();
        this.openFeedback(
          "success",
          "Acceso Concedido",
          "Se han otorgado los permisos necesarios. JWT seguro almacenado.",
        );
        this.cdr.detectChanges();
      }
    });
  }

  syncFormStatus() {
    if (!this.form.id) return;
    const updated = this.savedConnections.find((c) => c.id === this.form.id);
    if (updated) {
      this.form.is_connected = updated.is_connected;
      if (updated.hash && !this.form.hash) {
        this.form.hash = updated.hash;
      }
    }
  }

  ngOnDestroy() {
    if (this.unlistenStatus) this.unlistenStatus();
    if (this.unlistenAuth) this.unlistenAuth();
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.stopSonarTicker();
  }

  private startSonarTicker(lines: string[]) {
    this.stopSonarTicker();
    let idx = 0;
    this.sonarStatusLine = lines[0] || "";
    this.sonarTicker = setInterval(() => {
      idx = (idx + 1) % lines.length;
      this.sonarStatusLine = lines[idx];
      this.cdr.detectChanges();
    }, 420);
  }

  private stopSonarTicker() {
    if (this.sonarTicker) {
      clearInterval(this.sonarTicker);
      this.sonarTicker = undefined;
    }
  }

  private minSweepDelay(ms = 1200): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async loadSystemData() {
    try {
      this.clientId = await invoke("get_or_create_client_id");
      this.localIp = await invoke("get_local_ip");
      this.cdr.detectChanges();
    } catch (error) {
      console.error("Failed to load system data", error);
    }
  }

  async refreshPreviewHashIfNeeded() {
    if (this.form.id && this.form.hash) return;
    try {
      const seed = (
        this.form.username ||
        this.form.name ||
        "Nueva Conexión"
      ).trim();
      if (!seed) return;
      this.form.hash = await invoke<string>("get_hash_preview", {
        accountName: seed,
      });
      this.cdr.detectChanges();
    } catch {}
  }

  onProfileNameChange() {
    if (!this.form.id) {
      void this.refreshPreviewHashIfNeeded();
    }
  }

  copyId(event: MouseEvent) {
    navigator.clipboard.writeText(this.clientId);
    this.snapService.show("SSID copiado", event);
  }

  copyToClipboard(text: string | undefined, event: MouseEvent) {
    if (!text) return;
    navigator.clipboard.writeText(text);
    this.snapService.show("Copiado al portapapeles", event);
  }

  get maskedJwtPreview(): string {
    const jwt = (this.form.jwt || "").trim();
    if (!jwt) return "Sin sesión JWT activa";
    if (jwt.length <= 28) return jwt;
    return `${jwt.slice(0, 14)}••••${jwt.slice(-10)}`;
  }

  async loadSavedConnections() {
    try {
      this.savedConnections = await invoke("get_connections");
      if (
        !this.form.id &&
        !this.form.ip_address &&
        this.savedConnections.length > 0
      ) {
        const active =
          this.savedConnections.find((c) => c.is_connected) ||
          this.savedConnections[0];
        this.form = {
          ...active,
          wss_port: active.wss_port || 8443,
          wss_host: active.wss_host || active.ip_address,
        };
      }
      this.cdr.detectChanges();
      void this.checkAllServersAvailability(false);
    } catch (error) {
      console.error("Failed to load connections", error);
    }
  }

  get availableServersCount(): number {
    return this.savedConnections.filter(
      (c) =>
        c.is_connected ||
        (c.id !== undefined && this.serverAvailability[c.id] === "online"),
    ).length;
  }

  get activeServersCount(): number {
    return this.savedConnections.filter((c) => !!c.is_connected).length;
  }

  get openScannedPortsCount(): number {
    return (this.portScanReport?.ports || []).filter((p) => p.open).length;
  }

  async checkAllServersAvailability(manual = false) {
    if (this.isScanningServers || this.savedConnections.length === 0) return;
    this.isScanningServers = true;

    for (const c of this.savedConnections) {
      if (c.id !== undefined) {
        this.serverAvailability[c.id] = "checking";
      }
    }
    this.cdr.detectChanges();

    await Promise.all(
      this.savedConnections.map(async (c) => {
        if (c.id === undefined) return;
        try {
          const isUp = await invoke<boolean>("verify_connection_status", {
            ip: c.ip_address,
            port: Number(c.port),
          });
          this.serverAvailability[c.id] = isUp ? "online" : "offline";
        } catch {
          this.serverAvailability[c.id] = "offline";
        }
      }),
    );

    this.isScanningServers = false;
    if (manual) {
      const avail = this.availableServersCount;
      this.audioService.playSound(avail > 0 ? "success" : "warning");
      this.snapService.show(
        `${avail} de ${this.savedConnections.length} servidores disponibles`,
        undefined,
        avail > 0 ? "success" : "warning",
        avail > 0 ? "fa-check-circle" : "fa-exclamation-triangle",
      );
    }
    this.cdr.detectChanges();
  }

  // --- Sanitización inteligente de Host y Puertos ---
  private sanitizeHostField(raw: string): { host: string; port?: number } {
    let clean = (raw || "").trim().toLowerCase();
    clean = clean.replace(/^(https?|wss?):\/\//i, "");
    clean = clean.split("/")[0].trim();

    if (clean && !clean.startsWith("[")) {
      const parts = clean.split(":");
      if (parts.length === 2 && /^\d+$/.test(parts[1])) {
        const parsedPort = Number(parts[1]);
        if (parsedPort > 0 && parsedPort <= 65535) {
          return { host: parts[0], port: parsedPort };
        }
      }
    }
    return { host: clean };
  }

  onAddressChange() {
    if (this.form.ip_address) {
      const prevHost = this.form.ip_address;
      const parsed = this.sanitizeHostField(this.form.ip_address);
      this.form.ip_address = parsed.host;
      if (parsed.port) {
        this.form.port = parsed.port;
      }
      if (!this.form.wss_host || this.form.wss_host === prevHost) {
        this.form.wss_host = this.form.ip_address;
      }
    }

    this.verifyStatus = "idle";
    this.isHostAvailable = false;
    this.activeMiapStatus = null;

    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (!this.form.ip_address || this.form.ip_address.length < 3) return;

    this.debounceTimer = setTimeout(() => {
      void this.verifyHost(false);
    }, 650);
  }

  selectApiPortPreset(port: number) {
    this.form.port = port;
    if (this.form.ip_address && this.form.ip_address.length >= 3) {
      void this.verifyHost(true);
    }
  }

  selectWssPortPreset(port: number) {
    this.form.wss_port = port;
    if (!this.form.wss_host && this.form.ip_address) {
      this.form.wss_host = this.form.ip_address;
    }
  }

  async verifyHost(manual = false) {
    if (!this.form.ip_address || this.form.ip_address.trim().length < 2) return;
    this.verifyStatus = "checking";
    this.cdr.detectChanges();
    try {
      const isUp = await invoke<boolean>("verify_connection_status", {
        ip: this.form.ip_address,
        port: Number(this.form.port) || 443,
      });

      if (isUp) {
        this.verifyStatus = "success";
        this.isHostAvailable = true;
        if (this.form.id !== undefined) {
          this.serverAvailability[this.form.id] = "online";
        }
        // Sondear silenciosamente en segundo plano disponibilidad MIAP/1.0 pre-login
        invoke<MiapProbeStatus>("probe_miap_hello", {
          host: this.form.ip_address,
          port: Number(this.form.port) || 443,
        })
          .then((miap) => {
            this.activeMiapStatus = miap;
            this.cdr.detectChanges();
          })
          .catch(() => {});

        if (manual) {
          this.audioService.playSound("success");
          this.snapService.show(
            `Puerto ${this.form.port} accesible`,
            undefined,
            "success",
            "fa-check-circle",
          );
        }
      } else {
        this.verifyStatus = "error";
        this.isHostAvailable = false;
        this.activeMiapStatus = null;
        if (this.form.id !== undefined) {
          this.serverAvailability[this.form.id] = "offline";
        }
        if (manual) {
          this.audioService.playSound("warning");
          this.snapService.show(
            `Sin respuesta TCP en ${this.form.ip_address}:${this.form.port}`,
            undefined,
            "warning",
            "fa-exclamation-triangle",
          );
        }
      }
    } catch {
      this.verifyStatus = "error";
      this.isHostAvailable = false;
      if (this.form.id !== undefined) {
        this.serverAvailability[this.form.id] = "offline";
      }
      if (manual) this.audioService.playSound("error");
    } finally {
      this.cdr.detectChanges();
    }
  }

  // --- MODAL FLOTANTE SONAR: RADAR DE PUERTOS (80 · 443 · 8443) ---
  async runPortScan(targetConn?: Connection, event?: Event) {
    if (event) event.stopPropagation();
    if (targetConn) {
      this.selectConnection(targetConn);
    }

    const host = (this.form.ip_address || "").trim();
    if (!host) {
      this.snapService.show(
        "Ingrese primero una IP o dominio para lanzar el radar",
        undefined,
        "warning",
        "fa-exclamation-triangle",
      );
      return;
    }

    const token = ++this.sonarRunToken;
    this.sonarMode = "ports";
    this.sonarPhase = "scanning";
    this.sonarError = null;
    this.showSonarModal = true;
    this.isScanningPorts = true;
    this.startSonarTicker([
      `Emitiendo barrido sonar hacia ${host}...`,
      "Sondeando puerto 80 (HTTP / Consola Sandra)...",
      "Sondeando puerto 443 (HTTPS / Sandra REST API)...",
      "Sondeando puerto 8443 (WSS / Tiempo Real & MIAP)...",
      "Verificando canal pre-login MIAP/1.0 (/v1/api/miap/hello)...",
    ]);
    this.cdr.detectChanges();

    try {
      const extras: number[] = [];
      const apiP = Number(this.form.port);
      const wssP = Number(this.form.wss_port);
      if (apiP > 0 && ![80, 443, 8443].includes(apiP)) extras.push(apiP);
      if (wssP > 0 && ![80, 443, 8443].includes(wssP)) extras.push(wssP);

      const [report] = await Promise.all([
        invoke<PortScanReport>("scan_connection_ports", {
          host,
          extraPorts: extras.length > 0 ? extras : null,
        }),
        this.minSweepDelay(1200),
      ]);

      if (token !== this.sonarRunToken) return;
      this.portScanReport = report;
      if (report.miap) {
        this.activeMiapStatus = report.miap;
      }

      const currentMatch = report.ports.find(
        (p) => p.port === Number(this.form.port),
      );
      if (currentMatch) {
        this.isHostAvailable = currentMatch.open;
        this.verifyStatus = currentMatch.open ? "success" : "error";
      }

      const openCount = this.openScannedPortsCount;
      this.audioService.playSound(openCount > 0 ? "success" : "warning");
    } catch (err: any) {
      if (token !== this.sonarRunToken) return;
      this.portScanReport = null;
      this.sonarError = String(err);
      this.audioService.playSound("error");
    } finally {
      if (token === this.sonarRunToken) {
        this.stopSonarTicker();
        this.isScanningPorts = false;
        this.sonarPhase = "summary";
        this.cdr.detectChanges();
      }
    }
  }

  applyScannedPort(probe: PortProbeResult, target: "api" | "wss") {
    if (target === "wss") {
      this.form.wss_port = probe.port;
      if (!this.form.wss_host) {
        this.form.wss_host = this.form.ip_address;
      }
      this.snapService.show(
        `Puerto WSS asignado a :${probe.port}`,
        undefined,
        "success",
        "fa-plug",
      );
    } else {
      this.form.port = probe.port;
      this.isHostAvailable = probe.open;
      this.verifyStatus = probe.open ? "success" : "error";
      this.snapService.show(
        `Puerto API asignado a :${probe.port}`,
        undefined,
        "success",
        "fa-check-circle",
      );
    }
    this.cdr.detectChanges();
  }

  applyRecommendedPorts() {
    if (!this.portScanReport) return;
    if (this.portScanReport.recommended_api_port) {
      this.form.port = this.portScanReport.recommended_api_port;
      this.isHostAvailable = true;
      this.verifyStatus = "success";
    }
    if (this.portScanReport.recommended_wss_port) {
      this.form.wss_port = this.portScanReport.recommended_wss_port;
      if (!this.form.wss_host) {
        this.form.wss_host = this.form.ip_address;
      }
    }
    this.audioService.playSound("success");
    this.snapService.show(
      "Puertos óptimos aplicados al perfil",
      undefined,
      "success",
      "fa-magic",
    );
    this.cdr.detectChanges();
  }

  // --- MODAL FLOTANTE SONAR: SONDA DE TRAZA MULTI-ETAPA ---
  async runConnectionTrace(targetConn?: Connection, event?: Event) {
    if (event) event.stopPropagation();
    if (targetConn) {
      this.selectConnection(targetConn);
    }

    const host = (this.form.ip_address || "").trim();
    if (!host) {
      this.snapService.show(
        "Ingrese una IP o dominio para lanzar la sonda de traza",
        undefined,
        "warning",
        "fa-exclamation-triangle",
      );
      return;
    }

    const apiPort = Number(this.form.port) || 443;
    const wssPort = Number(this.form.wss_port) || 8443;

    const token = ++this.sonarRunToken;
    this.sonarMode = "trace";
    this.sonarPhase = "scanning";
    this.sonarError = null;
    this.showSonarModal = true;
    this.isTracingRoute = true;
    this.startSonarTicker([
      `Resolviendo topología DNS para ${host}...`,
      `Midiendo RTT TCP hacia ${host}:${apiPort}...`,
      "Verificando cadena de certificados TLS 1.2+...",
      "Sondeando respuesta HTTP de Sandra Server...",
      `Comprobando bus WebSocket WSS :${wssPort}...`,
      "Consultando canal criptográfico MIAP/1.0 (/v1/api/miap/hello)...",
    ]);
    this.cdr.detectChanges();

    try {
      const [report] = await Promise.all([
        invoke<ConnectionTraceReport>("trace_connection_route", {
          host,
          apiPort,
          wssHost: (this.form.wss_host || "").trim() || null,
          wssPort,
        }),
        this.minSweepDelay(1300),
      ]);

      if (token !== this.sonarRunToken) return;
      this.traceReport = report;
      if (report.miap) {
        this.activeMiapStatus = report.miap;
      }
      this.isHostAvailable = report.overall_ok;
      this.verifyStatus = report.overall_ok ? "success" : "error";
      if (this.form.id !== undefined) {
        this.serverAvailability[this.form.id] = report.overall_ok
          ? "online"
          : "offline";
      }

      this.audioService.playSound(report.overall_ok ? "success" : "warning");
    } catch (err: any) {
      if (token !== this.sonarRunToken) return;
      this.traceReport = null;
      this.sonarError = String(err);
      this.audioService.playSound("error");
    } finally {
      if (token === this.sonarRunToken) {
        this.stopSonarTicker();
        this.isTracingRoute = false;
        this.sonarPhase = "summary";
        this.cdr.detectChanges();
      }
    }
  }

  closeSonarModal() {
    this.sonarRunToken++;
    this.stopSonarTicker();
    this.isScanningPorts = false;
    this.isTracingRoute = false;
    this.showSonarModal = false;
    this.cdr.detectChanges();
  }

  // --- CRUD ---
  selectConnection(conn: Connection) {
    this.form = {
      ...conn,
      wss_host: conn.wss_host || conn.ip_address,
      wss_port: conn.wss_port || 8443,
    };
    if (!this.form.hash) {
      void this.refreshPreviewHashIfNeeded();
    }
    void this.verifyHost(false);
  }

  resetForm() {
    this.form = {
      name: "Nueva Conexión",
      ip_address: "",
      port: 443,
      wss_host: "",
      wss_port: 8443,
      username: "",
      password: "",
    };
    this.form.id = undefined;
    this.verifyStatus = "idle";
    this.isHostAvailable = false;
    this.activeMiapStatus = null;
    void this.refreshPreviewHashIfNeeded();
  }

  async save() {
    if (!this.form.name || !this.form.ip_address) return;
    try {
      const isUpdate = !!this.form.id;
      const savedId = await invoke<number>("save_connection", {
        connData: {
          ...this.form,
          port: Number(this.form.port) || 443,
          wss_port: Number(this.form.wss_port) || 8443,
        },
      });
      this.form.id = savedId;
      await this.loadSavedConnections();
      this.syncFormStatus();

      this.openFeedback(
        "success",
        isUpdate ? "Actualizado" : "Guardado",
        `El perfil "${this.form.name}" ha sido ${isUpdate ? "actualizado" : "creado"} correctamente.`,
      );
    } catch (err: any) {
      console.error(err);
      this.openFeedback("error", "Error", "No se pudo guardar: " + err);
    }
  }

  async deleteConn(e: Event, id: number) {
    e.stopPropagation();

    this.requestConfirm(
      "Eliminar Conexión",
      "¿Estás seguro de que deseas eliminar este perfil de conexión permanentemente?",
      async () => {
        this.securityService.playDeleteSound();
        try {
          await invoke("delete_connection", { id });
          if (this.form.id === id) this.resetForm();
          await this.loadSavedConnections();
          this.openFeedback(
            "success",
            "Eliminado",
            "La conexión ha sido eliminada.",
          );
        } catch (err) {
          console.error(err);
          this.openFeedback("error", "Error", "No se pudo eliminar: " + err);
        }
      },
      {
        text: "Eliminar",
        class: "btn-danger",
        icon: "fa-trash",
      },
    );
  }

  // --- Connect/Disconnect Action ---
  async connect() {
    if (this.form.is_connected) {
      await this.disconnect();
      return;
    }

    if (!this.form.ip_address) return;
    await this.refreshPreviewHashIfNeeded();

    this.verifiedConnectionChallenge = null;
    this.isExecutingConnect = false;
    this.showChallengeGateModal = true;
    this.cdr.detectChanges();
  }

  onConnectionChallengeVerified(model: ISandraChallengeModel) {
    this.verifiedConnectionChallenge = model;
    this.audioService.playSound("success");
    this.cdr.detectChanges();
  }

  onConnectionChallengeCleared() {
    this.verifiedConnectionChallenge = null;
    this.cdr.detectChanges();
  }

  closeChallengeGateModal() {
    this.showChallengeGateModal = false;
    this.verifiedConnectionChallenge = null;
    this.isExecutingConnect = false;
  }

  async proceedVerifiedConnect() {
    if (
      !this.form.ip_address ||
      !this.verifiedConnectionChallenge ||
      this.isExecutingConnect
    ) {
      return;
    }

    this.isExecutingConnect = true;
    this.showChallengeGateModal = false;

    try {
      this.connectionState = "connecting";

      let currentJwt = this.form.jwt;
      if (!currentJwt) {
        try {
          const uiCfg = JSON.parse(
            localStorage.getItem("sdc_ui_config") || "{}",
          );
          const varName = uiCfg?.access?.jwtVariableName || "token";
          const target =
            uiCfg?.access?.jwtStorage === "sessionStorage"
              ? sessionStorage
              : localStorage;
          currentJwt =
            target.getItem(varName) ||
            localStorage.getItem("token") ||
            sessionStorage.getItem("token") ||
            undefined;
        } catch {}
      }

      await invoke("connect_to_server", {
        connData: {
          ...this.form,
          port: Number(this.form.port) || 443,
          wss_port: Number(this.form.wss_port) || 8443,
          jwt: currentJwt || this.form.jwt,
        },
        clientId: this.clientId,
      });
    } catch (err) {
      console.error("Failed to trigger connection", err);
      this.connectionState = "error";
      this.connStatusMsg = "Error al iniciar: " + err;
      this.showModal = true;
      setTimeout(() => (this.showModal = false), 2500);
    } finally {
      this.isExecutingConnect = false;
      this.verifiedConnectionChallenge = null;
    }
  }

  async disconnect() {
    this.requestConfirm(
      "Desconectar",
      "¿Desea cerrar la conexión segura con " + this.form.name + "?",
      async () => {
        try {
          await invoke("disconnect_from_server", {
            connData: this.form,
            clientId: this.clientId,
          });
        } catch (err: any) {
          console.error("Failed to disconnect", err);
          this.openFeedback("error", "Error", "Fallo al desconectar: " + err);
        }
      },
      {
        text: "Desconectar",
        class: "btn-danger",
        icon: "fa-unlink",
      },
    );
  }

  openFeedback(type: "success" | "info" | "error", title: string, msg: string) {
    this.feedbackType = type;
    this.feedbackTitle = title;
    this.feedbackMessage = msg;
    this.showFeedbackModal = true;
    this.audioService.playSound(
      type === "error" ? "error" : type === "success" ? "success" : "alert",
    );
  }

  closeFeedback() {
    this.showFeedbackModal = false;
  }

  closeWelcome() {
    this.showWelcomeModal = false;
  }
}
