import {
  ChangeDetectorRef,
  Component,
  OnDestroy,
  OnInit,
} from "@angular/core";
import { CommonModule } from "@angular/common";
import { FormsModule } from "@angular/forms";
import { DomSanitizer, SafeResourceUrl } from "@angular/platform-browser";
import { Channel, invoke } from "@tauri-apps/api/core";
import { AppStateService } from "../../core/services/app-state.service";
import { MiapService } from "../../core/services/miap.service";
import { MiapChatComponent } from "../miap-chat/miap-chat.component";
import { SecurityService } from "../../core/services/security.service";

/**
 * Contratos de datos devueltos por el backend Rust.
 * Se consumen tal cual los define el contrato de comandos `keys_*`.
 */
interface VaultStatus {
  exists: boolean;
  unlocked: boolean;
  entries: number;
  files: number;
}

interface KeyEntry {
  login: string;
  category: string;
  fingerprint: string;
  updated_at: number | string | null;
}

type FileKind = "text" | "pdf" | "image" | "binary";

interface FileEntry {
  name: string;
  filename: string;
  size_bytes: number;
  updated_at: number | string | null;
  kind: FileKind;
}

interface KeyDetail {
  login: string;
  category: string;
  updated_at: number | string | null;
  secret: string;
  host: string;
  note: string;
  signature: "ok" | "tampered" | "private" | string;
}

interface FileView {
  name: string;
  filename: string;
  size_bytes: number;
  kind: FileKind;
  mime: string;
  text: string;
  base64: string;
}

interface ViewerState {
  show: boolean;
  loading: boolean;
  name: string;
  filename: string;
  size_bytes: number;
  kind: FileKind | "";
  mime: string;
  text: string;
  base64: string;
  lines: string[];
  truncated: boolean;
}

interface ToastState {
  show: boolean;
  message: string;
  type: "success" | "info" | "error" | "warning";
}

type KeyFormMode = "generate" | "save";

type HeaderProtectionState =
  | "Standard"
  | "LockedSdr"
  | "LockedSsePdf"
  | "EncryptedContainerSdr";

interface ExplorerBookmark {
  label: string;
  icon: string;
  path: string;
}

interface ScannedExplorerEntry {
  name: string;
  path: string;
  rel_path: string;
  is_dir: boolean;
  size_bytes: number;
  modified_unix: number;
  extension: string;
  kind: "folder" | "pdf" | "zip" | "image" | "sdr" | "text" | "binary" | string;
  header_state: HeaderProtectionState;
  detected_format: string;
  signature: string | null;
  signature_valid: boolean | null;
  has_stego_seal: boolean;
}

interface ExplorerScanResponse {
  current_path: string;
  parent_path: string | null;
  entries: ScannedExplorerEntry[];
}

interface ExplorerProgressEvent {
  phase: string;
  current_bytes: number;
  total_bytes: number;
  percent: number;
  current_item: string | null;
}

interface ArchiveEntryInfo {
  path: string;
  name: string;
  is_dir: boolean;
  compressed_bytes: number;
  uncompressed_bytes: number;
  crc32_hex: string | null;
  compression_method: string;
  kind: string;
}

interface ArchiveListing {
  archive_path: string;
  format: string;
  total_entries: number;
  total_uncompressed_bytes: number;
  signature: string | null;
  signature_valid: boolean | null;
  entries: ArchiveEntryInfo[];
}

interface PdfInspection {
  path: string;
  version: string;
  page_count: number;
  title: string | null;
  author: string | null;
  subject: string | null;
  keywords: string | null;
  sdc_seal: string | null;
  sdr_signature: string | null;
  signature_valid: boolean | null;
  header_state: HeaderProtectionState;
  has_ocg_censorship: boolean;
  no_print_governance: boolean;
  allowed_permissions: string[];
}

interface StegoCapacity {
  path: string;
  carrier_format: string;
  width: number | null;
  height: number | null;
  max_payload_bytes: number;
  currently_sealed: boolean;
}

interface StegoExtractReport {
  found: boolean;
  signature_valid: boolean;
  signature: string | null;
  legacy_seal: string | null;
  payload: {
    author: string;
    secret_message: string;
    timestamp: string;
    carrier_kind: string;
  } | null;
}

interface AuditRecord {
  id: number;
  action: string;
  target: string;
  signature: string | null;
  details: string | null;
  created_at: string;
}

interface ForensicDispatchManifest {
  audit_id: string;
  attachment_path: string;
  attachment_name: string;
  original_name: string;
  protection_scheme: string;
  cipher_suite: string;
  sha256_ciphertext: string;
  signature: string;
  signature_verified: boolean;
  merkle_root: string;
  file_uuid: string;
  total_chunks: number;
  original_bytes: number;
  encrypted_bytes: number;
  compressed_zstd: boolean;
  is_folder_pack: boolean;
  node_mac: string;
  node_os: string;
  generated_at_utc: string;
}

const INACTIVITY_LIMIT_MS = 5 * 60 * 1000;

@Component({
  selector: "app-keys",
  standalone: true,
  imports: [CommonModule, FormsModule, MiapChatComponent],
  templateUrl: "./keys.component.html",
  styleUrls: ["./keys.component.css"],
})
export class KeysComponent implements OnInit, OnDestroy {
  // --- Estado de la bóveda ---
  status: VaultStatus | null = null;
  statusLoading = true;
  statusError = "";
  unlocked = false;

  // --- Creación ---
  createPasskey = "";
  createConfirm = "";
  createError = "";
  creating = false;
  showCreatePass = false;
  showCreateConfirm = false;

  // --- Desbloqueo ---
  unlockPasskey = "";
  unlockError = "";
  unlocking = false;
  showUnlockPass = false;

  // --- Recuperación ---
  showRecovery = false;
  recoveryPhraseInput = "";
  recoveryNewPasskey = "";
  recoveryConfirm = "";
  recoveryError = "";
  recovering = false;
  showRecoveryPass = false;
  showRecoveryConfirm = false;

  // --- Frase de recuperación recién generada ---
  generatedPhrase = "";
  showPhraseModal = false;

  // --- Listado ---
  activeTab: "keys" | "files" | "explorer" | "recent" | "external" | "audit" | "miap" =
    (localStorage.getItem("sdc_keys_last_tab") as "keys" | "files" | "explorer" | "recent" | "external" | "audit" | "miap") || "keys";

  // --- Banco de Llaves Externas / Compartidas ---
  externalKeys: { id: number; label: string; key_tag: string; created_at: string }[] = [];
  shareKeyLabel = "Mi Bóveda Sandra";
  exportedKeyBundle: { label: string; key_tag: string; dek_hex: string; bundle_json: string } | null = null;
  importKeyLabel = "";
  importKeyPayload = "";
  externalKeysBusy = false;
  externalTestResult: { matched_label: string; matched_key_tag: string; filename: string } | null = null;

  // --- Recientes Cifrados y Transferencia a Unidad Externa ---
  recentEncryptedFiles: any[] = [];
  storageDrives: { name: string; mount_point: string; available_bytes: number; total_bytes: number; is_removable: boolean }[] = [];
  isTransferring = false;
  transferProgress = 0;
  transferStatusMessage = "Preparando respaldo...";
  transferModal = {
    show: false,
    destDir: "",
    deleteSource: false,
    passkey: "",
    showPass: false,
    error: "",
  };
  keys: KeyEntry[] = [];
  files: FileEntry[] = [];
  listLoading = false;
  keySearch = "";
  fileSearch = "";
  categoryFilter = "all";

  // --- Explorador de Archivos Protegidos ---
  explorerBookmarks: ExplorerBookmark[] = [];
  explorerPath = localStorage.getItem("sdc_keys_last_explorer_path") || "";
  explorerParentPath: string | null = null;
  explorerPathInput = localStorage.getItem("sdc_keys_last_explorer_path") || "";
  explorerPattern = "";
  explorerSelectors = "";
  explorerQuickChip = "all";
  explorerRecursive = false;
  explorerIncludeHidden = false;
  explorerEntries: ScannedExplorerEntry[] = [];
  explorerLoading = false;
  explorerBusy = false;
  explorerProgress = {
    active: false,
    phase: "",
    percent: 0,
    currentItem: "",
  };

  // --- Modal Inspector ZIP / .sdrpack ---
  archiveModal = {
    show: false,
    loading: false,
    filter: "",
    listing: null as ArchiveListing | null,
  };

  // --- Modal Editor y Gobernanza PDF ---
  pdfModal = {
    show: false,
    loading: false,
    saving: false,
    error: "",
    srcPath: "",
    outPath: "",
    info: null as PdfInspection | null,
    form: {
      title: "",
      author: "",
      subject: "",
      keywords: "",
      watermarkText: "",
      deletePagesRaw: "",
      rotateDegrees: 0,
      applyNoPrint: true,
      signerIdentity: "Sandra Vault Operator",
      saveAsSse: false,
      lockHeaderSdr: false,
    },
  };

  // --- Modal Estudio Esteganográfico (Imágenes & PDF) ---
  stegoModal = {
    show: false,
    loading: false,
    embedding: false,
    extracting: false,
    error: "",
    carrierPath: "",
    outPath: "",
    author: "sandra_vault",
    secretMessage: "",
    capacity: null as StegoCapacity | null,
    extracted: null as StegoExtractReport | null,
    lastEmbedResult: null as {
      output_path: string;
      signature: string;
      psnr_db: number | null;
      embedded_bytes: number;
    } | null,
  };

  // --- Bitácora de Auditoría ---
  auditLogs: AuditRecord[] = [];
  auditLoading = false;

  // --- Modal de Opciones al Cifrar / Desencriptar en el Explorador ---
  cryptoPrompt = {
    show: false,
    kind: "encrypt-single" as
      | "encrypt-single"
      | "encrypt-current-folder"
      | "encrypt-batch"
      | "decrypt-single",
    targetItem: null as ScannedExplorerEntry | null,
    targetLabel: "",
    outputHint: "",
    customOutPath: "",
    /** Al cifrar: true = conservar original, false = borrar original sin cifrar */
    keepOriginalOnEncrypt: true,
    /** Al desencriptar: true = borrar el contenedor .sdr/.sdrpack original tras restaurar */
    deleteEncryptedOnDecrypt: true,
    /** Al cifrar archivo individual: guardar copia en el tab Archivos de la Bóveda */
    saveToVaultFiles: false,
  };

  /** Estado de firma conocido por login (solo tras revelar la clave). */
  signatures: Record<string, string> = {};

  // --- Revelar clave ---
  reveal: KeyDetail & { show: boolean; loading: boolean; secretVisible: boolean } =
    {
      show: false,
      loading: false,
      secretVisible: false,
      login: "",
      category: "",
      updated_at: null,
      secret: "",
      host: "",
      note: "",
      signature: "",
    };

  // --- Formulario generar / guardar ---
  showKeyForm = false;
  keyFormMode: KeyFormMode = "generate";
  keyForm = {
    login: "",
    secret: "",
    category: "",
    host: "",
    note: "",
  };
  keyFormError = "";
  savingKey = false;
  showKeyFormSecret = false;

  // --- Clave recién generada ---
  showGeneratedKey = false;
  generatedKey = { login: "", category: "", value: "" };

  // --- Confirmación de borrado ---
  confirmState = {
    show: false,
    title: "",
    message: "",
    confirmText: "Eliminar",
  };
  private confirmAction: (() => Promise<void> | void) | null = null;
  deleting = false;

  // --- Agregar archivo ---
  showFileForm = false;
  fileForm = {
    name: "",
    path: "",
    originalFilename: "",
    deleteOriginal: false,
  };
  fileFormError = "";
  savingFile = false;

  // --- Exportación ---
  exportBusy: "vault" | "signing" | null = null;
  extracting = false;

  // --- Importación de bóveda existente (sandra_crypt_passwd) ---
  importingVault = false;
  importNotice = "";

  openMiapChannel(): void {
    this.switchTab("miap");
  }

  // --- Visor privado en memoria ---
  viewer: ViewerState = this.emptyViewer();
  viewerBlobUrl: string | null = null;
  viewerSafeUrl: SafeResourceUrl | null = null;
  /** Invalida respuestas asíncronas de vistas cerradas antes de terminar. */
  private viewerRequestId = 0;
  /** Invalida respuestas asíncronas de claves ocultadas antes de terminar. */
  private revealRequestId = 0;

  // --- Bloqueo / inactividad ---
  locking = false;
  private lastActivity = Date.now();
  private inactivityTimer: ReturnType<typeof setInterval> | null = null;
  private readonly activityEvents = [
    "mousedown",
    "mousemove",
    "keydown",
    "touchstart",
    "wheel",
  ];
  private readonly activityHandler = () => {
    this.lastActivity = Date.now();
  };

  // --- Envío forense hacia Área de Seguridad ---
  dispatchingMail = false;

  // --- Toast local ---
  toast: ToastState = { show: false, message: "", type: "info" };
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private sanitizer: DomSanitizer,
    private appState: AppStateService,
    private securityService: SecurityService,
    private cdr: ChangeDetectorRef,
  ) {}

  ngOnInit(): void {
    this.startInactivityWatch();
    void this.refreshStatus();
  }

  ngOnDestroy(): void {
    // Limpiar UI local al cambiar de pestaña, manteniendo la bóveda abierta mientras el usuario opera en la plataforma.
    this.stopInactivityWatch();
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.closeViewer();
    this.clearSensitiveState();
  }

  // ==========================================================================
  // Consulta de estado
  // ==========================================================================

  async refreshStatus(): Promise<void> {
    this.statusLoading = true;
    this.statusError = "";
    try {
      const status = await invoke<VaultStatus>("keys_vault_status");
      this.status = status;
      this.unlocked = !!status.unlocked;
      if (this.unlocked) {
        await this.loadList();
        this.resetInactivity();
      }
    } catch (e) {
      this.status = null;
      this.unlocked = false;
      this.statusError = this.errMsg(e);
    } finally {
      this.statusLoading = false;
    }
  }

  async loadList(): Promise<void> {
    this.listLoading = true;
    try {
      const res = await invoke<{ keys: KeyEntry[]; files: FileEntry[] }>(
        "keys_list",
      );
      this.keys = res?.keys || [];
      this.files = res?.files || [];
      this.status = {
        exists: true,
        unlocked: true,
        entries: this.keys.length,
        files: this.files.length,
      };
      if (this.activeTab === "explorer" || this.explorerBookmarks.length === 0) {
        void this.initExplorer();
      }
      void this.loadExternalKeys();
      void this.loadRecentEncryptedFiles();
    } catch (e) {
      this.showToast("No se pudo leer la bóveda: " + this.errMsg(e), "error");
    } finally {
      this.listLoading = false;
    }
  }

  // ==========================================================================
  // Crear / desbloquear / recuperar
  // ==========================================================================

  async createVault(): Promise<void> {
    this.createError = "";
    if (this.createPasskey.length < 8) {
      this.createError = "La contraseña maestra debe tener al menos 8 caracteres.";
      return;
    }
    if (this.createPasskey !== this.createConfirm) {
      this.createError = "Las contraseñas no coinciden.";
      return;
    }

    this.creating = true;
    try {
      const res = await invoke<{ recovery_phrase: string }>(
        "keys_vault_init",
        { passkey: this.createPasskey },
      );
      this.generatedPhrase = res?.recovery_phrase || "";
      this.showPhraseModal = true;
      this.createPasskey = "";
      this.createConfirm = "";
      this.showCreatePass = false;
      this.showCreateConfirm = false;
      await this.refreshStatus();
    } catch (e) {
      this.createError = "No se pudo crear la bóveda: " + this.errMsg(e);
    } finally {
      this.creating = false;
    }
  }

  async unlockVault(): Promise<void> {
    this.unlockError = "";
    if (!this.unlockPasskey) {
      this.unlockError = "Ingrese su contraseña maestra.";
      return;
    }

    this.unlocking = true;
    try {
      const res = await invoke<VaultStatus>("keys_vault_unlock", {
        passkey: this.unlockPasskey,
      });
      this.status = res;
      this.unlocked = !!res?.unlocked;
      this.unlockPasskey = "";
      this.showUnlockPass = false;
      if (this.unlocked) {
        this.importNotice = "";
        await this.loadList();
        this.resetInactivity();
        this.showToast("Bóveda desbloqueada", "success");
      } else {
        this.unlockError =
          "No se pudo desbloquear la bóveda con esa contraseña.";
      }
    } catch (e) {
      this.unlockError =
        "Contraseña maestra incorrecta o bóveda no disponible. " +
        this.errMsg(e);
    } finally {
      this.unlocking = false;
    }
  }

  toggleRecovery(): void {
    this.showRecovery = !this.showRecovery;
    this.recoveryError = "";
    this.showRecoveryPass = false;
    this.showRecoveryConfirm = false;
    if (!this.showRecovery) {
      this.recoveryPhraseInput = "";
      this.recoveryNewPasskey = "";
      this.recoveryConfirm = "";
    }
  }

  get recoveryWordsList(): string[] {
    const raw = (this.recoveryPhraseInput || "").trim();
    if (!raw) return [];
    return raw
      .split(/[\s,;|\-]+/)
      .map((w) => w.trim().toLowerCase())
      .filter((w) => w.length > 0);
  }

  get recoveryWordCount(): number {
    return this.recoveryWordsList.length;
  }

  async pasteRecoveryPhrase(): Promise<void> {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip && clip.trim()) {
        this.recoveryPhraseInput = clip.trim();
        this.recoveryError = "";
      }
    } catch {
      this.showToast("Use Cmd+V o Ctrl+V para pegar la frase", "info");
    }
  }

  clearRecoveryPhrase(): void {
    this.recoveryPhraseInput = "";
    this.recoveryError = "";
  }

  async recoverVault(): Promise<void> {
    this.recoveryError = "";
    const words = this.recoveryWordsList;
    if (words.length === 0) {
      this.recoveryError = "Ingrese la frase de recuperación de 12 palabras.";
      return;
    }
    if (words.length !== 12) {
      this.recoveryError = `La frase debe contener exactamente 12 palabras (detectadas: ${words.length}).`;
      return;
    }
    if (this.recoveryNewPasskey.length < 8) {
      this.recoveryError =
        "La nueva contraseña maestra debe tener al menos 8 caracteres.";
      return;
    }
    if (this.recoveryNewPasskey !== this.recoveryConfirm) {
      this.recoveryError = "Las contraseñas no coinciden.";
      return;
    }

    const normalizedPhrase = words.join("-");

    this.recovering = true;
    try {
      await invoke("keys_recover", {
        phrase: normalizedPhrase,
        newPasskey: this.recoveryNewPasskey,
      });
      this.recoveryPhraseInput = "";
      this.recoveryNewPasskey = "";
      this.recoveryConfirm = "";
      this.showRecoveryPass = false;
      this.showRecoveryConfirm = false;
      this.showRecovery = false;
      await this.refreshStatus();
      if (this.unlocked) {
        this.showToast("Acceso recuperado y bóveda desbloqueada", "success");
      } else {
        this.showToast(
          "Acceso recuperado. Ingrese su nueva contraseña maestra.",
          "success",
        );
      }
    } catch (e) {
      this.recoveryError = "No se pudo recuperar el acceso: " + this.errMsg(e);
    } finally {
      this.recovering = false;
    }
  }

  closePhraseModal(): void {
    this.showPhraseModal = false;
    this.generatedPhrase = "";
    this.showToast(
      "Guarde la frase offline: sin ella no podrá recuperar la bóveda.",
      "warning",
    );
  }

  // ==========================================================================
  // Importación de bóveda existente (sandra_crypt_passwd)
  // ==========================================================================

  async importVault(): Promise<void> {
    if (this.importingVault) return;
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      // Sin filtros: el archivo exportado por el CLI puede no tener extensión.
      const selected = await open({
        multiple: false,
        directory: false,
        title: "Seleccione la bóveda de sandra_crypt_passwd (.db)",
      });
      const srcPath = Array.isArray(selected) ? selected[0] : selected;
      if (!srcPath) return;

      const status = await invoke<VaultStatus>("keys_vault_status");
      if (status?.exists) {
        this.askConfirm(
          "Reemplazar bóveda local",
          "Ya existe una bóveda en este equipo. Se guardará un respaldo automático y se reemplazará por la bóveda importada. Al desbloquear con su contraseña original conservará las mismas claves y llave de firma. ¿Continuar?",
          () => this.runImport(String(srcPath), true),
          "Importar y reemplazar",
        );
        return;
      }
      await this.runImport(String(srcPath), false);
    } catch (e) {
      this.showToast(
        "No se pudo importar la bóveda: " + this.errMsg(e),
        "error",
      );
    }
  }

  private async runImport(
    srcPath: string,
    overwrite: boolean,
  ): Promise<void> {
    this.importingVault = true;
    this.importNotice = "";
    this.unlockError = "";
    try {
      const res = await invoke<{
        path: string;
        entries: number;
        files: number;
        backup_path: string | null;
      }>("keys_import_vault", { srcPath, overwrite });

      const summary = `${res?.entries ?? 0} claves y ${res?.files ?? 0} archivos`;
      this.importNotice =
        `Bóveda importada (${summary}). Use su contraseña maestra original para desbloquear.` +
        (res?.backup_path ? ` Respaldo: ${res.backup_path}` : "");

      this.unlockPasskey = "";
      await this.refreshStatus();
      this.showToast(
        "Bóveda importada. Desbloquéela con su contraseña original.",
        "success",
      );
    } catch (e) {
      const msg = this.errMsg(e);
      if (!overwrite && msg.includes("VAULT_EXISTS")) {
        this.askConfirm(
          "Reemplazar bóveda local",
          "Ya existe una bóveda en este equipo. Se guardará un respaldo automático antes de reemplazarla. ¿Continuar?",
          () => this.runImport(srcPath, true),
          "Importar y reemplazar",
        );
      } else {
        this.showToast("No se pudo importar la bóveda: " + msg, "error");
      }
    } finally {
      this.importingVault = false;
    }
  }

  // ==========================================================================
  // Bloqueo
  // ==========================================================================

  async lockVault(byInactivity: boolean = false): Promise<void> {
    if (this.locking) return;
    this.locking = true;
    try {
      await invoke("keys_vault_lock");
    } catch {
      // El bloqueo remoto es best-effort; igualmente limpiamos el estado local.
    } finally {
      this.locking = false;
    }

    this.unlocked = false;
    if (this.status) {
      this.status = { ...this.status, unlocked: false };
    }
    this.clearSensitiveState();
    this.closeViewer();
    this.showToast(
      byInactivity
        ? "Bóveda bloqueada por inactividad"
        : "Bóveda bloqueada",
      byInactivity ? "warning" : "info",
    );
  }

  private startInactivityWatch(): void {
    this.activityEvents.forEach((evt) =>
      document.addEventListener(evt, this.activityHandler, { passive: true }),
    );
    this.inactivityTimer = setInterval(() => {
      if (!this.unlocked) return;
      if (Date.now() - this.lastActivity >= INACTIVITY_LIMIT_MS) {
        void this.lockVault(true);
      }
    }, 5000);
  }

  private stopInactivityWatch(): void {
    this.activityEvents.forEach((evt) =>
      document.removeEventListener(evt, this.activityHandler),
    );
    if (this.inactivityTimer) {
      clearInterval(this.inactivityTimer);
      this.inactivityTimer = null;
    }
  }

  private resetInactivity(): void {
    this.lastActivity = Date.now();
  }

  // ==========================================================================
  // Exportaciones
  // ==========================================================================

  async exportVault(): Promise<void> {
    if (this.exportBusy) return;
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const destPath = await save({
        defaultPath: "sandra-vault.keys",
        filters: [
          { name: "Bóveda de claves", extensions: ["keys", "vault", "bin"] },
        ],
      });
      if (!destPath) return;

      this.exportBusy = "vault";
      await invoke("keys_export_vault", { destPath });
      this.showToast("Bóveda exportada correctamente", "success");
    } catch (e) {
      this.showToast("No se pudo exportar la bóveda: " + this.errMsg(e), "error");
    } finally {
      this.exportBusy = null;
    }
  }

  async exportSigningKey(): Promise<void> {
    if (this.exportBusy) return;
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const destPath = await save({
        defaultPath: "sandra-signing.key",
        filters: [{ name: "Llave de firma", extensions: ["key", "pem"] }],
      });
      if (!destPath) return;

      this.exportBusy = "signing";
      await invoke("keys_export_signing_key", { destPath });
      this.showToast("Llave de firma exportada correctamente", "success");
    } catch (e) {
      this.showToast(
        "No se pudo exportar la llave de firma: " + this.errMsg(e),
        "error",
      );
    } finally {
      this.exportBusy = null;
    }
  }

  // ==========================================================================
  // Claves: filtros
  // ==========================================================================

  get categories(): string[] {
    const unique = new Set<string>();
    this.keys.forEach((k) => {
      if (k.category) unique.add(k.category);
    });
    return Array.from(unique).sort((a, b) => a.localeCompare(b));
  }

  get filteredKeys(): KeyEntry[] {
    const term = this.keySearch.trim().toLowerCase();
    return this.keys.filter((k) => {
      if (this.categoryFilter !== "all" && k.category !== this.categoryFilter) {
        return false;
      }
      if (!term) return true;
      return (
        (k.login || "").toLowerCase().includes(term) ||
        (k.category || "").toLowerCase().includes(term) ||
        (k.fingerprint || "").toLowerCase().includes(term)
      );
    });
  }

  get phraseWords(): string[] {
    const phrase = (this.generatedPhrase || "").trim();
    if (!phrase) return [];
    return phrase.split(/[\s,-]+/).filter((w) => w.length > 0);
  }

  get filteredFiles(): FileEntry[] {
    const term = this.fileSearch.trim().toLowerCase();
    if (!term) return this.files;
    return this.files.filter(
      (f) =>
        (f.name || "").toLowerCase().includes(term) ||
        (f.filename || "").toLowerCase().includes(term) ||
        (f.kind || "").toLowerCase().includes(term),
    );
  }

  signatureFor(login: string): string | null {
    return this.signatures[login] || null;
  }

  // ==========================================================================
  // Claves: revelar / generar / guardar / eliminar
  // ==========================================================================

  async revealKey(entry: KeyEntry): Promise<void> {
    const requestId = ++this.revealRequestId;
    this.reveal = {
      show: true,
      loading: true,
      secretVisible: false,
      login: entry.login,
      category: entry.category,
      updated_at: entry.updated_at,
      secret: "",
      host: "",
      note: "",
      signature: "",
    };

    try {
      const detail = await invoke<KeyDetail>("keys_get", {
        login: entry.login,
      });
      // Si el modal se cerró mientras descifraba, se descarta la respuesta.
      if (requestId !== this.revealRequestId) return;
      this.reveal = {
        show: true,
        loading: false,
        secretVisible: false,
        login: detail.login,
        category: detail.category,
        updated_at: detail.updated_at,
        secret: detail.secret,
        host: detail.host || "",
        note: detail.note || "",
        signature: detail.signature,
      };
      if (detail.signature) {
        this.signatures[detail.login] = detail.signature;
      }
    } catch (e) {
      if (requestId !== this.revealRequestId) return;
      this.reveal.show = false;
      this.showToast("No se pudo revelar la clave: " + this.errMsg(e), "error");
    }
  }

  closeReveal(): void {
    this.revealRequestId++;
    this.reveal = {
      show: false,
      loading: false,
      secretVisible: false,
      login: "",
      category: "",
      updated_at: null,
      secret: "",
      host: "",
      note: "",
      signature: "",
    };
  }

  toggleRevealSecret(): void {
    this.reveal.secretVisible = !this.reveal.secretVisible;
  }

  openGenerateForm(): void {
    this.keyFormMode = "generate";
    this.keyForm = { login: "", secret: "", category: "", host: "", note: "" };
    this.keyFormError = "";
    this.showKeyFormSecret = false;
    this.showKeyForm = true;
  }

  openSaveForm(): void {
    this.keyFormMode = "save";
    this.keyForm = { login: "", secret: "", category: "", host: "", note: "" };
    this.keyFormError = "";
    this.showKeyFormSecret = false;
    this.showKeyForm = true;
  }

  closeKeyForm(): void {
    this.showKeyForm = false;
    this.keyForm = { login: "", secret: "", category: "", host: "", note: "" };
    this.keyFormError = "";
    this.showKeyFormSecret = false;
  }

  async submitKeyForm(): Promise<void> {
    this.keyFormError = "";
    if (!this.keyForm.login.trim()) {
      this.keyFormError = "El login o identificador es obligatorio.";
      return;
    }
    if (!this.keyForm.category.trim()) {
      this.keyFormError = "La categoría es obligatoria.";
      return;
    }
    if (this.keyFormMode === "save" && !this.keyForm.secret) {
      this.keyFormError = "El secreto es obligatorio.";
      return;
    }

    this.savingKey = true;
    try {
      if (this.keyFormMode === "generate") {
        const res = await invoke<{ key: string; login: string; category: string }>(
          "keys_generate",
          {
            login: this.keyForm.login.trim(),
            category: this.keyForm.category.trim(),
            host: this.keyForm.host.trim(),
            note: this.keyForm.note.trim(),
          },
        );
        this.generatedKey = {
          login: res?.login || this.keyForm.login.trim(),
          category: res?.category || this.keyForm.category.trim(),
          value: res?.key || "",
        };
        this.showGeneratedKey = true;
        this.closeKeyForm();
      } else {
        await invoke("keys_save", {
          login: this.keyForm.login.trim(),
          secret: this.keyForm.secret,
          category: this.keyForm.category.trim(),
          host: this.keyForm.host.trim(),
          note: this.keyForm.note.trim(),
        });
        this.closeKeyForm();
        this.showToast("Secreto guardado en la bóveda", "success");
      }
      await this.loadList();
    } catch (e) {
      this.keyFormError =
        (this.keyFormMode === "generate"
          ? "No se pudo generar la clave: "
          : "No se pudo guardar el secreto: ") + this.errMsg(e);
    } finally {
      this.savingKey = false;
    }
  }

  closeGeneratedKey(): void {
    this.showGeneratedKey = false;
    this.generatedKey = { login: "", category: "", value: "" };
  }

  askDeleteKey(entry: KeyEntry): void {
    this.askConfirm(
      "Eliminar clave",
      `Se eliminará permanentemente la clave «${entry.login}». Esta acción no se puede deshacer.`,
      async () => {
        this.deleting = true;
        try {
          await invoke("keys_delete", { login: entry.login });
          delete this.signatures[entry.login];
          await this.loadList();
          this.showToast("Clave eliminada", "success");
        } catch (e) {
          this.showToast(
            "No se pudo eliminar la clave: " + this.errMsg(e),
            "error",
          );
        } finally {
          this.deleting = false;
        }
      },
    );
  }

  // ==========================================================================
  // Archivos: agregar / ver / extraer / eliminar
  // ==========================================================================

  async pickFile(): Promise<void> {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        multiple: false,
        filters: [
          {
            name: "Documentos",
            extensions: [
              "pdf",
              "txt",
              "md",
              "json",
              "pem",
              "png",
              "jpg",
              "jpeg",
              "webp",
            ],
          },
        ],
      });
      if (!selected) return;

      const path = Array.isArray(selected) ? selected[0] : selected;
      if (!path) return;

      const filename = this.basename(path);
      const suggested = filename.replace(/\.[^.]+$/, "") || filename;
      this.fileForm = {
        name: suggested,
        path,
        originalFilename: filename,
        deleteOriginal: false,
      };
      this.fileFormError = "";
      this.showFileForm = true;
    } catch (e) {
      this.showToast("No se pudo abrir el selector: " + this.errMsg(e), "error");
    }
  }

  closeFileForm(): void {
    this.showFileForm = false;
    this.fileForm = {
      name: "",
      path: "",
      originalFilename: "",
      deleteOriginal: false,
    };
    this.fileFormError = "";
  }

  async saveFile(): Promise<void> {
    this.fileFormError = "";
    if (!this.fileForm.name.trim()) {
      this.fileFormError = "El nombre lógico del archivo es obligatorio.";
      return;
    }
    if (!this.fileForm.path) {
      this.fileFormError = "No hay un archivo seleccionado.";
      return;
    }

    this.savingFile = true;
    try {
      const res = await invoke<{ name: string; filename: string; size_bytes: number }>(
        "keys_save_file",
        {
          name: this.fileForm.name.trim(),
          path: this.fileForm.path,
          deleteOriginal: this.fileForm.deleteOriginal,
        },
      );
      this.closeFileForm();
      this.showToast(
        `«${res?.name || "Archivo"}» guardado (${this.formatSize(
          res?.size_bytes || 0,
        )})`,
        "success",
      );
      this.activeTab = "files";
      await this.loadList();
    } catch (e) {
      this.fileFormError = "No se pudo guardar el archivo: " + this.errMsg(e);
    } finally {
      this.savingFile = false;
    }
  }

  async viewFile(entry: FileEntry): Promise<void> {
    // Limpia cualquier visor previo antes de abrir uno nuevo.
    this.closeViewer();
    const requestId = ++this.viewerRequestId;

    this.viewer = {
      ...this.emptyViewer(),
      show: true,
      loading: true,
      name: entry.name,
      filename: entry.filename,
      size_bytes: entry.size_bytes,
      kind: entry.kind,
    };

    try {
      const res = await invoke<FileView>("keys_view_file", {
        name: entry.name,
      });

      // Si el visor se cerró mientras descifraba, se descarta la respuesta.
      if (requestId !== this.viewerRequestId) return;

      this.viewer = {
        show: true,
        loading: false,
        name: res?.name || entry.name,
        filename: res?.filename || entry.filename,
        size_bytes: res?.size_bytes ?? entry.size_bytes,
        kind: res?.kind || entry.kind,
        mime: res?.mime || "",
        text: res?.text || "",
        base64: res?.base64 || "",
        lines: [],
        truncated: false,
      };

      if (this.viewer.kind === "text") {
        const allLines = (this.viewer.text || "").split(/\r?\n/);
        if (allLines.length > 5000) {
          this.viewer.lines = allLines.slice(0, 5000);
          this.viewer.truncated = true;
        } else {
          this.viewer.lines = allLines;
        }
      } else if (this.viewer.kind === "pdf" || this.viewer.kind === "image") {
        const mime = this.resolveMime(
          this.viewer.mime,
          this.viewer.filename,
          this.viewer.kind,
        );
        const blob = this.base64ToBlob(this.viewer.base64, mime);
        this.viewerBlobUrl = URL.createObjectURL(blob);
        if (this.viewer.kind === "pdf") {
          this.viewerSafeUrl = this.sanitizer.bypassSecurityTrustResourceUrl(
            this.viewerBlobUrl,
          );
        }
      }
    } catch (e) {
      if (requestId !== this.viewerRequestId) return;
      this.closeViewer();
      this.showToast("No se pudo abrir el archivo: " + this.errMsg(e), "error");
    }
  }

  closeViewer(): void {
    this.viewerRequestId++;
    if (this.viewerBlobUrl) {
      URL.revokeObjectURL(this.viewerBlobUrl);
      this.viewerBlobUrl = null;
    }
    this.viewerSafeUrl = null;
    this.viewer = this.emptyViewer();
  }

  async extractEntry(entry: FileEntry): Promise<void> {
    await this.extractByName(entry.name, entry.filename || entry.name);
  }

  async extractViewer(): Promise<void> {
    if (!this.viewer.show) return;
    await this.extractByName(
      this.viewer.name,
      this.viewer.filename || this.viewer.name,
    );
  }

  private async extractByName(name: string, defaultFilename: string): Promise<void> {
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const destPath = await save({ defaultPath: defaultFilename });
      if (!destPath) return;

      this.extracting = true;
      await invoke("keys_extract_file", { name, destPath });
      this.showToast("Archivo extraído correctamente", "success");
    } catch (e) {
      this.showToast("No se pudo extraer el archivo: " + this.errMsg(e), "error");
    } finally {
      this.extracting = false;
    }
  }

  async shareViewer(): Promise<void> {
    if (!this.viewer.show) return;
    const nav = navigator as Navigator & {
      share?: (data: { title?: string; text?: string; files?: File[] }) => Promise<void>;
      canShare?: (data: { files?: File[] }) => boolean;
    };

    try {
      if (nav.share) {
        if (
          (this.viewer.kind === "pdf" ||
            this.viewer.kind === "image" ||
            this.viewer.kind === "binary") &&
          this.viewer.base64
        ) {
          const mime = this.resolveMime(
            this.viewer.mime,
            this.viewer.filename,
            this.viewer.kind,
          );
          const blob = this.base64ToBlob(this.viewer.base64, mime);
          const file = new File(
            [blob],
            this.viewer.filename || this.viewer.name,
            { type: mime },
          );
          if (!nav.canShare || nav.canShare({ files: [file] })) {
            await nav.share({
              title: this.viewer.name,
              files: [file],
            });
            return;
          }
        }

        if (this.viewer.kind === "text" && this.viewer.text) {
          const snippet =
            this.viewer.text.length > 1200
              ? this.viewer.text.slice(0, 1200) + "…"
              : this.viewer.text;
          await nav.share({ title: this.viewer.name, text: snippet });
          return;
        }

        await nav.share({
          title: this.viewer.name,
          text: this.viewer.filename || this.viewer.name,
        });
        return;
      }

      // Sin API de compartir: texto al portapapeles, archivos se extraen.
      if (this.viewer.kind === "text" && this.viewer.text) {
        await this.copyText(this.viewer.text);
      } else {
        await this.extractViewer();
      }
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") return;
      if (this.viewer.kind === "text" && this.viewer.text) {
        await this.copyText(this.viewer.text);
      } else {
        await this.extractViewer();
      }
    }
  }

  async shareEntry(entry: FileEntry): Promise<void> {
    // Carga el contenido en el visor privado y delega en el flujo de compartir.
    await this.viewFile(entry);
    if (this.viewer.show && !this.viewer.loading) {
      await this.shareViewer();
    }
  }

  askDeleteFile(file: FileEntry): void {
    this.askConfirm(
      "Eliminar archivo",
      `Se eliminará permanentemente «${file.name}» de la bóveda. Esta acción no se puede deshacer.`,
      async () => {
        this.deleting = true;
        try {
          await invoke("keys_delete_file", { name: file.name });
          await this.loadList();
          this.showToast("Archivo eliminado", "success");
        } catch (e) {
          this.showToast(
            "No se pudo eliminar el archivo: " + this.errMsg(e),
            "error",
          );
        } finally {
          this.deleting = false;
        }
      },
    );
  }

  // ==========================================================================
  // Confirmación genérica
  // ==========================================================================

  private askConfirm(
    title: string,
    message: string,
    action: () => Promise<void> | void,
    confirmText: string = "Eliminar",
  ): void {
    this.confirmState = { show: true, title, message, confirmText };
    this.confirmAction = action;
  }

  async runConfirm(): Promise<void> {
    const action = this.confirmAction;
    this.confirmState.show = false;
    this.confirmAction = null;
    if (action) await action();
  }

  cancelConfirm(): void {
    this.confirmState.show = false;
    this.confirmAction = null;
  }

  // ==========================================================================
  // Portapapeles
  // ==========================================================================

  async copyText(text: string): Promise<void> {
    if (!text) {
      this.showToast("No hay contenido para copiar", "warning");
      return;
    }
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard API no disponible");
      }
      await navigator.clipboard.writeText(text);
      this.showToast("Copiado al portapapeles", "success");
    } catch {
      if (this.fallbackCopy(text)) {
        this.showToast("Copiado al portapapeles", "success");
      } else {
        this.showToast("No se pudo copiar al portapapeles", "error");
      }
    }
  }

  private fallbackCopy(text: string): boolean {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.top = "-1000px";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }

  // ==========================================================================
  // Helpers de presentación
  // ==========================================================================

  formatSize(bytes: number): string {
    if (bytes === null || bytes === undefined || isNaN(bytes)) return "—";
    if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let value = bytes;
    let index = -1;
    do {
      value /= 1024;
      index++;
    } while (value >= 1024 && index < units.length - 1);
    return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[index]}`;
  }

  formatDate(value: number | string | null | undefined): string {
    if (value === null || value === undefined || value === "") return "—";
    let date: Date;
    if (typeof value === "number" || /^\d+$/.test(String(value).trim())) {
      const n = Number(value);
      date = new Date(n < 1e12 ? n * 1000 : n);
    } else {
      date = new Date(String(value));
    }
    if (isNaN(date.getTime())) return String(value);
    return date.toLocaleString("es-VE", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  formatFingerprint(fingerprint: string | null | undefined): string {
    const fp = (fingerprint || "").trim();
    if (!fp) return "—";
    if (fp.length <= 30) return fp;
    return `${fp.slice(0, 14)}…${fp.slice(-12)}`;
  }

  fileIcon(kind: string): string {
    switch (kind) {
      case "text":
        return "fas fa-file-lines";
      case "pdf":
        return "fas fa-file-pdf";
      case "image":
        return "fas fa-file-image";
      default:
        return "fas fa-file-binary";
    }
  }

  fileKindLabel(kind: string): string {
    switch (kind) {
      case "text":
        return "Texto";
      case "pdf":
        return "PDF";
      case "image":
        return "Imagen";
      default:
        return "Binario";
    }
  }

  signatureLabel(signature: string | null): string {
    switch (signature) {
      case "ok":
        return "Firma OK";
      case "tampered":
        return "Alterada";
      case "private":
        return "Privada";
      default:
        return "Sin verificar";
    }
  }

  signatureIcon(signature: string | null): string {
    switch (signature) {
      case "ok":
        return "fas fa-shield-alt";
      case "tampered":
        return "fas fa-triangle-exclamation";
      case "private":
        return "fas fa-user-lock";
      default:
        return "fas fa-shield";
    }
  }

  toastIcon(type: string): string {
    switch (type) {
      case "success":
        return "fas fa-check-circle";
      case "error":
        return "fas fa-times-circle";
      case "warning":
        return "fas fa-exclamation-triangle";
      default:
        return "fas fa-info-circle";
    }
  }

  trackByLogin(_index: number, item: KeyEntry): string {
    return item.login;
  }

  trackByFileName(_index: number, item: FileEntry): string {
    return item.name;
  }

  trackByIndex(index: number): number {
    return index;
  }

  // ==========================================================================
  // Helpers internos
  // ==========================================================================

  private emptyViewer(): ViewerState {
    return {
      show: false,
      loading: false,
      name: "",
      filename: "",
      size_bytes: 0,
      kind: "",
      mime: "",
      text: "",
      base64: "",
      lines: [],
      truncated: false,
    };
  }

  private clearSensitiveState(): void {
    this.revealRequestId++;
    this.viewerRequestId++;
    this.keys = [];
    this.files = [];
    this.signatures = {};
    this.reveal = {
      show: false,
      loading: false,
      secretVisible: false,
      login: "",
      category: "",
      updated_at: null,
      secret: "",
      host: "",
      note: "",
      signature: "",
    };
    this.generatedPhrase = "";
    this.showPhraseModal = false;
    this.generatedKey = { login: "", category: "", value: "" };
    this.showGeneratedKey = false;
    this.keyForm = { login: "", secret: "", category: "", host: "", note: "" };
    this.showKeyForm = false;
    this.keyFormError = "";
    this.fileForm = {
      name: "",
      path: "",
      originalFilename: "",
      deleteOriginal: false,
    };
    this.showFileForm = false;
    this.fileFormError = "";
    this.confirmState.show = false;
    this.confirmAction = null;
    this.unlockPasskey = "";
    this.showUnlockPass = false;
    this.createPasskey = "";
    this.createConfirm = "";
    this.showCreatePass = false;
    this.showCreateConfirm = false;
    this.recoveryPhraseInput = "";
    this.recoveryNewPasskey = "";
    this.recoveryConfirm = "";
    this.showRecoveryPass = false;
    this.showRecoveryConfirm = false;
    this.showKeyFormSecret = false;
    this.showRecovery = false;
    this.keySearch = "";
    this.fileSearch = "";
    this.categoryFilter = "all";
    this.explorerBookmarks = [];
    this.explorerEntries = [];
    this.explorerPath = "";
    this.explorerPathInput = "";
    this.explorerParentPath = null;
    this.explorerPattern = "";
    this.explorerSelectors = "";
    this.explorerQuickChip = "all";
    this.explorerProgress = { active: false, phase: "", percent: 0, currentItem: "" };
    this.closeArchiveModal();
    this.closePdfModal();
    this.closeStegoModal();
    this.closeCryptoPrompt();
    this.auditLogs = [];
  }

  // ==========================================================================
  // Explorador de Archivos Protegidos, ZIP, PDF, Cabeceras y Esteganografía
  // ==========================================================================

  switchTab(tab: "keys" | "files" | "explorer" | "recent" | "external" | "audit" | "miap"): void {
    this.activeTab = tab;
    try {
      localStorage.setItem("sdc_keys_last_tab", tab);
    } catch {}
    if (tab === "explorer") {
      if (!this.explorerPath) {
        void this.initExplorer();
      } else {
        void this.scanExplorer();
      }
    } else if (tab === "recent") {
      void this.loadRecentEncryptedFiles();
    } else if (tab === "external") {
      void this.loadExternalKeys();
    } else if (tab === "audit") {
      void this.loadAuditLogs();
    }
  }

  async loadRecentEncryptedFiles(): Promise<void> {
    try {
      this.recentEncryptedFiles = (await invoke<any[]>("keys_recent_encrypted_list")) || [];
    } catch {
      this.recentEncryptedFiles = [];
    }
  }

  async deleteExplorerFile(path: string, name: string): Promise<void> {
    if (!confirm(`¿Eliminar permanentemente "${name}" del disco?`)) return;
    try {
      await invoke("keys_explorer_delete_file", { path });
      this.showToast(`Documento "${name}" eliminado`, "info");
      await this.loadRecentEncryptedFiles();
      if (this.activeTab === "explorer") {
        await this.scanExplorer();
      }
    } catch (e) {
      this.showToast("No se pudo eliminar: " + this.errMsg(e), "error");
    }
  }

  async openTransferModal(): Promise<void> {
    this.transferModal = {
      show: true,
      destDir: "",
      deleteSource: false,
      passkey: "",
      showPass: false,
      error: "",
    };
    await this.loadRecentEncryptedFiles();
    try {
      this.storageDrives = (await invoke<any[]>("keys_list_storage_drives")) || [];
      if (this.storageDrives.length > 0) {
        const removable = this.storageDrives.find((d) => d.is_removable);
        this.transferModal.destDir = (removable || this.storageDrives[0]).mount_point;
      }
    } catch {
      this.storageDrives = [];
    }
  }

  closeTransferModal(): void {
    this.transferModal.show = false;
    this.transferModal.passkey = "";
  }

  async pickTransferFolder(): Promise<void> {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const dest = await open({ directory: true, multiple: false });
      const destDir = Array.isArray(dest) ? dest[0] : dest;
      if (destDir && typeof destDir === "string") {
        this.transferModal.destDir = destDir;
      }
    } catch {}
  }

  async executeTransferModal(): Promise<void> {
    if (this.isTransferring) return;
    this.transferModal.error = "";
    if (!this.transferModal.destDir) {
      this.transferModal.error = "Selecciona una unidad o carpeta de destino.";
      return;
    }
    if (!this.transferModal.passkey.trim()) {
      this.transferModal.error = "Ingresa la clave de la bóveda para autorizar la copia respaldo.";
      return;
    }

    const paths = this.recentEncryptedFiles.filter((f) => f.exists).map((f) => f.file_path);
    const passkey = this.transferModal.passkey;
    const destDir = this.transferModal.destDir;
    const deleteSource = this.transferModal.deleteSource;

    this.transferModal.show = false;
    this.isTransferring = true;
    this.transferProgress = 5;
    this.transferStatusMessage = "Iniciando transferencia de respaldo...";

    const onProgress = new Channel<{
      phase: string;
      current_bytes: number;
      total_bytes: number;
      percent: number;
      current_item: string | null;
    }>();
    onProgress.onmessage = (ev) => {
      this.transferProgress = Math.max(this.transferProgress, ev.percent || 0);
      if (ev.current_item) {
        this.transferStatusMessage = ev.current_item;
      }
    };

    try {
      const res = await invoke<any>("keys_transfer_to_external_drive", {
        passkey,
        destDir,
        filePaths: paths,
        deleteSource,
        onProgress,
      });
      this.transferProgress = 100;
      this.transferModal.passkey = "";
      this.showToast(
        `Respaldo estructurado creado en: ${res.backup_dir || res.ssv_path}` +
          (res.deleted_count > 0 ? ` (${res.deleted_count} eliminados del origen)` : ""),
        "success",
      );
      await this.loadRecentEncryptedFiles();
      if (this.activeTab === "explorer") {
        await this.scanExplorer();
      }
    } catch (e) {
      this.transferModal.show = true;
      this.transferModal.error = this.errMsg(e);
    } finally {
      this.isTransferring = false;
    }
  }

  async loadExternalKeys(): Promise<void> {
    try {
      this.externalKeys = (await invoke<any[]>("keys_external_list")) || [];
    } catch {
      this.externalKeys = [];
    }
  }

  async exportShareKey(): Promise<void> {
    try {
      this.exportedKeyBundle = await invoke<any>("keys_export_share_key", {
        label: this.shareKeyLabel || "Mi Bóveda Sandra",
      });
      this.showToast(`Llave generada (${this.exportedKeyBundle?.key_tag})`, "success");
    } catch (e) {
      this.showToast("No se pudo exportar la llave: " + this.errMsg(e), "error");
    }
  }

  copyShareKeyBundle(): void {
    if (!this.exportedKeyBundle?.bundle_json) return;
    navigator.clipboard.writeText(this.exportedKeyBundle.bundle_json);
    this.showToast("Llave compartida copiada al portapapeles", "success");
  }

  downloadShareKeyFile(): void {
    if (!this.exportedKeyBundle?.bundle_json) return;
    const blob = new Blob([this.exportedKeyBundle.bundle_json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(this.exportedKeyBundle.key_tag || "sandra-key").toLowerCase()}.sdrkey`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1200);
  }

  async importExternalKeyFromText(): Promise<void> {
    if (!this.importKeyPayload.trim()) {
      this.showToast("Pega el JSON o hex de la llave externa", "warning");
      return;
    }
    this.externalKeysBusy = true;
    try {
      const rec = await invoke<any>("keys_external_import", {
        label: this.importKeyLabel.trim() || "",
        keyPayload: this.importKeyPayload.trim(),
      });
      this.importKeyLabel = "";
      this.importKeyPayload = "";
      await this.loadExternalKeys();
      this.showToast(`Llave "${rec.label}" (${rec.key_tag}) guardada en el banco`, "success");
    } catch (e) {
      this.showToast("Error importando llave: " + this.errMsg(e), "error");
    } finally {
      this.externalKeysBusy = false;
    }
  }

  async importExternalKeyFromFile(ev: Event): Promise<void> {
    const input = ev.target as HTMLInputElement;
    const file = input?.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      this.importKeyPayload = content;
      if (!this.importKeyLabel.trim()) {
        this.importKeyLabel = file.name.replace(/\.sdrkey(\.json)?$/i, "");
      }
      await this.importExternalKeyFromText();
    } catch (e) {
      this.showToast("No se pudo leer el archivo .sdrkey: " + this.errMsg(e), "error");
    } finally {
      input.value = "";
    }
  }

  async deleteExternalKey(id: number): Promise<void> {
    try {
      await invoke("keys_external_delete", { id });
      await this.loadExternalKeys();
      this.showToast("Llave externa eliminada", "info");
    } catch (e) {
      this.showToast("No se pudo eliminar: " + this.errMsg(e), "error");
    }
  }

  async testDecryptWithExternalKey(keyId?: number): Promise<void> {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        multiple: false,
        filters: [{ name: "Contenedor Sandra (.sdr)", extensions: ["sdr"] }],
      });
      const filePath = Array.isArray(selected) ? selected[0] : selected;
      if (!filePath || typeof filePath !== "string") return;

      const res = await invoke<any>("keys_external_test_decrypt", {
        path: filePath,
        keyId: keyId ?? null,
      });
      const pv = res.preview;
      this.externalTestResult = {
        matched_label: res.matched_label,
        matched_key_tag: res.matched_key_tag,
        filename: pv.filename,
      };
      this.showToast(
        `Descifrado exitoso con "${res.matched_label}" (${res.matched_key_tag})`,
        "success",
      );

      this.viewer = {
        show: true,
        loading: false,
        name: pv.name || pv.filename,
        filename: pv.filename,
        size_bytes: pv.size_bytes,
        kind: pv.kind,
        mime: pv.mime || "",
        text: pv.text || "",
        base64: pv.base64 || "",
        lines: pv.kind === "text" ? (pv.text || "").split(/\r?\n/) : [],
        truncated: false,
      };
      if (pv.kind === "pdf" || pv.kind === "image") {
        const mime = this.resolveMime(pv.mime || "", pv.filename, pv.kind);
        const blob = this.base64ToBlob(pv.base64 || "", mime);
        this.viewerBlobUrl = URL.createObjectURL(blob);
      }
    } catch (e) {
      this.showToast("Prueba de descifrado fallida: " + this.errMsg(e), "error");
    }
  }

  async initExplorer(): Promise<void> {
    if (!this.unlocked) return;
    try {
      this.explorerBookmarks =
        (await invoke<ExplorerBookmark[]>("keys_explorer_roots")) || [];
      const initial =
        this.explorerPath ||
        (this.explorerBookmarks.length > 0 ? this.explorerBookmarks[0].path : "");
      await this.scanExplorer(initial);
    } catch (e) {
      this.showToast("Error iniciando explorador: " + this.errMsg(e), "error");
    }
  }

  async scanExplorer(targetPath?: string): Promise<void> {
    if (!this.unlocked) return;
    this.explorerLoading = true;
    try {
      const rootToScan =
        targetPath !== undefined
          ? targetPath
          : this.explorerPathInput.trim() || this.explorerPath;

      const res = await invoke<ExplorerScanResponse>("keys_explorer_scan", {
        rootPath: rootToScan || null,
        pattern: this.explorerPattern.trim() || null,
        selectors: this.explorerSelectors.trim() || null,
        maxDepth: this.explorerRecursive ? 5 : 1,
        includeHidden: this.explorerIncludeHidden,
      });

      this.explorerPath = res.current_path;
      this.explorerPathInput = res.current_path;
      try {
        localStorage.setItem("sdc_keys_last_explorer_path", res.current_path);
      } catch {}
      this.explorerParentPath = res.parent_path;
      this.explorerEntries = res.entries || [];
    } catch (e) {
      this.showToast("No se pudo explorar la ruta: " + this.errMsg(e), "error");
    } finally {
      this.explorerLoading = false;
    }
  }

  navigateUpExplorer(): void {
    if (this.explorerParentPath) {
      void this.scanExplorer(this.explorerParentPath);
    }
  }

  async pickExplorerFolder(): Promise<void> {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        directory: true,
        multiple: false,
        title: "Seleccionar carpeta para el Explorador Protegido",
      });
      const folder = Array.isArray(selected) ? selected[0] : selected;
      if (folder) {
        await this.scanExplorer(String(folder));
      }
    } catch (e) {
      this.showToast("No se pudo seleccionar carpeta: " + this.errMsg(e), "error");
    }
  }

  applyQuickSelectorChip(chip: string): void {
    this.explorerQuickChip = chip;
    switch (chip) {
      case "pdf":
        this.explorerSelectors = "type:pdf";
        break;
      case "zip":
        this.explorerSelectors = "type:zip,sdr";
        break;
      case "image":
        this.explorerSelectors = "type:image";
        break;
      case "locked":
        this.explorerSelectors = "header:locked";
        break;
      case "stego":
        this.explorerSelectors = "sealed:true";
        break;
      default:
        this.explorerSelectors = "";
        break;
    }
    void this.scanExplorer();
  }

  clearExplorerFilters(): void {
    this.explorerPattern = "";
    this.explorerSelectors = "";
    this.explorerQuickChip = "all";
    this.explorerRecursive = false;
    void this.scanExplorer();
  }

  onExplorerItemActivate(item: ScannedExplorerEntry): void {
    if (item.is_dir) {
      void this.scanExplorer(item.path);
      return;
    }
    if (item.kind === "zip" || item.extension === "sdrpack") {
      void this.openArchiveInspector(item);
      return;
    }
    if (item.header_state === "EncryptedContainerSdr") {
      this.askUnprotectExplorerEntry(item);
      return;
    }
    void this.previewLocalExplorerFile(item.path);
  }

  private buildProgressChannel(defaultPhase: string): Channel<ExplorerProgressEvent> {
    const ch = new Channel<ExplorerProgressEvent>();
    this.explorerProgress = {
      active: true,
      phase: defaultPhase,
      percent: 2,
      currentItem: "",
    };
    ch.onmessage = (ev) => {
      this.explorerProgress = {
        active: true,
        phase: ev.phase || defaultPhase,
        percent: Math.max(0, Math.min(100, ev.percent || 0)),
        currentItem: ev.current_item || "",
      };
    };
    return ch;
  }

  // ---------- Diálogo interactivo Cifrar / Desencriptar ----------

  askProtectExplorerEntry(item: ScannedExplorerEntry): void {
    if (this.explorerBusy) return;
    const outExt = item.is_dir ? ".sdrpack" : ".sdr";
    this.cryptoPrompt = {
      show: true,
      kind: "encrypt-single",
      targetItem: item,
      targetLabel: item.name,
      outputHint: `${item.name}${outExt}`,
      customOutPath: "",
      keepOriginalOnEncrypt: true,
      deleteEncryptedOnDecrypt: true,
      saveToVaultFiles: false,
    };
  }

  async askProtectCurrentFolderAsPack(): Promise<void> {
    if (!this.explorerPath || this.explorerBusy) return;
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const baseName = this.basename(this.explorerPath) || "carpeta";
      const parentBase = this.explorerParentPath || this.explorerPath;
      const outPath = await save({
        defaultPath: `${parentBase}/${baseName}.sdrpack`,
        filters: [{ name: "Contenedor Sandra Pack", extensions: ["sdrpack"] }],
      });
      if (!outPath) return;

      this.cryptoPrompt = {
        show: true,
        kind: "encrypt-current-folder",
        targetItem: null,
        targetLabel: baseName,
        outputHint: this.basename(String(outPath)),
        customOutPath: String(outPath),
        keepOriginalOnEncrypt: true,
        deleteEncryptedOnDecrypt: true,
        saveToVaultFiles: false,
      };
    } catch (e) {
      this.showToast("No se pudo elegir destino: " + this.errMsg(e), "error");
    }
  }

  askBatchEncryptSdr(): void {
    if (!this.explorerPath || this.explorerBusy) return;
    this.cryptoPrompt = {
      show: true,
      kind: "encrypt-batch",
      targetItem: null,
      targetLabel: `Archivos filtrados en «${this.basename(this.explorerPath)}»`,
      outputHint: "*.sdr con firma única sdr_sig_",
      customOutPath: "",
      keepOriginalOnEncrypt: true,
      deleteEncryptedOnDecrypt: true,
      saveToVaultFiles: false,
    };
  }

  askUnprotectExplorerEntry(item: ScannedExplorerEntry): void {
    if (this.explorerBusy) return;
    const restoredHint = item.name.replace(/\.(sdrpack|sdr)$/i, "") || `${item.name}_restaurado`;
    this.cryptoPrompt = {
      show: true,
      kind: "decrypt-single",
      targetItem: item,
      targetLabel: item.name,
      outputHint: restoredHint,
      customOutPath: "",
      keepOriginalOnEncrypt: true,
      deleteEncryptedOnDecrypt: true,
      saveToVaultFiles: false,
    };
  }

  closeCryptoPrompt(): void {
    this.cryptoPrompt.show = false;
    this.cryptoPrompt.targetItem = null;
    this.cryptoPrompt.customOutPath = "";
  }

  async confirmCryptoPrompt(): Promise<void> {
    if (!this.cryptoPrompt.show || this.explorerBusy) return;
    const kind = this.cryptoPrompt.kind;
    const item = this.cryptoPrompt.targetItem;
    const customOut = this.cryptoPrompt.customOutPath.trim() || null;
    const wipeOriginalOnEncrypt = !this.cryptoPrompt.keepOriginalOnEncrypt;
    const wipeEncryptedOnDecrypt = this.cryptoPrompt.deleteEncryptedOnDecrypt;
    const saveToVaultFiles = this.cryptoPrompt.saveToVaultFiles;

    this.closeCryptoPrompt();

    if (kind === "encrypt-single" && item) {
      if (saveToVaultFiles && !item.is_dir) {
        try {
          const suggested =
            item.name.replace(/\.[^.]+$/, "") || item.name;
          await invoke("keys_save_file", {
            name: suggested,
            path: item.path,
            deleteOriginal: false,
          });
          await this.loadList();
        } catch (e) {
          this.showToast(
            "No se pudo guardar copia en Archivos: " + this.errMsg(e),
            "warning",
          );
        }
      }
      await this.protectExplorerEntry(item, wipeOriginalOnEncrypt);
    } else if (kind === "encrypt-current-folder" && customOut) {
      await this.executeProtectCurrentFolder(customOut, wipeOriginalOnEncrypt);
    } else if (kind === "encrypt-batch") {
      await this.executeBatchSdrProtection(wipeOriginalOnEncrypt);
    } else if (kind === "decrypt-single" && item) {
      await this.executeUnprotectContainer(item, wipeEncryptedOnDecrypt, customOut);
    }
  }

  async protectExplorerEntry(
    item: ScannedExplorerEntry,
    wipeOriginal: boolean = false,
  ): Promise<void> {
    if (this.explorerBusy) return;
    this.explorerBusy = true;
    const onProgress = this.buildProgressChannel(
      item.is_dir ? "Empaquetando carpeta (.sdrpack)" : "Cifrando en streaming (.sdr)",
    );
    try {
      const rep = await invoke<{
        output_path: string;
        signature: string;
        total_chunks: number;
      }>("keys_explorer_protect", {
        targetPath: item.path,
        outPath: null,
        compressZstd: true,
        wipeOriginal,
        note: null,
        onProgress,
      });
      this.showToast(
        wipeOriginal
          ? `Cifrado (${rep.signature.slice(0, 16)}…) y original eliminado`
          : `Cifrado (${rep.signature.slice(0, 16)}…) conservando el original`,
        "success",
      );
      await this.scanExplorer();
      await this.loadRecentEncryptedFiles();
    } catch (e) {
      this.showToast("Error al proteger: " + this.errMsg(e), "error");
    } finally {
      this.explorerBusy = false;
      this.explorerProgress.active = false;
    }
  }

  private async executeProtectCurrentFolder(
    outPath: string,
    wipeOriginal: boolean,
  ): Promise<void> {
    if (!this.explorerPath || this.explorerBusy) return;
    const srcFolder = this.explorerPath;
    const fallbackParent = this.explorerParentPath;
    this.explorerBusy = true;
    const onProgress = this.buildProgressChannel("Cifrando carpeta completa");
    try {
      const rep = await invoke<{ output_path: string; signature: string }>(
        "keys_explorer_protect",
        {
          targetPath: srcFolder,
          outPath,
          compressZstd: true,
          wipeOriginal,
          note: "Respaldo de carpeta completa",
          onProgress,
        },
      );
      this.showToast(
        wipeOriginal
          ? `Carpeta cifrada y carpeta original eliminada`
          : `Carpeta cifrada (${rep.signature.slice(0, 16)}…) conservando original`,
        "success",
      );
      if (wipeOriginal && fallbackParent) {
        await this.scanExplorer(fallbackParent);
      } else {
        await this.scanExplorer();
      }
      await this.loadRecentEncryptedFiles();
    } catch (e) {
      this.showToast("Error empaquetando carpeta: " + this.errMsg(e), "error");
    } finally {
      this.explorerBusy = false;
      this.explorerProgress.active = false;
    }
  }

  private async executeBatchSdrProtection(wipeOriginal: boolean): Promise<void> {
    if (!this.explorerPath || this.explorerBusy) return;
    this.explorerBusy = true;
    const onProgress = this.buildProgressChannel("Cifrando lote (.sdr)");
    try {
      const sum = await invoke<{
        succeeded: number;
        failed: number;
      }>("keys_explorer_batch_protect", {
        rootPath: this.explorerPath,
        pattern: this.explorerPattern.trim() || null,
        selectors: this.explorerSelectors.trim() || null,
        mode: "sdr",
        wipeOriginal,
        onProgress,
      });
      this.showToast(
        `Lote completado: ${sum.succeeded} cifrados (${
          wipeOriginal ? "originales eliminados" : "originales conservados"
        })`,
        sum.failed > 0 ? "warning" : "success",
      );
      await this.scanExplorer();
      await this.loadRecentEncryptedFiles();
    } catch (e) {
      this.showToast("Error en lote: " + this.errMsg(e), "error");
    } finally {
      this.explorerBusy = false;
      this.explorerProgress.active = false;
    }
  }

  async runBatchExplorerProtection(mode: "sdr" | "headers"): Promise<void> {
    if (!this.explorerPath || this.explorerBusy) return;
    if (mode === "sdr") {
      this.askBatchEncryptSdr();
      return;
    }
    this.askConfirm(
      "Bloqueo masivo de cabeceras",
      `Se bloquearán las cabeceras mágicas (HeaderGuard %SDRLCK1) de los archivos filtrados en «${this.basename(
        this.explorerPath,
      )}». ¿Continuar?`,
      async () => {
        this.explorerBusy = true;
        const onProgress = this.buildProgressChannel("Bloqueando cabeceras");
        try {
          const sum = await invoke<{
            succeeded: number;
            failed: number;
          }>("keys_explorer_batch_protect", {
            rootPath: this.explorerPath,
            pattern: this.explorerPattern.trim() || null,
            selectors: this.explorerSelectors.trim() || null,
            mode: "headers",
            wipeOriginal: false,
            onProgress,
          });
          this.showToast(
            `Cabeceras protegidas: ${sum.succeeded} archivos`,
            sum.failed > 0 ? "warning" : "success",
          );
          await this.scanExplorer();
        } catch (e) {
          this.showToast("Error en lote: " + this.errMsg(e), "error");
        } finally {
          this.explorerBusy = false;
          this.explorerProgress.active = false;
        }
      },
      "Bloquear cabeceras",
    );
  }

  async verifyContainerOnly(item: ScannedExplorerEntry): Promise<void> {
    if (this.explorerBusy) return;
    this.explorerBusy = true;
    const onProgress = this.buildProgressChannel("Verificando firma sdr_sig_");
    try {
      const res = await invoke<{
        verified: boolean;
        signature: string;
      }>("keys_explorer_unprotect", {
        targetPath: item.path,
        outPath: null,
        verifyOnly: true,
        wipeEncrypted: false,
        onProgress,
      });
      this.showToast(`Firma única auténtica: ${res.signature}`, "success");
    } catch (e) {
      this.showToast("Verificación falló: " + this.errMsg(e), "error");
    } finally {
      this.explorerBusy = false;
      this.explorerProgress.active = false;
    }
  }

  private async executeUnprotectContainer(
    item: ScannedExplorerEntry,
    wipeEncrypted: boolean,
    customOutPath: string | null = null,
  ): Promise<void> {
    if (this.explorerBusy) return;
    this.explorerBusy = true;
    const onProgress = this.buildProgressChannel("Desencriptando y restaurando");
    try {
      const res = await invoke<{
        verified: boolean;
        signature: string;
        restored_path: string | null;
        unpacked_files: number;
        deleted_encrypted: boolean;
      }>("keys_explorer_unprotect", {
        targetPath: item.path,
        outPath: customOutPath,
        verifyOnly: false,
        wipeEncrypted,
        onProgress,
      });
      const targetName = this.basename(res.restored_path || item.name);
      this.showToast(
        res.deleted_encrypted
          ? `Restaurado «${targetName}» y eliminado contenedor cifrado`
          : `Restaurado «${targetName}» conservando contenedor cifrado`,
        "success",
      );
      await this.scanExplorer();
    } catch (e) {
      this.showToast("No se pudo desencriptar: " + this.errMsg(e), "error");
    } finally {
      this.explorerBusy = false;
      this.explorerProgress.active = false;
    }
  }

  async toggleHeaderGuard(item: ScannedExplorerEntry): Promise<void> {
    if (this.explorerBusy) return;
    const isLocked =
      item.header_state === "LockedSdr" || item.header_state === "LockedSsePdf";
    const action = isLocked ? "unlock" : "lock";
    this.explorerBusy = true;
    try {
      const ins = await invoke<{
        state: HeaderProtectionState;
        signature: string | null;
      }>("keys_explorer_header", {
        targetPath: item.path,
        action,
      });
      this.showToast(
        action === "lock"
          ? `Cabecera protegida (${(ins.signature || "").slice(0, 16)}…)`
          : "Cabecera original restaurada",
        "success",
      );
      await this.scanExplorer();
    } catch (e) {
      this.showToast("Error en cabecera: " + this.errMsg(e), "error");
    } finally {
      this.explorerBusy = false;
    }
  }

  async importExplorerFileToVault(item: ScannedExplorerEntry): Promise<void> {
    const suggested = item.name.replace(/\.[^.]+$/, "") || item.name;
    this.fileForm = {
      name: suggested,
      path: item.path,
      originalFilename: item.name,
      deleteOriginal: false,
    };
    this.fileFormError = "";
    this.showFileForm = true;
  }

  async previewLocalExplorerFile(
    path: string,
    archiveEntry: string | null = null,
  ): Promise<void> {
    this.closeViewer();
    const requestId = ++this.viewerRequestId;
    const label = archiveEntry ? this.basename(archiveEntry) : this.basename(path);

    this.viewer = {
      ...this.emptyViewer(),
      show: true,
      loading: true,
      name: label,
      filename: label,
    };

    try {
      const res = await invoke<FileView>("keys_explorer_preview_local", {
        path,
        archiveEntry,
        ssePin: null,
      });
      if (requestId !== this.viewerRequestId) return;

      this.viewer = {
        show: true,
        loading: false,
        name: res.name || label,
        filename: res.filename || label,
        size_bytes: res.size_bytes,
        kind: res.kind,
        mime: res.mime || "",
        text: res.text || "",
        base64: res.base64 || "",
        lines: [],
        truncated: false,
      };

      if (this.viewer.kind === "text") {
        const allLines = (this.viewer.text || "").split(/\r?\n/);
        if (allLines.length > 5000) {
          this.viewer.lines = allLines.slice(0, 5000);
          this.viewer.truncated = true;
        } else {
          this.viewer.lines = allLines;
        }
      } else if (this.viewer.kind === "pdf" || this.viewer.kind === "image") {
        const mime = this.resolveMime(
          this.viewer.mime,
          this.viewer.filename,
          this.viewer.kind,
        );
        const blob = this.base64ToBlob(this.viewer.base64, mime);
        this.viewerBlobUrl = URL.createObjectURL(blob);
        if (this.viewer.kind === "pdf") {
          this.viewerSafeUrl = this.sanitizer.bypassSecurityTrustResourceUrl(
            this.viewerBlobUrl,
          );
        }
      }
    } catch (e) {
      if (requestId !== this.viewerRequestId) return;
      this.closeViewer();
      this.showToast("Vista previa no disponible: " + this.errMsg(e), "error");
    }
  }

  // ---------- Inspector de ZIP y .sdrpack ----------

  async openArchiveInspector(item: ScannedExplorerEntry): Promise<void> {
    this.archiveModal = {
      show: true,
      loading: true,
      filter: "",
      listing: null,
    };
    try {
      const listing = await invoke<ArchiveListing>("keys_explorer_archive_list", {
        path: item.path,
      });
      this.archiveModal.listing = listing;
    } catch (e) {
      this.archiveModal.show = false;
      this.showToast("No se pudo listar el contenedor: " + this.errMsg(e), "error");
    } finally {
      this.archiveModal.loading = false;
    }
  }

  closeArchiveModal(): void {
    this.archiveModal = {
      show: false,
      loading: false,
      filter: "",
      listing: null,
    };
  }

  get filteredArchiveEntries(): ArchiveEntryInfo[] {
    const entries = this.archiveModal.listing?.entries || [];
    const f = this.archiveModal.filter.trim().toLowerCase();
    if (!f) return entries;
    return entries.filter((e) => e.path.toLowerCase().includes(f));
  }

  previewArchiveEntry(entry: ArchiveEntryInfo): void {
    if (entry.is_dir || !this.archiveModal.listing) return;
    void this.previewLocalExplorerFile(
      this.archiveModal.listing.archive_path,
      entry.path,
    );
  }

  // ---------- Editor y Gobernanza PDF ----------

  async openPdfEditor(item: ScannedExplorerEntry): Promise<void> {
    const outSuggested = item.path.replace(/(\.pdf)?$/i, "_certificado.pdf");
    this.pdfModal = {
      show: true,
      loading: true,
      saving: false,
      error: "",
      srcPath: item.path,
      outPath: outSuggested,
      info: null,
      form: {
        title: "",
        author: "",
        subject: "",
        keywords: "",
        watermarkText: "",
        deletePagesRaw: "",
        rotateDegrees: 0,
        applyNoPrint: true,
        signerIdentity: "Sandra Vault Operator",
        saveAsSse: false,
        lockHeaderSdr: false,
      },
    };

    try {
      const info = await invoke<PdfInspection>("keys_explorer_pdf_inspect", {
        path: item.path,
      });
      this.pdfModal.info = info;
      this.pdfModal.form.title = info.title || "";
      this.pdfModal.form.author = info.author || "";
      this.pdfModal.form.subject = info.subject || "";
      this.pdfModal.form.keywords = info.keywords || "";
      this.pdfModal.form.applyNoPrint = true;
    } catch (e) {
      this.pdfModal.error = "No se pudo inspeccionar el PDF: " + this.errMsg(e);
    } finally {
      this.pdfModal.loading = false;
    }
  }

  closePdfModal(): void {
    this.pdfModal.show = false;
    this.pdfModal.info = null;
    this.pdfModal.error = "";
  }

  async submitPdfEdit(): Promise<void> {
    if (this.pdfModal.saving || !this.pdfModal.srcPath) return;
    this.pdfModal.error = "";
    const outPath = this.pdfModal.outPath.trim() || this.pdfModal.srcPath;

    const deletePages = this.pdfModal.form.deletePagesRaw
      .split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => !isNaN(n) && n >= 1);

    this.pdfModal.saving = true;
    try {
      const res = await invoke<PdfInspection>("keys_explorer_pdf_edit", {
        srcPath: this.pdfModal.srcPath,
        outPath,
        options: {
          title: this.pdfModal.form.title,
          author: this.pdfModal.form.author,
          subject: this.pdfModal.form.subject,
          keywords: this.pdfModal.form.keywords,
          delete_pages: deletePages,
          rotate_degrees:
            Number(this.pdfModal.form.rotateDegrees) !== 0
              ? Number(this.pdfModal.form.rotateDegrees)
              : null,
          rotate_pages: [],
          watermark_text: this.pdfModal.form.watermarkText,
          apply_no_print_governance: this.pdfModal.form.applyNoPrint,
          signer_identity: this.pdfModal.form.signerIdentity,
          save_as_sse_header: this.pdfModal.form.saveAsSse,
          lock_header_sdr: this.pdfModal.form.lockHeaderSdr,
        },
      });
      this.pdfModal.info = res;
      this.showToast(
        `PDF editado y certificado (${res.page_count} págs)`,
        "success",
      );
      this.closePdfModal();
      await this.scanExplorer();
    } catch (e) {
      this.pdfModal.error = "Error editando PDF: " + this.errMsg(e);
    } finally {
      this.pdfModal.saving = false;
    }
  }

  // ---------- Estudio Esteganográfico (Imágenes y PDF) ----------

  async openStegoStudio(item: ScannedExplorerEntry): Promise<void> {
    const isPdf = item.kind === "pdf";
    const baseWithoutExt = item.path.replace(/\.[^.\\/]+$/, "");
    const outSuggested = isPdf
      ? `${baseWithoutExt}_stego.pdf`
      : `${baseWithoutExt}_stego.png`;

    this.stegoModal = {
      show: true,
      loading: true,
      embedding: false,
      extracting: false,
      error: "",
      carrierPath: item.path,
      outPath: outSuggested,
      author: "sandra_vault",
      secretMessage: "",
      capacity: null,
      extracted: null,
      lastEmbedResult: null,
    };

    try {
      const [cap, ext] = await Promise.all([
        invoke<StegoCapacity>("keys_explorer_stego_capacity", {
          path: item.path,
        }),
        invoke<StegoExtractReport>("keys_explorer_stego_extract", {
          path: item.path,
        }),
      ]);
      this.stegoModal.capacity = cap;
      this.stegoModal.extracted = ext;
    } catch (e) {
      this.stegoModal.error =
        "Error analizando portador esteganográfico: " + this.errMsg(e);
    } finally {
      this.stegoModal.loading = false;
    }
  }

  closeStegoModal(): void {
    this.stegoModal.show = false;
    this.stegoModal.capacity = null;
    this.stegoModal.extracted = null;
    this.stegoModal.lastEmbedResult = null;
    this.stegoModal.secretMessage = "";
    this.stegoModal.error = "";
  }

  async runStegoEmbed(): Promise<void> {
    if (this.stegoModal.embedding) return;
    this.stegoModal.error = "";
    if (!this.stegoModal.secretMessage.trim()) {
      this.stegoModal.error = "Ingrese el mensaje o sello secreto a ocultar.";
      return;
    }
    if (!this.stegoModal.outPath.trim()) {
      this.stegoModal.error = "Defina la ruta del archivo de salida.";
      return;
    }

    this.stegoModal.embedding = true;
    try {
      const rep = await invoke<{
        output_path: string;
        signature: string;
        psnr_db: number | null;
        embedded_bytes: number;
      }>("keys_explorer_stego_embed", {
        carrierPath: this.stegoModal.carrierPath,
        outPath: this.stegoModal.outPath.trim(),
        author: this.stegoModal.author.trim() || "sandra_vault",
        secretMessage: this.stegoModal.secretMessage.trim(),
      });
      this.stegoModal.lastEmbedResult = rep;
      this.showToast(
        `Esteganografía certificada (${rep.signature.slice(0, 18)}…)`,
        "success",
      );
      await this.scanExplorer();
    } catch (e) {
      this.stegoModal.error = "Fallo al incrustar: " + this.errMsg(e);
    } finally {
      this.stegoModal.embedding = false;
    }
  }

  async verifyStegoNow(): Promise<void> {
    if (this.stegoModal.extracting || !this.stegoModal.carrierPath) return;
    this.stegoModal.extracting = true;
    this.stegoModal.error = "";
    try {
      this.stegoModal.extracted = await invoke<StegoExtractReport>(
        "keys_explorer_stego_extract",
        { path: this.stegoModal.carrierPath },
      );
    } catch (e) {
      this.stegoModal.error = "Fallo verificando sello: " + this.errMsg(e);
    } finally {
      this.stegoModal.extracting = false;
    }
  }

  // ---------- Auditoría ----------

  async loadAuditLogs(): Promise<void> {
    if (!this.unlocked) return;
    this.auditLoading = true;
    try {
      this.auditLogs =
        (await invoke<AuditRecord[]>("keys_explorer_audit_list", {
          limit: 120,
        })) || [];
    } catch (e) {
      this.showToast("Error cargando bitácora: " + this.errMsg(e), "error");
    } finally {
      this.auditLoading = false;
    }
  }

  // ---------- Helpers visuales del Explorador ----------

  explorerKindIcon(item: ScannedExplorerEntry): string {
    if (item.is_dir) return "fas fa-folder";
    switch (item.kind) {
      case "pdf":
        return "fas fa-file-pdf";
      case "zip":
        return "fas fa-file-zipper";
      case "image":
        return "fas fa-file-image";
      case "sdr":
        return item.extension === "sdrpack"
          ? "fas fa-box-archive"
          : "fas fa-file-shield";
      case "text":
        return "fas fa-file-lines";
      default:
        return "fas fa-file";
    }
  }

  headerStateLabel(state: HeaderProtectionState): string {
    switch (state) {
      case "LockedSdr":
        return "Cabecera %SDRLCK1";
      case "LockedSsePdf":
        return "Cabecera %SSE";
      case "EncryptedContainerSdr":
        return "Cifrado %SDR v2";
      default:
        return "Estándar";
    }
  }

  headerStateClass(state: HeaderProtectionState): string {
    switch (state) {
      case "LockedSdr":
        return "hdr-locked";
      case "LockedSsePdf":
        return "hdr-sse";
      case "EncryptedContainerSdr":
        return "hdr-sdr";
      default:
        return "hdr-plain";
    }
  }

  trackByExplorerPath(_idx: number, item: ScannedExplorerEntry): string {
    return item.path;
  }

  /** Determina si un elemento del explorador está cifrado y habilitado para despacho por correo a Seguridad */
  isExplorerItemEncrypted(item: ScannedExplorerEntry): boolean {
    if (item.is_dir) return false;
    return (
      item.header_state === "EncryptedContainerSdr" ||
      item.header_state === "LockedSdr" ||
      item.header_state === "LockedSsePdf"
    );
  }

  private escapeHtml(raw: string | null | undefined): string {
    const str = String(raw ?? "");
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /**
   * Genera el manifiesto forense certificado en Rust, adjunta el contenedor cifrado
   * y redacta el cuerpo de auditoría + advertencia militar en el Buzón del Área de Seguridad.
   */
  async sendEncryptedToSecurityMail(
    target: string,
    fromVaultDb: boolean = false,
  ): Promise<void> {
    if (this.dispatchingMail || this.explorerBusy) return;
    this.dispatchingMail = true;

    try {
      const mf = await invoke<ForensicDispatchManifest>(
        "keys_explorer_forensic_manifest",
        {
          target,
          fromVaultDb,
        },
      );

      const extUpper =
        (mf.attachment_name.split(".").pop() || "SDR").toUpperCase();
      const formattedEncSize = this.formatSize(mf.encrypted_bytes);
      const formattedOrigSize = this.formatSize(mf.original_bytes);
      const formattedDate = this.formatDate(mf.generated_at_utc);

      const bodyMarkdown = [
        `### Despacho Auditado · ${mf.audit_id}`,
        `**Emisión:** ${formattedDate} (${mf.generated_at_utc})`,
        ``,
        `Se adjunta el contenedor cifrado **\`${mf.attachment_name}\`** (${formattedEncSize}) generado desde la Bóveda de Claves Sandra (*${mf.original_name}*, ${formattedOrigSize}).`,
        ``,
        `- **Firma:** \`${mf.signature}\` (HMAC verificada)`,
        `- **Suite:** \`${mf.cipher_suite}\` · ${mf.protection_scheme}`,
        `- **SHA-256:** \`${mf.sha256_ciphertext}\``,
        `- **Merkle:** \`${mf.merkle_root}\` (${mf.total_chunks} bloque/s)`,
        `- **Nodo:** ${mf.node_os} · MAC ${mf.node_mac}`,
        ``,
        `> **Aviso de Seguridad:** No incluyas la clave maestra ni la llave de firma en este correo. Cualquier alteración del contenedor invalidará su firma y quedará registrada en bitácora.`,
      ].join("\n");

      const draftPayload = {
        newMessage: {
          selectedRecipients: [],
          recipientInput: "",
          sid: `[AUDITORÍA ${mf.audit_id}] Custodia Cifrada · ${mf.attachment_name}`,
          content: "",
          attachments: [
            {
              id: "att-" + mf.audit_id.toLowerCase(),
              name: mf.attachment_name,
              path: mf.attachment_path,
              status: "PENDING",
              progress: 0,
              remoteCode: null,
              source: "VAULT",
              type: extUpper,
              extension: extUpper,
              size: formattedEncSize,
            },
          ],
        },
        editorMode: "md",
        formatSource: bodyMarkdown,
        editorContent: "",
      };

      localStorage.setItem(
        "sandra_security_draft",
        JSON.stringify(draftPayload),
      );
      this.securityService.notifyIncomingVaultDraft();
      this.showToast(
        "Adjunto cifrado y reporte forense cargados en Área de Seguridad",
        "success",
      );
      this.appState.requestNavigation("security");
    } catch (e) {
      this.showToast(
        "No se pudo preparar el despacho a Seguridad: " + this.errMsg(e),
        "error",
      );
    } finally {
      this.dispatchingMail = false;
    }
  }

  private basename(path: string): string {
    const parts = path.split(/[\\/]/);
    return parts[parts.length - 1] || path;
  }

  private resolveMime(
    mime: string | null | undefined,
    filename: string,
    kind: string,
  ): string {
    if (mime) return mime;
    const ext = (filename.split(".").pop() || "").toLowerCase();
    const map: Record<string, string> = {
      pdf: "application/pdf",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      webp: "image/webp",
      gif: "image/gif",
      txt: "text/plain",
      md: "text/markdown",
      json: "application/json",
      pem: "application/x-pem-file",
    };
    if (map[ext]) return map[ext];
    if (kind === "pdf") return "application/pdf";
    if (kind === "image") return "image/png";
    return "application/octet-stream";
  }

  private base64ToBlob(base64: string, mime: string): Blob {
    const raw = base64 || "";
    const withoutPrefix = raw.includes(",")
      ? raw.slice(raw.indexOf(",") + 1)
      : raw;
    const clean = withoutPrefix.replace(/\s/g, "");
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }

  private errMsg(e: unknown): string {
    if (typeof e === "string") return e;
    if (e && typeof e === "object" && "message" in e) {
      return String((e as { message: unknown }).message);
    }
    return "Error desconocido";
  }

  private showToast(
    message: string,
    type: "success" | "info" | "error" | "warning" = "info",
  ): void {
    this.toast = { show: true, message, type };
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast.show = false;
    }, 3600);
  }
}
