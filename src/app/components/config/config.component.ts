import { Component, EventEmitter, Input, Output, ChangeDetectionStrategy, ChangeDetectorRef, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule, ReactiveFormsModule, FormBuilder, FormGroup, Validators, AbstractControl } from '@angular/forms';
import { POLICIES_HTML } from '../../constants/policies';
import { PerformanceService, PerformanceProfile } from '../../core/services/performance.service';
import { UpdateService } from '../../core/services/update.service';
import { ModalService } from '../../core/services/modal.service';
import { UtilsService } from '../../core/services/utils.service';
import { SecurityService, SecurityConfig, TlsChannelAssessment, SandboxAuditEntry } from '../../core/services/security.service';
import { invoke } from '@tauri-apps/api/core';
import { ISandraJwtPayload } from '../../core/models/security.model';
import { SnapService } from '../../core/services/snap.service';
import { CaucionService } from '../../core/services/caucion.service';
import { BiometricsService, BiometricProfile } from '../../core/services/biometrics.service';
import { FaceEnrollModalComponent } from '../face-enroll-modal/face-enroll-modal.component';
import {
  AudioService,
  AudioSettings,
  SoundEventType,
  SoundPresetId,
  VoiceTonePreset,
  VOICE_TONE_PRESETS,
  SOUND_EVENT_METAS,
  SOUND_PRESET_OPTIONS
} from '../../core/services/audio.service';
import {
  ProjectProfileService,
  ProjectProfileConfig,
  ProjectEnvType,
  ProjectAccessEvaluation
} from '../../core/services/project-profile.service';

@Component({
  selector: 'app-config',
  standalone: true,
  imports: [CommonModule, FormsModule, ReactiveFormsModule, FaceEnrollModalComponent],
  templateUrl: './config.component.html',
  styleUrls: ['./config.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class ConfigComponent implements OnInit {
  @Input() config: any;
  @Input() networkInfo: string[] = [];
  @Input() availableConnections: any[] = [];
  @Input() activeConnection: any;
  @Input() wsStatus: string = 'Desconectado';
  @Input() isLoggedIn: boolean = false;

  @Output() close = new EventEmitter<void>();
  @Output() onSave = new EventEmitter<void>();
  @Output() onActivateConnection = new EventEmitter<any>();
  @Output() onDisconnect = new EventEmitter<any>();
  @Output() onLoginRequest = new EventEmitter<void>();

  activeConfigTab: string = 'info';
  viewingPolicies: boolean = false;
  policiesHtml = POLICIES_HTML;
  version: string = '1.0.0 Alpha';
  buildDateStr: string = '';
  buildInfo: any = null;

  // --- Sandbox, TLS & Auditoría Saneada ---
  tlsChannels: TlsChannelAssessment[] = [];
  tlsProbeUrl: string = 'https://code-epic.com/consola/';
  tlsProbeResult: TlsChannelAssessment | null = null;
  securityPolicy: SecurityConfig | null = null;
  customCaPemDraft: string = '';
  allowLanSelfSignedDraft: boolean = true;
  sandboxAuditEvents: SandboxAuditEntry[] = [];
  isSandboxLoading: boolean = false;
  isExportingAudit: boolean = false;

  perfOptions = [
    { label: 'Automático (Recomendado)', value: 'auto' },
    { label: 'Ecosistema (Gráficos Full)', value: PerformanceProfile.HIGH },
    { label: 'Fluidez (Modo Legado)', value: PerformanceProfile.LOW }
  ];

  selectedPerfMode: string = 'auto';

  mailGuard = { headerValidation: true, threatScan: true };

  loadMailGuardConfig() {
    try {
      const raw = localStorage.getItem('sdc_ui_config');
      const cfg = raw ? JSON.parse(raw) : {};
      const mg = cfg?.mailGuard || {};
      this.mailGuard.headerValidation = mg.headerValidation !== false;
      this.mailGuard.threatScan = mg.threatScan !== false;
    } catch { this.mailGuard = { headerValidation: true, threatScan: true }; }
  }

  saveMailGuardConfig() {
    try {
      const raw = localStorage.getItem('sdc_ui_config');
      const cfg = raw ? JSON.parse(raw) : {};
      cfg.mailGuard = { ...this.mailGuard };
      localStorage.setItem('sdc_ui_config', JSON.stringify(cfg));
    } catch {}
  }

  // --- Seguridad y Cambio de Clave ---
  changePasswordForm!: FormGroup;
  showClave = false;
  showNueva = false;
  showRepite = false;
  passwordStrengthLabel: string = 'Sin seguridad';
  passwordStrengthColor: string = '';
  passwordStrengthWidth: number = 0;

  // --- TOTP / QR ---
  showTotpSection: boolean = false;
  totpQrCodeUrl: string = '';
  totpSecret: string = '';
  isTotpSecretCopied: boolean = false;
  isTotpActive: boolean = false;

  // --- Biometría Facial & Búnker Local ---
  showFaceEnrollModal: boolean = false;
  biometricProfile: BiometricProfile | null = null;
  isBiometricLoading: boolean = false;
  showCleanPhotoPreviewModal: boolean = false;

  // --- Diagnóstico de Red ---
  diagnosticsTargetUrl: string = 'http://pace.ipsfa.gob.ve:8080/pace/';
  diagnosing: boolean = false;
  diagnosticsReport: any = null;
  showFullDiagnostics: boolean = false;

  // --- Voz y Sonidos ---
  voiceTonePresets = VOICE_TONE_PRESETS;
  soundEventMetas = SOUND_EVENT_METAS;
  soundPresetOptions = SOUND_PRESET_OPTIONS;
  availableSpanishVoices: SpeechSynthesisVoice[] = [];
  voiceSampleText: string = 'Bienvenidos a Sandra Desktop, tu espacio seguro está listo para trabajar.';
  isDownloadingPack: boolean = false;

  // --- Perfil y Patrones de Proyectos ---
  newRuleSistema: string = '*';
  newRuleAppIds: string = '';
  newRuleEnvs: Record<ProjectEnvType, boolean> = { dev: true, qa: true, pro: false };

  constructor(
    public performance: PerformanceService,
    public updateService: UpdateService,
    private modalService: ModalService,
    private fb: FormBuilder,
    private cdr: ChangeDetectorRef,
    private utils: UtilsService,
    private securityService: SecurityService,
    private snapService: SnapService,
    private caucionService: CaucionService,
    public biometricsService: BiometricsService,
    public audioService: AudioService,
    public projectProfileService: ProjectProfileService
  ) {
    const saved = localStorage.getItem('sandra_perf_mode') || 'auto';
    this.selectedPerfMode = saved;
  }

  async ngOnInit() {
    this.loadMailGuardConfig();
    this.initForm();
    this.checkInitialTotpStatus();
    await this.loadBuildInfo();
    await this.loadBiometricStatus();
    this.loadAvailableVoices();
  }

  async loadBuildInfo() {
    try {
      const info: any = await invoke('get_build_info');
      this.buildInfo = info;
      this.version = info.version;
      if (info.build_timestamp) {
        const date = new Date(info.build_timestamp * 1000);
        const options: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'long', day: 'numeric' };
        this.buildDateStr = date.toLocaleDateString('es-ES', options);
      }
      this.cdr.detectChanges();
    } catch (e) {
      console.error("Error al cargar build info:", e);
    }
  }

  private checkInitialTotpStatus() {
    const token = this.getJwtToken();
    if (token) {
      try {
        const payload: ISandraJwtPayload = this.utils.decodeJwt(token);
        // Si el usuario ya tiene un token TOTP vinculado
        console.log(payload);
        if (payload?.Usuario?.token && payload.Usuario.token !== '') {
          this.totpSecret = payload.Usuario.token;
          this.showTotpSection = true;
          this.activarSinEvento(false); // No cerrar automáticamente al iniciar
        }
      } catch (e) {
        console.error("Error evaluando estado inicial de TOTP:", e);
      }
    }
  }

  initForm() {
    this.changePasswordForm = this.fb.group({
      clave: ['', Validators.required],
      nueva: ['', [
        Validators.required,
        Validators.minLength(8),
        Validators.maxLength(16),
        Validators.pattern(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,16}$/)
      ]],
      repite: ['', Validators.required]
    }, {
      validators: this.checkPasswords
    });

    this.changePasswordForm.get('nueva')?.valueChanges.subscribe((val) => {
      this.checkPasswordStrength(val);
      this.changePasswordForm.get('repite')?.updateValueAndValidity();
    });
  }

  checkPasswords(group: AbstractControl) {
    const nueva = group.get('nueva')?.value;
    const repite = group.get('repite')?.value;
    return nueva === repite ? null : { notSame: true };
  }

  checkPasswordStrength(password: string): void {
    if (!password) {
      this.passwordStrengthWidth = 0;
      this.passwordStrengthLabel = 'Sin seguridad';
      this.passwordStrengthColor = '';
      return;
    }
    const checks = [
      /.{8,}/,       // Mínimo 8 caracteres
      /[A-Z]/,       // Al menos una mayúscula
      /[a-z]/,       // Al menos una minúscula
      /[0-9]/,       // Al menos un número
      /[@$!%*?&]/    // Al menos un símbolo
    ];

    const result = checks.reduce((score, regex) => {
      return score + (regex.test(password) ? 20 : 0);
    }, 0);

    this.passwordStrengthWidth = result;

    if (result < 40) {
      this.passwordStrengthLabel = 'Débil';
      this.passwordStrengthColor = 'bg-danger';
    } else if (result < 80) {
      this.passwordStrengthLabel = 'Media';
      this.passwordStrengthColor = 'bg-warning';
    } else if (result < 100) {
      this.passwordStrengthLabel = 'Buena';
      this.passwordStrengthColor = 'bg-info';
    } else {
      this.passwordStrengthLabel = 'Fuerte';
      this.passwordStrengthColor = 'bg-success';
    }
  }

  toggleTotp(active: boolean) {
    this.isTotpActive = active;
    if (active) {
      this.generateTotp();
    } else {
      this.limpiarTotp();
    }
    this.cdr.detectChanges();
  }
  async generateTotp() {
    if (!this.activeConnection) return;
    this.showTotpSection = true;
    this.totpQrCodeUrl = '';
    this.totpSecret = '';
    this.cdr.detectChanges();

    try {
      // 1. Obtener Secreto
      const gtotpEndpoint = "v1/api/wusuario/gtotp/base64";
      const hash = this.getConnectionHash();
      const token = this.getJwtToken();

      const response: any = await invoke("api_post_request", {
        ip: this.activeConnection.ip_address,
        port: Number(this.activeConnection.port),
        endpoint: gtotpEndpoint,
        payload: {},
        hash,
        tempAuthToken: token,
      });

      if (response && response.contenido) {
        // La URL para el QR puede venir en .URL o .msj
        const totpUrl = response.msj;
        this.totpSecret = response.SecretCode || response.msj || '';

        this.totpQrCodeUrl = response.contenido.startsWith('data:image')
          ? response.contenido
          : `data:image/png;base64,${response.contenido}`;

        if (!totpUrl) {
          console.error("No se recibió URL para generar QR:", response);
        }
      }
    } catch (error) {
      console.error('Error al generar TOTP:', error);
    } finally {
      this.cdr.detectChanges();
    }
  }

  async limpiarTotp() {
    // Optimistic UI Update: Ocultar y limpiar inmediatamente para feedback instantáneo
    this.showTotpSection = false;
    this.totpQrCodeUrl = '';
    this.totpSecret = '';
    this.cdr.detectChanges();

    try {
      const hash = this.getConnectionHash();
      const token = this.getJwtToken();

      const endpoint = `v1/api/crud:${hash}`;
      const payload = {
        funcion: "_SYS_UUserTOTP",
        parametros: `,` // Enviamos vacío para limpiar
      };

      await invoke("api_post_request", {
        ip: this.activeConnection.ip_address,
        port: Number(this.activeConnection.port),
        endpoint,
        payload,
        hash,
        tempAuthToken: token,
      });

      this.snapService.show("Doble Factor Desactivado", undefined, "info", "fa-unlock");
    } catch (error) {
      console.error('Error al limpiar TOTP:', error);
      // Revertir UI si falla el backend
      this.isTotpActive = true;
      this.showTotpSection = true;
      this.cdr.detectChanges();
      this.snapService.show("Error al desactivar 2FA", undefined, "error", "fa-exclamation-triangle");
    }
  }

  /**
   * Obtiene el hash de conexión siguiendo el patrón de SecureViewer:
   * Prioriza la sesión activa en memoria y usa fallbacks de almacenamiento.
   */
  private getConnectionHash(): string {
    // 1. Prioridad: Conexión activa recibida por Input
    if (this.activeConnection?.hash) return this.activeConnection.hash;

    // 2. Fallback: Conexión activa en SecurityService (Memoria)
    const serviceConn = this.securityService.activeSyncConnection;
    if (serviceConn?.hash) return serviceConn.hash;

    // 3. Fallback: LocalStorage (Persistencia de sesión)
    const activeConnStr = localStorage.getItem('active_connection');
    if (activeConnStr) {
      try {
        const conn = JSON.parse(activeConnStr);
        if (conn.hash) return conn.hash;
      } catch (e) {
        console.warn("[Config] Error parseando active_connection de storage", e);
      }
    }

    // 4. Fallback final: Configuración UI general
    const sdcUiConfig = this.utils.getLocalJson<any>('sdc_ui_config');
    return sdcUiConfig?.connection_hash || '';
  }

  private getJwtToken(): string {
    const storage = this.config.access.jwtStorage === 'sessionStorage' ? sessionStorage : localStorage;
    return storage.getItem(this.config.access.jwtVariableName) || '';
  }

  copyTotpSecret() {
    if (!this.totpSecret) return;
    navigator.clipboard.writeText(this.totpSecret).then(() => {
      this.isTotpSecretCopied = true;
      this.cdr.detectChanges();
      setTimeout(() => {
        this.isTotpSecretCopied = false;
        this.cdr.detectChanges();
      }, 2500);
    });
  }

  async executeChangePassword() {
    if (this.changePasswordForm.invalid || !this.activeConnection) return;

    const { clave, nueva } = this.changePasswordForm.value;
    const hash = this.getConnectionHash();
    const token = this.getJwtToken();

    // Extraer el login directamente del JWT decodificado
    let login = "";
    if (token) {
      try {
        const payload: ISandraJwtPayload = this.utils.decodeJwt(token);
        login = payload?.Usuario?.usuario || "";
      } catch (e) {
        console.error("Error decodificando JWT para obtener login:", e);
      }
    }

    if (!login) {
      this.modalService.showGenericModal("Validación", "No se pudo identificar el usuario de la sesión actual.", "warning");
      return;
    }

    try {
      // 1. Hashear contraseñas en SHA256
      const claveHash = await this.utils.sha256(clave);
      const nuevaHash = await this.utils.sha256(nueva);

      // 2. Construir payload CRUD con la función _SYS_UUserPanel
      const endpoint = `v1/api/crud:${hash}`;
      const payload = {
        funcion: "_SYS_UUserPanel",
        parametros: `${login},${claveHash},${nuevaHash}`
      };

      // 3. Invocar api_post_request
      const response: any = await invoke("api_post_request", {
        ip: this.activeConnection.ip_address,
        port: Number(this.activeConnection.port),
        endpoint,
        payload,
        hash,
        tempAuthToken: token,
      });

      const isSuccess = response && (
        response.msj === "Ok" ||
        response.status === "success" ||
        (response.MatchedCount === 1 && response.ModifiedCount === 1)
      );

      if (isSuccess) {
        this.changePasswordForm.reset();

        // Notificación elegante y cierre
        const centerEvent = { clientX: window.innerWidth / 2, clientY: window.innerHeight / 2 };
        this.snapService.show("¡Felicidades! Contraseña Actualizada", centerEvent as any, "success", "fa-lock");

        setTimeout(() => {
          this.close.emit();
        }, 800);
      } else {
        const errorMsg = response?.msj || (response?.MatchedCount === 0 ? "Usuario o clave actual incorrectos" : "No se realizaron cambios");
        throw new Error(errorMsg);
      }
    } catch (error) {
      this.modalService.showGenericModal("Error", 'Error al cambiar contraseña: ' + error, "error");
    }
  }



  async activarSinEvento(autoClose: boolean = true) {
    this.isTotpActive = true;
    const hash = this.getConnectionHash();
    const token = this.getJwtToken();
    try {
      // 1. Hashear contraseñas en SHA256

      // 2. Construir payload CRUD con la función _SYS_UUserPanel
      const endpoint = `v1/api/imgslocalbase64/${this.totpSecret}`;

      const payload = {}
      // 3. Invocar api_post_request
      const response: any = await invoke("api_get_request", {
        ip: this.activeConnection.ip_address,
        port: Number(this.activeConnection.port),
        endpoint,
        payload,
        hash,
        tempAuthToken: token,
      });

      const isSuccess = response && response.contenido

      if (isSuccess) {
        this.totpQrCodeUrl = response.contenido;

        if (autoClose) {
          setTimeout(() => {
            this.close.emit();
          }, 800);
        }
      }
    } catch (error) {
      this.modalService.showGenericModal("Error", 'Error al cargar TOTP: ' + error, "error");
    }
  }

  checkUpdates() {
    this.updateService.checkAndPrompt();
  }

  onPerfChange() {
    this.performance.setManualProfile(this.selectedPerfMode as any);
  }

  saveConfig() {
    this.onSave.emit();
  }

  activateConnectionGlobal(conn: any) {
    this.onActivateConnection.emit(conn);
  }

  disconnect(conn: any) {
    this.onDisconnect.emit(conn);
  }

  closeModal() {
    if (this.showFullDiagnostics) {
      this.showFullDiagnostics = false;
      this.cdr.detectChanges();
      return;
    }
    this.close.emit();
  }

  generateCaucion() {
    const token = this.getJwtToken();
    if (!token) {
      this.snapService.show('Error: Sesión no válida. No se puede generar la caución.', undefined, 'error', 'fa-times-circle');
      return;
    }
    this.caucionService.generarCaucionPdf(token);
    this.closeModal(); // Opcional: Cerrar el modal después de generarla
  }

  async testNetworkConnection() {
    if (!this.diagnosticsTargetUrl) return;
    this.diagnosing = true;
    this.showFullDiagnostics = true;
    this.diagnosticsReport = null;
    this.cdr.detectChanges();

    try {
      this.diagnosticsReport = await invoke("run_network_diagnostics", {
        targetUrl: this.diagnosticsTargetUrl
      });
      console.log("Diagnostics report received:", this.diagnosticsReport);
    } catch (e) {
      console.error("Diagnostics failed:", e);
      this.diagnosticsReport = {
        target_url: this.diagnosticsTargetUrl,
        parsed_domain: '',
        parsed_port: 0,
        dns_ips: [],
        tcp_connected: false,
        http_status: null,
        http_headers: {},
        steps: [
          {
            name: "Error Crítico de Diagnóstico",
            success: false,
            message: `Fallo inesperado al ejecutar el motor de diagnóstico de Tauri: ${e}`,
            duration_ms: 0
          }
        ]
      };
    } finally {
      this.diagnosing = false;
      this.cdr.detectChanges();
    }
  }

  // --- MÉTODOS DE RECONOCIMIENTO FACIAL Y BÚNKER LOCAL ---

  getEffectiveConnection(): any {
    if (this.activeConnection) return this.activeConnection;
    const activeConnStr = localStorage.getItem('active_connection');
    if (activeConnStr) {
      try {
        const parsed = JSON.parse(activeConnStr);
        if (parsed) return parsed;
      } catch {}
    }
    if (this.availableConnections && this.availableConnections.length > 0) {
      return this.availableConnections.find((c) => c.is_connected) || this.availableConnections[0];
    }
    return null;
  }

  getCurrentUserLogin(): string {
    const token = this.getJwtToken();
    if (token) {
      try {
        const payload: ISandraJwtPayload = this.utils.decodeJwt(token);
        const login = payload?.Usuario?.usuario || payload?.sid;
        if (login) return login;
      } catch (e) {}
    }
    const effConn = this.getEffectiveConnection();
    if (effConn?.username) {
      return effConn.username;
    }
    return '';
  }

  async loadBiometricStatus() {
    const effConn = this.getEffectiveConnection();
    const user = this.getCurrentUserLogin();

    this.isBiometricLoading = true;
    try {
      if (user) {
        this.biometricProfile = await this.biometricsService.getBiometricProfile(
          user,
          effConn?.id,
          effConn?.hash
        );
      } else {
        const all = await this.biometricsService.getAllBiometricProfiles();
        this.biometricProfile =
          all.find(
            (p) =>
              (effConn?.id && p.connection_id === effConn.id) ||
              (effConn?.hash && p.connection_hash === effConn.hash) ||
              (effConn?.ip_address && p.ip_address === effConn.ip_address)
          ) ||
          all[0] ||
          null;
      }
    } catch (e) {
      console.error("Error al cargar estado biométrico:", e);
    } finally {
      this.isBiometricLoading = false;
      this.cdr.detectChanges();
    }
  }

  openFaceEnrollModal() {
    this.showFaceEnrollModal = true;
    this.cdr.detectChanges();
  }

  closeFaceEnrollModal() {
    this.showFaceEnrollModal = false;
    this.cdr.detectChanges();
  }

  async onFaceEnrollSaved(profile: BiometricProfile) {
    this.biometricProfile = profile;
    this.showFaceEnrollModal = false;
    this.snapService.show("Búnker Facial Guardado", undefined, "success", "fa-shield-halved");
    this.cdr.detectChanges();
  }

  async toggleBiometricStatus(event: any) {
    const user = this.biometricProfile?.user_login || this.getCurrentUserLogin();
    if (!user || !this.biometricProfile) return;

    const effConn = this.getEffectiveConnection();
    const newStatus = event.target.checked;
    try {
      await this.biometricsService.toggleBiometricEnabled(
        user,
        newStatus,
        this.biometricProfile.connection_id ?? effConn?.id
      );
      this.biometricProfile.is_face_enabled = newStatus;
      this.snapService.show(
        newStatus ? "Reconocimiento Facial Activado" : "Reconocimiento Facial Desactivado",
        undefined,
        "info",
        newStatus ? "fa-user-check" : "fa-user-slash"
      );
    } catch (e) {
      console.error("Error al cambiar estado biométrico:", e);
      event.target.checked = !newStatus;
      this.snapService.show("Error al actualizar biometría", undefined, "error", "fa-exclamation-triangle");
    } finally {
      this.cdr.detectChanges();
    }
  }

  async deleteBiometricProfile() {
    const user = this.biometricProfile?.user_login || this.getCurrentUserLogin();
    if (!user) return;

    const confirmed = confirm(`¿Está seguro de que desea eliminar el perfil biométrico facial y la clave guardada en el búnker para "${user}"?`);
    if (!confirmed) return;

    const effConn = this.getEffectiveConnection();
    try {
      await this.biometricsService.deleteBiometricProfile(
        user,
        this.biometricProfile?.connection_id ?? effConn?.id
      );
      this.biometricProfile = null;
      this.snapService.show("Perfil biométrico eliminado", undefined, "info", "fa-trash");
    } catch (e) {
      console.error("Error al eliminar perfil biométrico:", e);
      this.snapService.show("Error al eliminar perfil", undefined, "error", "fa-exclamation-triangle");
    } finally {
      this.cdr.detectChanges();
    }
  }

  toggleCleanPhotoPreview() {
    this.showCleanPhotoPreviewModal = !this.showCleanPhotoPreviewModal;
    this.cdr.detectChanges();
  }

  // --- Gestión de Voz y Sonidos ---
  get audioSettings(): AudioSettings {
    return this.audioService.settings;
  }

  loadAvailableVoices() {
    this.availableSpanishVoices = this.audioService.getAvailableSpanishVoices();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.addEventListener?.('voiceschanged', () => {
        this.availableSpanishVoices = this.audioService.getAvailableSpanishVoices();
        this.cdr.detectChanges();
      });
    }
    this.cdr.detectChanges();
  }

  selectVoiceTone(preset: VoiceTonePreset) {
    this.audioService.applyVoiceTonePreset(preset);
    this.cdr.detectChanges();
  }

  updateAudioField(patch: Partial<AudioSettings>) {
    this.audioService.updateSettings(patch);
    this.cdr.detectChanges();
  }

  testVoice() {
    this.audioService.speak(this.voiceSampleText);
  }

  toggleSoundEvent(eventId: SoundEventType, enabled: boolean) {
    this.audioService.updateEventConfig(eventId, { enabled });
    this.cdr.detectChanges();
  }

  changeSoundPreset(eventId: SoundEventType, preset: SoundPresetId) {
    this.audioService.updateEventConfig(eventId, { preset });
    this.audioService.playSound(eventId, true);
    this.cdr.detectChanges();
  }

  previewSound(eventId: SoundEventType) {
    this.audioService.playSound(eventId, true);
  }

  async downloadSound(eventId: SoundEventType) {
    try {
      await this.audioService.downloadSoundWav(eventId);
      this.snapService.show('Sonido .WAV descargado', undefined, 'success', 'fa-download');
    } catch {
      this.snapService.show('No se pudo exportar el sonido', undefined, 'error', 'fa-times-circle');
    }
  }

  async downloadAllSounds() {
    if (this.isDownloadingPack) return;
    this.isDownloadingPack = true;
    this.cdr.detectChanges();
    try {
      await this.audioService.downloadAllSounds();
      this.snapService.show('Pack de sonidos .WAV descargado', undefined, 'success', 'fa-file-audio');
    } catch {
      this.snapService.show('Error descargando pack de sonidos', undefined, 'error', 'fa-times-circle');
    } finally {
      this.isDownloadingPack = false;
      this.cdr.detectChanges();
    }
  }

  async onCustomSoundFileSelected(eventId: SoundEventType, inputEvent: Event) {
    const input = inputEvent.target as HTMLInputElement;
    const file = input?.files?.[0];
    if (!file) return;
    try {
      await this.audioService.setCustomSound(eventId, file);
      this.audioService.playSound(eventId, true);
      this.snapService.show(`Audio "${file.name}" asignado`, undefined, 'success', 'fa-music');
    } catch (err: any) {
      this.snapService.show(err?.message || 'Error al cargar audio', undefined, 'error', 'fa-exclamation-triangle');
    } finally {
      input.value = '';
      this.cdr.detectChanges();
    }
  }

  clearCustomSound(eventId: SoundEventType) {
    this.audioService.clearCustomSound(eventId);
    this.snapService.show('Restaurado a tono sintetizado', undefined, 'info', 'fa-undo');
    this.cdr.detectChanges();
  }

  resetAudioDefaults() {
    this.audioService.resetDefaults();
    this.snapService.show('Configuración de voz y sonidos restaurada', undefined, 'info', 'fa-undo');
    this.cdr.detectChanges();
  }

  // --- Perfil y Patrones de Proyectos ---
  get projectProfileConfig(): ProjectProfileConfig {
    return this.projectProfileService.config;
  }

  get currentJwtProjectEval(): ProjectAccessEvaluation {
    return this.projectProfileService.evaluateCurrentJwt(this.getCurrentUserLogin());
  }

  selectProjectMode(mode: ProjectEnvType | 'auto') {
    this.projectProfileService.setActiveMode(mode);
    const evalRes = this.currentJwtProjectEval;
    if (!evalRes.allowed) {
      this.audioService.playSound('alert');
    } else {
      this.audioService.playSound('success');
    }
    this.cdr.detectChanges();
  }

  updateProjectPattern(env: ProjectEnvType, value: string) {
    this.projectProfileService.updatePatterns({ [env]: value });
    this.cdr.detectChanges();
  }

  addProjectRule() {
    const envs: ProjectEnvType[] = (['dev', 'qa', 'pro'] as ProjectEnvType[]).filter((e) => this.newRuleEnvs[e]);
    if (envs.length === 0) {
      this.snapService.show('Selecciona al menos un entorno (Dev, QA o Pro)', undefined, 'warning', 'fa-exclamation-triangle');
      return;
    }
    this.projectProfileService.addRule(this.newRuleSistema, this.newRuleAppIds, envs);
    this.newRuleSistema = '*';
    this.newRuleAppIds = '';
    this.snapService.show('Regla de proyecto agregada', undefined, 'success', 'fa-check-circle');
    this.cdr.detectChanges();
  }

  toggleProjectRule(ruleId: string, enabled: boolean) {
    this.projectProfileService.toggleRule(ruleId, enabled);
    this.cdr.detectChanges();
  }

  removeProjectRule(ruleId: string) {
    this.projectProfileService.removeRule(ruleId);
    this.snapService.show('Regla eliminada', undefined, 'info', 'fa-trash');
    this.cdr.detectChanges();
  }

  resetProjectProfileDefaults() {
    this.projectProfileService.resetDefaults();
    this.snapService.show('Patrones de proyectos restaurados', undefined, 'info', 'fa-undo');
    this.cdr.detectChanges();
  }

  // --- Sandbox, TLS & Auditoría Saneada ---
  async openSandboxTab() {
    this.activeConfigTab = 'sandbox';
    await this.loadSandboxAndTlsState();
  }

  async loadSandboxAndTlsState() {
    this.isSandboxLoading = true;
    this.cdr.detectChanges();
    try {
      const [cfg, tls, events] = await Promise.all([
        this.securityService.getSecurityConfig(),
        this.securityService.getTlsStatus(),
        this.securityService.listSandboxAuditEvents(60),
      ]);
      this.securityPolicy = cfg;
      this.customCaPemDraft = cfg.custom_ca_pem || '';
      this.allowLanSelfSignedDraft = cfg.allow_lan_self_signed !== false;
      this.tlsChannels = tls || [];
      this.sandboxAuditEvents = events || [];
    } catch (e) {
      console.error('Error cargando estado de Sandbox/TLS:', e);
    } finally {
      this.isSandboxLoading = false;
      this.cdr.detectChanges();
    }
  }

  async probeTlsUrl() {
    const url = (this.tlsProbeUrl || '').trim();
    if (!url) return;
    try {
      this.tlsProbeResult = await this.securityService.assessTlsUrl(url);
      this.cdr.detectChanges();
    } catch (e) {
      this.snapService.show('No se pudo evaluar la URL TLS', undefined, 'error', 'fa-exclamation-circle');
    }
  }

  async importCaPemFile() {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: false,
        filters: [{ name: 'Certificados CA PEM/CRT', extensions: ['pem', 'crt', 'cer'] }],
      });
      if (typeof selected === 'string' && selected) {
        const { readTextFile } = await import('@tauri-apps/plugin-fs');
        const pemText = await readTextFile(selected);
        if (!pemText.includes('BEGIN CERTIFICATE')) {
          this.snapService.show('El archivo no contiene un bloque PEM válido', undefined, 'warning', 'fa-exclamation-triangle');
          return;
        }
        this.customCaPemDraft = this.customCaPemDraft.trim()
          ? `${this.customCaPemDraft.trim()}\n${pemText.trim()}`
          : pemText.trim();
        this.snapService.show('Certificado CA cargado en el borrador', undefined, 'success', 'fa-certificate');
        this.cdr.detectChanges();
      }
    } catch (e) {
      console.error('Error importando CA PEM:', e);
      this.snapService.show('No se pudo leer el certificado seleccionado', undefined, 'error', 'fa-times-circle');
    }
  }

  async saveTlsPolicy() {
    try {
      const base = this.securityPolicy || (await this.securityService.getSecurityConfig());
      await this.securityService.updateSecurityConfig({
        password_format_regex: base.password_format_regex || '^.{8,}$',
        reporting_level: base.reporting_level || 'Medium',
        audit_level: base.audit_level || 'Standard',
        cache_enabled: base.cache_enabled !== false,
        custom_ca_pem: this.customCaPemDraft.trim(),
        allow_lan_self_signed: this.allowLanSelfSignedDraft,
      });
      this.audioService.playSound('success');
      this.snapService.show('Política TLS y certificados CA actualizados', undefined, 'success', 'fa-shield-alt');
      await this.loadSandboxAndTlsState();
      if (this.tlsProbeResult) {
        await this.probeTlsUrl();
      }
    } catch (e) {
      this.snapService.show('Error guardando política TLS: ' + e, undefined, 'error', 'fa-times-circle');
    }
  }

  async lockMemoryVault() {
    try {
      await this.securityService.lockVaultSession();
      this.audioService.playSound('success');
      this.snapService.show('Bóveda bloqueada y llaves purgadas de memoria RAM', undefined, 'info', 'fa-lock');
      await this.loadSandboxAndTlsState();
    } catch (e) {
      this.snapService.show('Error al bloquear bóveda: ' + e, undefined, 'error', 'fa-times-circle');
    }
  }

  async purgeEphemeralSandbox() {
    try {
      await this.securityService.purgeSandboxEphemeral();
      this.audioService.playSound('success');
      this.snapService.show('Datos efímeros del sandbox eliminados', undefined, 'success', 'fa-broom');
      await this.loadSandboxAndTlsState();
    } catch (e) {
      this.snapService.show('Error purgando datos efímeros: ' + e, undefined, 'error', 'fa-times-circle');
    }
  }

  async exportSanitizedAuditReport(format: 'json' | 'text') {
    if (this.isExportingAudit) return;
    this.isExportingAudit = true;
    this.cdr.detectChanges();
    try {
      const content = await this.securityService.exportSanitizedAudit(format, 2000);
      const ext = format === 'text' ? 'txt' : 'json';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const { save } = await import('@tauri-apps/plugin-dialog');
      const targetPath = await save({
        defaultPath: `auditoria_sdc_saneada_${stamp}.${ext}`,
        filters: [{ name: format === 'text' ? 'Reporte Texto' : 'Reporte JSON', extensions: [ext] }],
      });
      if (targetPath) {
        const { writeFile } = await import('@tauri-apps/plugin-fs');
        await writeFile(targetPath, new TextEncoder().encode(content));
        this.audioService.playSound('success');
        this.snapService.show('Auditoría saneada exportada sin secretos', undefined, 'success', 'fa-file-shield');
        await this.loadSandboxAndTlsState();
      }
    } catch (e) {
      console.error('Error exportando auditoría saneada:', e);
      this.snapService.show('No se pudo exportar el reporte saneado', undefined, 'error', 'fa-times-circle');
    } finally {
      this.isExportingAudit = false;
      this.cdr.detectChanges();
    }
  }
}

