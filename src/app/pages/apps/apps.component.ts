import { Component, OnInit } from "@angular/core";
import { CommonModule } from "@angular/common";
import { FormsModule } from "@angular/forms";
import { invoke } from "@tauri-apps/api/core";
import {
  DesktopAppsService,
  DesktopApp,
  InspectedCertificateInfo,
  SandraServerCertItem,
} from "../../core/services/desktop-apps.service";
import { ModalService } from "../../core/services/modal.service";
import { AudioService } from "../../core/services/audio.service";
import { SnapService } from "../../core/services/snap.service";

@Component({
  selector: "app-desktop-apps",
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: "./apps.component.html",
  styleUrls: ["./apps.component.css"],
})
export class AppsComponent implements OnInit {
  apps: DesktopApp[] = [];

  showModal = false;
  isEditing = false;

  currentApp: DesktopApp = this.getEmptyApp();
  activeTab: "general" | "ssl" | "modes" = "general";
  appUrlStatus: Record<string, "checking" | "online" | "offline"> = {};
  isScanningApps = false;
  formUrlStatus: "idle" | "checking" | "online" | "offline" = "idle";
  formUrlError = "";

  // Estado para Dominio Privado & SSL por SandraApp
  isProbingCert = false;
  isLoadingServerCerts = false;
  showServerCertCatalog = false;
  serverCertCatalog: SandraServerCertItem[] = [];
  showRawPemEditor = false;
  private lastInferredDomain = "";

  constructor(
    private appsService: DesktopAppsService,
    private modalService: ModalService,
    private audioService: AudioService,
    private snapService: SnapService,
  ) {}

  ngOnInit() {
    this.loadApps();
  }

  async loadApps() {
    try {
      this.apps = await this.appsService.getAllApps();
      void this.scanAppsStatus(false);
    } catch (e) {
      console.error("Error loading apps:", e);
    }
  }

  isWebUrl(url?: string): boolean {
    const trimmed = (url || "").trim().toLowerCase();
    return trimmed.startsWith("http://") || trimmed.startsWith("https://");
  }

  hasPrivateSslOrRoute(app: DesktopApp): boolean {
    return !!(
      (app.private_ip && app.private_ip.trim()) ||
      (app.private_ssl_pem && app.private_ssl_pem.trim()) ||
      (app.private_ssl_pin_sha256 && app.private_ssl_pin_sha256.trim())
    );
  }

  extractEndpointHost(url?: string): string {
    const raw = (url || "").trim();
    if (!raw) return "";
    try {
      const parsed = new URL(raw);
      return (parsed.hostname || "").toLowerCase();
    } catch {
      return "";
    }
  }

  extractEndpointPort(url?: string): number {
    const raw = (url || "").trim();
    if (!raw) return 443;
    try {
      const parsed = new URL(raw);
      if (parsed.port) return Number(parsed.port) || 443;
      return parsed.protocol === "http:" ? 80 : 443;
    } catch {
      return 443;
    }
  }

  onEndpointUrlChange() {
    this.formUrlStatus = "idle";
    this.formUrlError = "";
    const host = this.extractEndpointHost(this.currentApp.external_url);
    if (
      host &&
      (!this.currentApp.private_domain ||
        this.currentApp.private_domain === this.lastInferredDomain)
    ) {
      this.currentApp.private_domain = host;
      this.lastInferredDomain = host;
    }
    if (!this.currentApp.private_port) {
      this.currentApp.private_port = this.extractEndpointPort(
        this.currentApp.external_url,
      );
    }
  }

  syncDomainFromEndpoint() {
    const host = this.extractEndpointHost(this.currentApp.external_url);
    if (host) {
      this.currentApp.private_domain = host;
      this.lastInferredDomain = host;
      if (!this.currentApp.private_port) {
        this.currentApp.private_port = this.extractEndpointPort(
          this.currentApp.external_url,
        );
      }
      this.snapService.show("Dominio extraído del Endpoint", undefined, "info", "fa-link");
    } else {
      this.snapService.show("Defina primero un Endpoint https:// válido", undefined, "warning", "fa-exclamation-triangle");
    }
  }

  async scanAppsStatus(manual = false) {
    const webApps = this.apps.filter((a) => this.isWebUrl(a.external_url));
    if (this.isScanningApps || webApps.length === 0) return;
    this.isScanningApps = true;

    for (const app of webApps) {
      this.appUrlStatus[app.app_id] = "checking";
    }

    await Promise.all(
      webApps.map(async (app) => {
        try {
          const res: any = await invoke("check_app_url_reachable", {
            url: (app.external_url || "").trim(),
            privateDomain: app.private_domain || null,
            privateIp: app.private_ip || null,
            privatePort: app.private_port ? Number(app.private_port) : null,
            privateSslPem: app.private_ssl_pem || null,
            privateSslPinSha256: app.private_ssl_pin_sha256 || null,
          });
          this.appUrlStatus[app.app_id] = res?.reachable ? "online" : "offline";
        } catch {
          this.appUrlStatus[app.app_id] = "offline";
        }
      }),
    );

    this.isScanningApps = false;
    if (manual) {
      const onlineCount = webApps.filter(
        (a) => this.appUrlStatus[a.app_id] === "online",
      ).length;
      this.audioService.playSound(onlineCount > 0 ? "success" : "warning");
    }
  }

  async testFormUrl(manual = true) {
    const url = (this.currentApp.external_url || "").trim();
    if (!this.isWebUrl(url)) {
      this.formUrlStatus = "idle";
      return;
    }
    this.formUrlStatus = "checking";
    this.formUrlError = "";
    try {
      const res: any = await invoke("check_app_url_reachable", {
        url,
        privateDomain: (this.currentApp.private_domain || "").trim() || null,
        privateIp: (this.currentApp.private_ip || "").trim() || null,
        privatePort: this.currentApp.private_port
          ? Number(this.currentApp.private_port)
          : null,
        privateSslPem: (this.currentApp.private_ssl_pem || "").trim() || null,
        privateSslPinSha256:
          (this.currentApp.private_ssl_pin_sha256 || "").trim() || null,
      });
      this.formUrlStatus = res?.reachable ? "online" : "offline";
      this.formUrlError = res?.reachable ? "" : (res?.error || "Sin respuesta");
      if (manual) {
        this.audioService.playSound(
          this.formUrlStatus === "online" ? "success" : "warning",
        );
        this.snapService.show(
          this.formUrlStatus === "online"
            ? "Enlace verificado correctamente"
            : `No alcanzable: ${this.formUrlError}`,
          undefined,
          this.formUrlStatus === "online" ? "success" : "warning",
          this.formUrlStatus === "online" ? "fa-check-circle" : "fa-exclamation-triangle",
        );
      }
    } catch (e: any) {
      this.formUrlStatus = "offline";
      this.formUrlError = String(e);
      if (manual) this.audioService.playSound("error");
    }
  }

  // --- LOS 3 MÉTODOS DE CARGA Y AUTORIZACIÓN SSL PRIVADO ---

  private applyInspectedCert(info: InspectedCertificateInfo) {
    this.currentApp.private_ssl_pem = info.pem;
    this.currentApp.private_ssl_pin_sha256 = info.fingerprint_sha256;
    this.currentApp.private_ssl_subject = info.subject;
    this.currentApp.private_ssl_expires = info.expires || "";
    if (!this.currentApp.private_domain) {
      this.currentApp.private_domain =
        this.extractEndpointHost(this.currentApp.external_url) ||
        info.sans?.[0] ||
        "";
    }
    this.audioService.playSound("success");
    if (this.isWebUrl(this.currentApp.external_url)) {
      void this.testFormUrl(false);
    }
  }

  // Método 1: Captura directa del servidor local con SNI + Pinning X.509
  async captureRemoteCertificate() {
    const domain =
      (this.currentApp.private_domain || "").trim() ||
      this.extractEndpointHost(this.currentApp.external_url);
    const ip = (this.currentApp.private_ip || "").trim() || domain;
    const port = Number(this.currentApp.private_port) || 443;

    if (!ip) {
      this.snapService.show(
        "Indique la IP local o el Endpoint https:// antes de capturar el SSL",
        undefined,
        "warning",
        "fa-exclamation-triangle",
      );
      return;
    }

    this.isProbingCert = true;
    try {
      const info = await invoke<InspectedCertificateInfo>(
        "probe_private_app_certificate",
        {
          domain: domain || ip,
          ip,
          port,
        },
      );
      this.applyInspectedCert(info);
      this.snapService.show(
        `Certificado SSL capturado (${info.subject})`,
        undefined,
        "success",
        "fa-certificate",
      );
    } catch (err: any) {
      this.audioService.playSound("error");
      this.modalService.showGenericModal(
        "Captura SSL Fallida",
        String(err),
        "warning",
      );
    } finally {
      this.isProbingCert = false;
    }
  }

  // Método 2: Importar archivo local .PEM / .CRT / .CER
  async importLocalCertificateFile() {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        multiple: false,
        filters: [
          {
            name: "Certificados X.509 (.pem, .crt, .cer, .der)",
            extensions: ["pem", "crt", "cer", "der"],
          },
        ],
      });
      if (typeof selected === "string" && selected) {
        const { readFile } = await import("@tauri-apps/plugin-fs");
        const bytes = await readFile(selected);
        let binary = "";
        for (let i = 0; i < bytes.length; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        const b64 = btoa(binary);
        const fileName = selected.split(/[\\/]/).pop() || selected;
        const info = await invoke<InspectedCertificateInfo>(
          "parse_local_certificate_blob",
          {
            rawBytesB64: b64,
            filename: fileName,
          },
        );
        this.applyInspectedCert(info);
        this.snapService.show(
          `Certificado importado: ${info.subject}`,
          undefined,
          "success",
          "fa-file-shield",
        );
      }
    } catch (err: any) {
      this.audioService.playSound("error");
      this.modalService.showGenericModal(
        "Certificado Inválido",
        String(err),
        "error",
      );
    }
  }

  // Método 3: Sincronizar desde API Sandra Server (/v1/api/certificate/list & /download)
  async toggleServerCertCatalog() {
    if (this.showServerCertCatalog) {
      this.showServerCertCatalog = false;
      return;
    }
    this.isLoadingServerCerts = true;
    try {
      this.serverCertCatalog = await invoke<SandraServerCertItem[]>(
        "list_sandra_server_certificates",
      );
      this.showServerCertCatalog = true;
      if (this.serverCertCatalog.length === 0) {
        this.snapService.show(
          "El servidor Sandra no tiene certificados publicados en signature/",
          undefined,
          "info",
          "fa-info-circle",
        );
      }
    } catch (err: any) {
      this.audioService.playSound("warning");
      this.modalService.showGenericModal(
        "Catálogo Sandra Server",
        String(err),
        "info",
      );
    } finally {
      this.isLoadingServerCerts = false;
    }
  }

  async selectServerCertificate(item: SandraServerCertItem) {
    this.isLoadingServerCerts = true;
    try {
      const info = await invoke<InspectedCertificateInfo>(
        "download_sandra_server_certificate",
        { certPath: item.path },
      );
      this.applyInspectedCert(info);
      this.showServerCertCatalog = false;
      this.snapService.show(
        `Certificado sincronizado desde Sandra Server (${item.name})`,
        undefined,
        "success",
        "fa-cloud-download-alt",
      );
    } catch (err: any) {
      this.audioService.playSound("error");
      this.modalService.showGenericModal(
        "Error de Descarga SSL",
        String(err),
        "error",
      );
    } finally {
      this.isLoadingServerCerts = false;
    }
  }

  clearPrivateSsl() {
    this.currentApp.private_ssl_pem = "";
    this.currentApp.private_ssl_pin_sha256 = "";
    this.currentApp.private_ssl_subject = "";
    this.currentApp.private_ssl_expires = "";
    this.showRawPemEditor = false;
    this.snapService.show("Certificado SSL privado removido", undefined, "info", "fa-unlink");
  }

  clearPrivateRoute() {
    this.currentApp.private_domain = "";
    this.currentApp.private_ip = "";
    this.currentApp.private_port = 443;
    this.snapService.show("Enrutamiento IP local limpiado", undefined, "info", "fa-eraser");
  }

  getEmptyApp(): DesktopApp {
    return {
      app_id: "",
      name: "",
      icon: "fas fa-cube",
      is_installed: false,
      is_favorite: false,
      is_proxy_required: false,
      is_external_browser: false,
      is_limitless: false,
      is_csrf_sync: false,
      is_bypass: false,
      repo: "",
      external_url: "",
      base_path: "",
      sandbox_mode: "standard",
      navigation_whitelist: "",
      allow_downloads: true,
      allow_popups: false,
      ephemeral: false,
      private_domain: "",
      private_ip: "",
      private_port: 443,
      private_ssl_pem: "",
      private_ssl_pin_sha256: "",
      private_ssl_subject: "",
      private_ssl_expires: "",
    };
  }

  openAddModal() {
    this.isEditing = false;
    this.currentApp = this.getEmptyApp();
    this.activeTab = "general";
    this.formUrlStatus = "idle";
    this.formUrlError = "";
    this.showIconPicker = false;
    this.showServerCertCatalog = false;
    this.showRawPemEditor = false;
    this.lastInferredDomain = "";
    this.showModal = true;
  }

  openEditModal(app: DesktopApp) {
    this.isEditing = true;
    const inferred = this.extractEndpointHost(app.external_url);
    this.lastInferredDomain = app.private_domain || inferred;
    this.currentApp = {
      ...app,
      sandbox_mode: app.sandbox_mode || "standard",
      navigation_whitelist: app.navigation_whitelist || "",
      allow_downloads: app.allow_downloads !== false,
      allow_popups: !!app.allow_popups,
      ephemeral: !!app.ephemeral,
      private_domain: app.private_domain || inferred || "",
      private_ip: app.private_ip || "",
      private_port: app.private_port || 443,
      private_ssl_pem: app.private_ssl_pem || "",
      private_ssl_pin_sha256: app.private_ssl_pin_sha256 || "",
      private_ssl_subject: app.private_ssl_subject || "",
      private_ssl_expires: app.private_ssl_expires || "",
    };
    this.activeTab = "general";
    this.showIconPicker = false;
    this.showServerCertCatalog = false;
    this.showRawPemEditor = false;
    this.formUrlError = "";
    this.formUrlStatus = this.isWebUrl(this.currentApp.external_url)
      ? this.appUrlStatus[app.app_id] || "idle"
      : "idle";
    this.showModal = true;
    if (this.isWebUrl(this.currentApp.external_url)) {
      void this.testFormUrl(false);
    }
  }

  closeModal() {
    this.showModal = false;
    this.showServerCertCatalog = false;
  }

  // Mutual Exclusion Logic
  toggleProxy() {
    if (this.currentApp.is_proxy_required) {
      this.currentApp.is_external_browser = false;
      this.currentApp.is_limitless = false;
    }
  }

  toggleExternal() {
    if (this.currentApp.is_external_browser) {
      this.currentApp.is_proxy_required = false;
      this.currentApp.is_limitless = false;
    }
  }

  toggleLimitless() {
    if (this.currentApp.is_limitless) {
      this.currentApp.is_proxy_required = false;
      this.currentApp.is_external_browser = false;
      this.currentApp.is_bypass = false;
    }
  }

  toggleCsrfSync() {
    if (this.currentApp.is_csrf_sync) {
      this.currentApp.is_bypass = false;
    }
  }

  toggleBypass() {
    if (this.currentApp.is_bypass) {
      this.currentApp.is_proxy_required = false;
      this.currentApp.is_external_browser = false;
      this.currentApp.is_limitless = false;
      this.currentApp.is_csrf_sync = false;
    }
  }

  showSuccessModal = false;
  successMessage = "";

  showIconPicker = false;
  availableIcons = [
    "fas fa-cube", "fas fa-layer-group", "fas fa-box-open",
    "fas fa-file-alt", "fas fa-file-invoice", "fas fa-copy",
    "fas fa-users", "fas fa-user-tie", "fas fa-id-card",
    "fas fa-chart-line", "fas fa-chart-pie", "fas fa-chart-bar",
    "fas fa-cogs", "fas fa-sliders-h", "fas fa-tools",
    "fas fa-shield-alt", "fas fa-lock", "fas fa-key",
    "fas fa-envelope", "fas fa-comments", "fas fa-inbox",
    "fas fa-building", "fas fa-store", "fas fa-warehouse",
    "fas fa-globe", "fas fa-globe-americas", "fas fa-wifi",
    "fas fa-cloud", "fas fa-database", "fas fa-server",
    "fas fa-code", "fas fa-terminal", "fas fa-laptop-code",
    "fas fa-calendar-alt", "fas fa-clock", "fas fa-check-circle",
  ];

  selectIcon(icon: string) {
    this.currentApp.icon = icon;
    this.showIconPicker = false;
  }

  closeSuccessModal() {
    this.showSuccessModal = false;
    this.loadApps();
  }

  async saveApp() {
    if (!this.currentApp.app_id || !this.currentApp.name) {
      this.modalService.showGenericModal(
        "Validación",
        "El ID de la Aplicación y el Nombre son requeridos.",
        "warning",
      );
      return;
    }

    if (this.currentApp.base_path) {
      this.currentApp.base_path = this.currentApp.base_path
        .trim()
        .replace(/^\/|\/$/g, "");
    }

    // Si el usuario no llenó IP ni certificado SSL, no persistir un private_domain vacío/huérfano
    const hasIp = !!(this.currentApp.private_ip || "").trim();
    const hasSsl =
      !!(this.currentApp.private_ssl_pem || "").trim() ||
      !!(this.currentApp.private_ssl_pin_sha256 || "").trim();
    if (!hasIp && !hasSsl) {
      this.currentApp.private_domain = "";
    } else if (!(this.currentApp.private_domain || "").trim()) {
      this.currentApp.private_domain = this.extractEndpointHost(
        this.currentApp.external_url,
      );
    }

    try {
      this.currentApp.is_proxy_required = !!this.currentApp.is_proxy_required;
      this.currentApp.is_external_browser = !!this.currentApp.is_external_browser;
      this.currentApp.is_limitless = !!this.currentApp.is_limitless;
      this.currentApp.is_csrf_sync = !!this.currentApp.is_csrf_sync;
      this.currentApp.is_bypass = !!this.currentApp.is_bypass;
      this.currentApp.sandbox_mode = this.currentApp.sandbox_mode || "standard";
      this.currentApp.allow_downloads = this.currentApp.allow_downloads !== false;
      this.currentApp.allow_popups = !!this.currentApp.allow_popups;
      this.currentApp.ephemeral = !!this.currentApp.ephemeral;
      this.currentApp.private_port = Number(this.currentApp.private_port) || 443;

      if (this.isEditing) {
        await this.appsService.updateApp(this.currentApp);
        this.successMessage = "La aplicación se ha actualizado correctamente.";
      } else {
        await this.appsService.createApp(this.currentApp);
        this.successMessage = "La nueva aplicación ha sido registrada con éxito.";
      }

      this.closeModal();
      this.showSuccessModal = true;
      this.audioService.playSound("success");
    } catch (e) {
      this.modalService.showGenericModal(
        "Error",
        "Error al guardar la aplicación: " + e,
        "error",
      );
    }
  }

  showDeleteModal = false;
  appToDelete: DesktopApp | null = null;

  initiateDelete(app: DesktopApp) {
    this.appToDelete = app;
    this.showDeleteModal = true;
    this.audioService.playSound("warning");
  }

  cancelDelete() {
    this.showDeleteModal = false;
    this.appToDelete = null;
  }

  async confirmDelete() {
    if (this.appToDelete) {
      this.audioService.playSound("delete");
      try {
        await this.appsService.deleteApp(this.appToDelete.app_id);
        this.loadApps();
      } catch (e) {
        this.modalService.showGenericModal(
          "Error",
          "Error al eliminar: " + e,
          "error",
        );
      }
      this.cancelDelete();
    }
  }
}
