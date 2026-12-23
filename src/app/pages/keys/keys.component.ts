import {
  Component,
  OnDestroy,
  OnInit,
} from "@angular/core";
import { CommonModule } from "@angular/common";
import { FormsModule } from "@angular/forms";
import { DomSanitizer, SafeResourceUrl } from "@angular/platform-browser";
import { invoke } from "@tauri-apps/api/core";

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

const INACTIVITY_LIMIT_MS = 5 * 60 * 1000;

@Component({
  selector: "app-keys",
  standalone: true,
  imports: [CommonModule, FormsModule],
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
  activeTab: "keys" | "files" = "keys";
  keys: KeyEntry[] = [];
  files: FileEntry[] = [];
  listLoading = false;
  keySearch = "";
  fileSearch = "";
  categoryFilter = "all";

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

  // --- Toast local ---
  toast: ToastState = { show: false, message: "", type: "info" };
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private sanitizer: DomSanitizer) {}

  ngOnInit(): void {
    this.startInactivityWatch();
    void this.refreshStatus();
  }

  ngOnDestroy(): void {
    // Al destruir (cambio de pestaña) se bloquea la bóveda y se limpia todo.
    this.stopInactivityWatch();
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.closeViewer();
    this.clearSensitiveState();
    // El comando es idempotente: si no había sesión, simplemente no hace nada.
    invoke("keys_vault_lock").catch(() => {
      /* Bloqueo best-effort: el backend cerrará la sesión igualmente */
    });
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
