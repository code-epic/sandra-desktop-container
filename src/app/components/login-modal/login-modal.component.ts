import {
  Component,
  OnInit,
  OnDestroy,
  ElementRef,
  ViewChild,
  Output,
  EventEmitter,
  Input,
  ChangeDetectorRef,
} from "@angular/core";
import { CommonModule } from "@angular/common";
import { FormsModule } from "@angular/forms";
import { invoke } from "@tauri-apps/api/core";
import { UtilsService } from "../../core/services/utils.service";
import { ISandraJwtPayload } from "../../core/models/security.model";
import { BiometricsService, BiometricProfile, FaceTemplateData } from "../../core/services/biometrics.service";

@Component({
  selector: "app-login-modal",
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: "./login-modal.component.html",
  styleUrls: ["./login-modal.component.css"],
})
export class LoginModalComponent implements OnInit, OnDestroy {
  @Input() ipAddress: string = "";
  @Input() port: number = 22;
  @Input() storageTarget: string = "localStorage";
  @Input() variableName: string = "token";

  @Input() connections: any[] = [];
  @Input() requireLogin: boolean = true;
  @Input() showConnectionSelector: boolean = false;

  @Output() onClose = new EventEmitter<void>();
  @Output() onLoginSuccess = new EventEmitter<string>();
  @Output() onConnectionSelect = new EventEmitter<any>();

  showModal: boolean = true;
  isHidden: boolean = true;
  showTotpSection: boolean = false;
  verifying: boolean = false;
  verified: boolean = false;
  loading: boolean = false;

  usuario: string = "";
  clave: string = "";
  otpCode: string = "";
  isOtpInvalid: boolean = false;
  errorMessage: string = "";

  // The login token (temp) before TOTP is completed
  tempToken: string = "";

  // --- MODO FACE ID (Reconocimiento Facial Local) ---
  isFaceIdAvailable: boolean = false;
  isFaceIdActive: boolean = false;
  faceScanStatus: string = "Posicione su rostro frente a la cámara";
  faceScanAligned: boolean = false;
  isFaceUnrecognized: boolean = false;
  isVoiceGreetingActive: boolean = false;
  voiceGreetingText: string = "Bienvenidos a la Plataforma de Sandra Desktop Container, estamos para servirle.";
  faceProfileFound: BiometricProfile | null = null;
  biometricProfiles: BiometricProfile[] = [];
  private faceScanInterval: any = null;
  private unrecognizedStreak: number = 0;
  private consecutiveMatchCount: number = 0;
  private readonly REQUIRED_CONSECUTIVE_MATCHES: number = 2;

  // --- VIDA ACTIVA (ANTI-FOTOGRAFÍA / ANTI-SPOOFING) ---
  livenessChallenge: "blink" | "turn_left" | "turn_right" = "blink";
  livenessPassed: boolean = false;
  livenessPrompt: string = "Parpadee suavemente para confirmar vida activa";
  private sawEyesClosed: boolean = false;
  private prevLumaGrid?: Float32Array;
  private staticFrameStreak: number = 0;
  private verifiedSessionVectors: number[][] = [];

  @ViewChild("otp0") otp0!: ElementRef;
  @ViewChild("faceVideo") faceVideo!: ElementRef<HTMLVideoElement>;

  constructor(
    private utils: UtilsService,
    private biometricsService: BiometricsService,
    private cdr: ChangeDetectorRef
  ) {}

  async ngOnInit() {
    this.showModal = true;
    // Precargar modelos neuronales en paralelo sin bloquear la UI
    this.biometricsService.loadModels().catch(() => {});

    if (!this.connections || this.connections.length === 0) {
      this.showConnectionSelector = false;
    }

    // Comprobar si hay perfiles biométricos en el Búnker SQLite
    await this.checkBiometricProfiles();
  }

  ngOnDestroy() {
    this.stopFaceIdScan();
  }

  async checkBiometricProfiles(targetConn?: any) {
    try {
      const currentConn = this.getActiveConnectionObject(targetConn);
      const connId = currentConn?.id;
      const connHash = currentConn?.hash;
      const connIp = currentConn?.ip_address || this.ipAddress;
      const connPort = Number(currentConn?.port || this.port);
      const connUsername = (currentConn?.username || "").trim();

      this.biometricProfiles = await this.biometricsService.getAllBiometricProfiles();
      const activeProfiles = this.biometricProfiles.filter((p) => p.is_face_enabled);

      if (activeProfiles.length === 0) {
        this.isFaceIdAvailable = false;
        this.faceProfileFound = null;
        if (connUsername) this.usuario = connUsername;
        this.toggleFaceIdMode(false);
        return;
      }

      // Buscar perfil asociado a la conexión seleccionada con cascada inteligente de coincidencias
      let matchingProfile: BiometricProfile | null =
        activeProfiles.find((p) => {
          if (connId && p.connection_id && Number(p.connection_id) === Number(connId)) return true;
          if (connHash && p.connection_hash && p.connection_hash === connHash) return true;
          if (connIp && p.ip_address && p.port && p.ip_address === connIp && Number(p.port) === connPort) return true;
          if (connIp && p.ip_address && !p.port && p.ip_address === connIp) return true;
          if (connUsername && p.user_login.toLowerCase() === connUsername.toLowerCase()) {
            if (p.connection_id && connId) return Number(p.connection_id) === Number(connId);
            return true;
          }
          return false;
        }) ||
        // Fallback: perfiles globales registrados cuando aún no había connection_id asignado
        activeProfiles.find((p) => !p.connection_id && (!p.ip_address || p.ip_address === connIp)) ||
        null;

      if (matchingProfile) {
        this.isFaceIdAvailable = true;
        this.faceProfileFound = matchingProfile;
        this.usuario = matchingProfile.user_login;

        // Cargar avatar limpio en segundo plano si no viene incluido en el listado general
        if (!matchingProfile.clean_photo_base64) {
          this.biometricsService
            .getBiometricCleanPhoto(matchingProfile.user_login, matchingProfile.connection_id)
            .then((photo) => {
              if (photo && this.faceProfileFound) {
                this.faceProfileFound.clean_photo_base64 = photo;
                this.cdr.detectChanges();
              }
            })
            .catch(() => {});
        }

        if (!this.showConnectionSelector) {
          this.toggleFaceIdMode(true);
        }
      } else {
        this.isFaceIdAvailable = false;
        this.faceProfileFound = null;
        if (connUsername) this.usuario = connUsername;
        this.toggleFaceIdMode(false);
      }
    } catch (e) {
      console.error("Error al consultar perfiles biométricos para login:", e);
      this.isFaceIdAvailable = false;
      this.faceProfileFound = null;
      this.toggleFaceIdMode(false);
    }
  }

  getActiveConnectionObject(targetConn?: any): any {
    if (targetConn) return targetConn;
    if (this.connections && this.connections.length > 0) {
      const match = this.connections.find(
        (c) =>
          c.ip_address === this.ipAddress &&
          Number(c.port) === Number(this.port)
      );
      if (match) return match;
    }
    const storedConn = localStorage.getItem("active_connection");
    if (storedConn) {
      try {
        return JSON.parse(storedConn);
      } catch (e) {}
    }
    return null;
  }

  toggleFaceIdMode(active: boolean) {
    this.isFaceIdActive = active;
    this.errorMessage = "";
    this.cdr.detectChanges();

    if (active) {
      this.startFaceIdScan();
    } else {
      this.stopFaceIdScan();
    }
  }

  private resetLivenessChallenge() {
    const challenges: Array<"blink" | "turn_left" | "turn_right"> = [
      "blink",
      "turn_left",
      "turn_right",
    ];
    this.livenessChallenge =
      challenges[Math.floor(Math.random() * challenges.length)];
    this.livenessPassed = false;
    this.sawEyesClosed = false;
    this.prevLumaGrid = undefined;
    this.staticFrameStreak = 0;
    this.verifiedSessionVectors = [];

    if (this.livenessChallenge === "blink") {
      this.livenessPrompt = "Desafío: Parpadee suavemente";
    } else if (this.livenessChallenge === "turn_left") {
      this.livenessPrompt = "Desafío: Gire levemente a la IZQUIERDA";
    } else {
      this.livenessPrompt = "Desafío: Gire levemente a la DERECHA";
    }
  }

  private evaluateLivenessProgress(scan: {
    ear?: number;
    pose?: string;
    yawOffset?: number;
  }) {
    if (this.livenessPassed) return;

    if (this.livenessChallenge === "blink") {
      if (typeof scan.ear === "number") {
        if (scan.ear < 0.23) {
          this.sawEyesClosed = true;
        } else if (this.sawEyesClosed && scan.ear >= 0.245) {
          this.livenessPassed = true;
        }
      }
    } else if (this.livenessChallenge === "turn_left") {
      if (scan.pose === "left" || (typeof scan.yawOffset === "number" && scan.yawOffset <= -0.15)) {
        this.livenessPassed = true;
      }
    } else if (this.livenessChallenge === "turn_right") {
      if (scan.pose === "right" || (typeof scan.yawOffset === "number" && scan.yawOffset >= 0.15)) {
        this.livenessPassed = true;
      }
    }
  }

  async startFaceIdScan() {
    this.stopFaceIdScan();
    this.resetLivenessChallenge();
    this.faceScanStatus = "Iniciando cámara...";
    this.faceScanAligned = false;
    this.cdr.detectChanges();

    // Esperar a que Angular renderice el ViewChild del elemento video
    let attempts = 0;
    while ((!this.faceVideo || !this.faceVideo.nativeElement) && attempts < 15) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      attempts++;
    }

    try {
      if (this.faceVideo && this.faceVideo.nativeElement) {
        await this.biometricsService.startCamera(this.faceVideo.nativeElement);
        this.faceScanStatus = this.livenessPrompt;
        this.cdr.detectChanges();

        let isScanningFrame = false;
        this.faceScanInterval = setInterval(async () => {
          if (!this.faceVideo || !this.faceVideo.nativeElement || !this.isFaceIdActive || isScanningFrame) return;
          isScanningFrame = true;
          try {
            const videoEl = this.faceVideo.nativeElement;

            // Rastreo rápido previo para detectar parpadeo o giro en tiempo real sin latencia
            if (!this.livenessPassed) {
              const fastPose = await this.biometricsService.detectFacePoseOnly(videoEl);
              if (fastPose.detected) {
                this.evaluateLivenessProgress(fastPose);
              }
            }

            const scan = await this.biometricsService.extractFaceDescriptor(videoEl, false);
            this.faceScanAligned = scan.detected;

            if (!scan.detected) {
              this.consecutiveMatchCount = 0;
              this.prevLumaGrid = undefined;
              if (scan.message) {
                this.faceScanStatus = scan.message;
              }
            } else {
              this.evaluateLivenessProgress(scan);

              // Control anti-foto estática: verificar micro-variación natural entre cuadros
              if (this.prevLumaGrid && scan.lumaGrid) {
                const delta = this.biometricsService.computeFrameMotionDelta(
                  this.prevLumaGrid,
                  scan.lumaGrid,
                );
                if (delta < 0.35) {
                  this.staticFrameStreak++;
                } else {
                  this.staticFrameStreak = 0;
                }
              }
              this.prevLumaGrid = scan.lumaGrid;

              if (this.staticFrameStreak >= 8 && !this.livenessPassed) {
                this.consecutiveMatchCount = 0;
                this.faceScanStatus = "Imagen estática detectada. Realice el desafío en vivo.";
              } else if (scan.vector.length === 128 && scan.score >= 65 && !this.loading && !this.verifying) {
                await this.attemptFaceUnlock(scan.vector);
              } else if (scan.score < 65) {
                this.consecutiveMatchCount = 0;
                this.faceScanStatus = "Enfoque su rostro con mayor claridad...";
              }
            }
            this.cdr.detectChanges();
          } catch (err) {
            console.error("[FaceID] Error en análisis facial:", err);
            this.consecutiveMatchCount = 0;
          } finally {
            isScanningFrame = false;
          }
        }, 125);
      } else {
        console.warn("[FaceID] No se encontró el elemento video en el DOM");
        this.toggleFaceIdMode(false);
      }
    } catch (err: any) {
      console.error("[FaceID] Error iniciando cámara:", err);
      this.faceScanStatus = "Cámara no disponible. Use contraseña manual.";
      this.toggleFaceIdMode(false);
    }
  }

  stopFaceIdScan() {
    if (this.faceScanInterval) {
      clearInterval(this.faceScanInterval);
      this.faceScanInterval = null;
    }
    this.consecutiveMatchCount = 0;
    this.prevLumaGrid = undefined;
    this.staticFrameStreak = 0;
    this.biometricsService.stopCamera();
  }

  async attemptFaceUnlock(probeVector: number[]) {
    if (this.loading || this.verifying || this.isVoiceGreetingActive) return;

    try {
      const probeTemplate: FaceTemplateData = {
        vectors: [probeVector],
        version: 3,
      };

      const currentConn = this.getActiveConnectionObject();
      // Priorizar el connection_id exacto del perfil biométrico encontrado para evitar falsos "no registrado"
      const connId =
        this.faceProfileFound?.connection_id !== undefined
          ? this.faceProfileFound.connection_id
          : (currentConn?.id ?? null);

      const targetUsers = this.faceProfileFound
        ? [this.faceProfileFound.user_login]
        : Array.from(new Set(this.biometricProfiles.filter((p) => p.is_face_enabled).map((p) => p.user_login)));

      let matchedCredentials: any = null;

      for (const targetUser of targetUsers) {
        try {
          const credentials = await this.biometricsService.verifyAndUnlockVault(targetUser, probeTemplate, connId);
          if (credentials && credentials.username && credentials.password) {
            matchedCredentials = credentials;
            break;
          }
        } catch (e) {
          // No coincide con este perfil biométrico
        }
      }

      if (matchedCredentials) {
        // Guardar muestras limpias consistentes para migración automática de perfiles heredados
        if (
          this.verifiedSessionVectors.length === 0 ||
          this.biometricsService.euclideanDistance(this.verifiedSessionVectors[0], probeVector) <= 0.46
        ) {
          if (this.verifiedSessionVectors.length < 4) {
            this.verifiedSessionVectors.push(probeVector);
          }
        }

        this.consecutiveMatchCount++;
        this.unrecognizedStreak = 0;
        this.isFaceUnrecognized = false;

        if (!this.livenessPassed) {
          this.faceScanStatus = `Rostro verificado. ${this.livenessPrompt}`;
          this.cdr.detectChanges();
          return;
        }

        if (this.consecutiveMatchCount < this.REQUIRED_CONSECUTIVE_MATCHES) {
          this.faceScanStatus = `Confirmando identidad (${this.consecutiveMatchCount}/${this.REQUIRED_CONSECUTIVE_MATCHES})...`;
          this.cdr.detectChanges();
          return;
        }

        // ¡Identidad y vida activa verificadas! Migrar plantilla heredada a v3 si corresponde
        if (
          this.faceProfileFound &&
          (this.faceProfileFound.template_version ?? 1) < 3 &&
          this.verifiedSessionVectors.length >= 2
        ) {
          const centroid = this.biometricsService.computeCentroidVector(this.verifiedSessionVectors);
          const upgradedVectors = centroid
            ? [centroid, ...this.verifiedSessionVectors]
            : [...this.verifiedSessionVectors];
          this.biometricsService
            .migrateBiometricTemplate(
              matchedCredentials.username,
              { vectors: upgradedVectors, version: 3 },
              connId,
            )
            .catch(() => {});
        }

        // Detener cámara e iniciar autenticación inmediata en paralelo con el saludo de voz
        this.stopFaceIdScan();
        this.consecutiveMatchCount = 0;
        this.usuario = matchedCredentials.username;
        this.clave = matchedCredentials.password;
        this.isFaceIdActive = false;
        this.isVoiceGreetingActive = true;
        this.faceScanStatus = `¡Identidad Verificada (${matchedCredentials.username})!`;
        this.voiceGreetingText = "Bienvenidos a la Plataforma de Sandra Desktop Container, estamos para servirle.";
        this.cdr.detectChanges();

        // Saludo de voz asíncrono (NO bloquea la petición HTTP de login)
        this.biometricsService.speakWelcome(this.voiceGreetingText);

        await this.login();
        if (!this.verified) {
          // Si requiere TOTP o falló el login remoto, liberar vista inmediatamente
          this.isVoiceGreetingActive = false;
          this.cdr.detectChanges();
        }
        return;
      } else {
        // Al menor fallo o no coincidencia, reiniciamos el contador consecutivo
        this.consecutiveMatchCount = 0;
        this.verifiedSessionVectors = [];
        this.unrecognizedStreak++;
        if (this.unrecognizedStreak >= 3) {
          this.isFaceUnrecognized = true;
          this.faceScanStatus = "Persona no reconocida. Acceso denegado.";
          this.cdr.detectChanges();

          setTimeout(() => {
            if (this.isFaceIdActive && !this.isVoiceGreetingActive) {
              this.isFaceUnrecognized = false;
              this.unrecognizedStreak = 0;
              this.faceScanStatus = this.livenessPassed ? "Analizando facciones..." : this.livenessPrompt;
              this.cdr.detectChanges();
            }
          }, 1500);
        }
      }
    } catch (err: any) {
      this.consecutiveMatchCount = 0;
    }
  }

  backToConnectionSelector() {
    this.stopFaceIdScan();
    this.showConnectionSelector = true;
    this.errorMessage = "";
    this.showTotpSection = false;
    this.verifying = false;
    this.verified = false;
    this.loading = false;
    this.usuario = "";
    this.clave = "";
  }

  async selectConnection(conn: any) {
    this.ipAddress = conn.ip_address;
    this.port = Number(conn.port);
    if (conn.username) {
      this.usuario = conn.username;
    }
    this.onConnectionSelect.emit(conn);

    if (this.requireLogin) {
      this.showConnectionSelector = false;
      this.cdr.detectChanges();
      // Verificar si la conexión seleccionada tiene biometría facial activa
      await this.checkBiometricProfiles(conn);
    } else {
      this.closeModal();
    }
  }

  async login() {
    if (!this.usuario || !this.clave) return;

    this.loading = true;
    this.verifying = true;
    this.verified = false;
    this.errorMessage = "";

    try {
      const endpoint = "v1/api/wusuario/loginPC";

      let currentHash = localStorage.getItem("sdc_ui_config")
        ? JSON.parse(localStorage.getItem("sdc_ui_config")!).connection_hash
        : "";
      if (!currentHash) {
        currentHash = await invoke("get_hash_preview", {
          accountName: this.usuario,
        });
      }

      const payload = {
        Nombre: this.usuario,
        Clave: this.clave,
      };

      const response: any = await invoke("api_post_request", {
        ip: this.ipAddress,
        port: this.port,
        endpoint,
        payload,
        hash: currentHash,
        tempAuthToken: null,
      });

      if (response && response.token !== "") {
        const token = response.token;
        // Decodificar el JWT para verificar si requiere 2FA (TOTP)
        let totpRequired = false;
        try {
          const payload: ISandraJwtPayload = this.utils.decodeJwt(token);
          const usuarioData = payload?.Usuario;
          if (
            usuarioData &&
            usuarioData.token &&
            String(usuarioData.token).trim() !== ""
          ) {
            totpRequired = true;
          }
        } catch (e) {
          console.error("Error decodificando JWT:", e);
          totpRequired = false;
        }

        if (totpRequired) {
          // Requiere 2FA: Mostrar pantalla de código TOTP dinámico
          this.tempToken = token;
          this.verifying = false;
          this.loading = false;
          this.showTotpSection = true;
          setTimeout(() => {
            if (this.otp0) this.otp0.nativeElement.focus();
          }, 100);
        } else {
          // Acceso exitoso directo
          this.handleSuccess(token);
        }
      } else {
        throw new Error(response.message || "Error en inicio de sesión");
      }
    } catch (err: any) {
      this.verifying = false;
      this.loading = false;
      const msg = this.extractErrorMessage(
        err,
        "Error de autenticación. Verifique credenciales e IP/Puerto.",
      );
      this.showErrorToast(msg);
    }
  }

  extractErrorMessage(err: any, fallbackStr: string): string {
    if (typeof err === "string") {
      try {
        const match = err.match(/\{.*\}/);
        if (match) {
          const parsed = JSON.parse(match[0]);
          if (parsed && parsed.msj) return parsed.msj;
        }
      } catch (e) {}
    }
    return fallbackStr;
  }

  showErrorToast(msg: string) {
    this.errorMessage = msg;
    setTimeout(() => {
      this.errorMessage = "";
    }, 4000);
  }

  async Continuar() {
    this.otpCode = this.getOtpValue();
    if (this.otpCode.length < 6) {
      this.isOtpInvalid = true;
      setTimeout(() => (this.isOtpInvalid = false), 800);
      return;
    }

    this.loading = true;

    try {
      const endpoint = "v1/api/wusuario/vtotpPC";

      let currentHash = localStorage.getItem("sdc_ui_config")
        ? JSON.parse(localStorage.getItem("sdc_ui_config")!).connection_hash ||
          ""
        : "";
      if (!currentHash) {
        currentHash = await invoke("get_hash_preview", {
          accountName: this.usuario,
        });
      }

      const payload = {
        Codigo: this.otpCode,
      };

      const response: any = await invoke("api_post_request", {
        ip: this.ipAddress,
        port: this.port,
        endpoint,
        payload,
        hash: currentHash,
        tempAuthToken: this.tempToken,
      });

      if (response && response.msj === "Ok") {
        this.showTotpSection = false;
        this.verifying = true;
        this.handleSuccess(this.tempToken);
      } else {
        throw new Error("TOTP Invalid");
      }
    } catch (err: any) {
      this.isOtpInvalid = true;
      this.loading = false;
      const msg = this.extractErrorMessage(
        err,
        "El código dinámico ingresado es incorrecto o expiró.",
      );
      this.showErrorToast(msg);
      setTimeout(() => (this.isOtpInvalid = false), 800);
    }
  }

  async handleSuccess(token: string) {
    this.verified = true;
    this.loading = false;

    // Almacenar token según configuración
    if (this.storageTarget === "localStorage") {
      localStorage.setItem(this.variableName, token);
    } else {
      sessionStorage.setItem(this.variableName, token);
    }

    let login = this.usuario;
    try {
      const payload: ISandraJwtPayload = this.utils.decodeJwt(token);
      const usuarioData = payload?.Usuario;
      login = usuarioData?.usuario || payload?.sid || this.usuario;

      const storedConn = localStorage.getItem("active_connection");
      if (storedConn) {
        try {
          const conn = JSON.parse(storedConn);
          conn.username = login;
          conn.jwt = token;
          localStorage.setItem("active_connection", JSON.stringify(conn));
        } catch (e) {
          console.warn("[Login] Error actualizando active_connection persistida", e);
        }
      }
    } catch (e) {
      console.warn("[Login] Error decodificando payload JWT en handleSuccess", e);
    }

    // Sincronizar JWT en SQLite ANTES de notificar a AppComponent para que el WebSocket pueda emitir su ticket
    try {
      await invoke("update_connection_auth", {
        ip: this.ipAddress,
        port: this.port,
        token: token,
      });
    } catch (err) {
      console.error("Error syncing auth to DB:", err);
    }

    // Actualizar dirección MAC en segundo plano sin bloquear el cierre ágil del modal
    void (async () => {
      try {
        const stats: any = await invoke("get_system_telemetry");
        const macAddress = stats.mac_address || "00:00:00:00:00:00";

        let currentHash = localStorage.getItem("sdc_ui_config")
          ? JSON.parse(localStorage.getItem("sdc_ui_config")!).connection_hash
          : "";
        if (!currentHash) {
          currentHash = await invoke("get_hash_preview", {
            accountName: this.usuario,
          });
        }

        const crudEndpoint = `v1/api/crud:${currentHash}`;
        const crudPayload = {
          funcion: "SDC_UUserMacAddress",
          parametros: `${login},${macAddress}`,
        };

        await invoke("api_post_request", {
          ip: this.ipAddress,
          port: this.port,
          endpoint: crudEndpoint,
          payload: crudPayload,
          hash: currentHash,
          tempAuthToken: token,
        });
      } catch (err) {
        console.error("Error updating MAC address during login success phase:", err);
      }
    })();

    setTimeout(() => {
      this.isVoiceGreetingActive = false;
      this.showModal = false;
      this.onLoginSuccess.emit(token);
    }, 350);
  }

  closeModal() {
    this.stopFaceIdScan();
    this.showModal = false;
    this.onClose.emit();
  }

  goBackToLogin() {
    this.showTotpSection = false;
    this.tempToken = "";
    this.otpCode = "";
  }

  /* OTP Input Logic */
  onInput(event: Event, nextInput: HTMLInputElement | null) {
    const input = event.target as HTMLInputElement;
    if (input.value && nextInput) {
      nextInput.focus();
    }
  }

  onKeydown(event: KeyboardEvent, prevInput: HTMLInputElement | null) {
    const input = event.target as HTMLInputElement;
    if (event.key === "Backspace" && !input.value && prevInput) {
      prevInput.focus();
    }
  }

  onPaste(event: ClipboardEvent) {
    event.preventDefault();
    const pastedData = event.clipboardData?.getData("text/plain");
    if (pastedData) {
      const digits = pastedData.replace(/\D/g, "").substring(0, 6);
      if (digits.length > 0) {
        const inputs = Array.from(
          document.querySelectorAll(".otp-box"),
        ) as HTMLInputElement[];
        digits.split("").forEach((d, i) => {
          if (inputs[i]) inputs[i].value = d;
        });
        if (inputs[digits.length - 1]) {
          inputs[digits.length - 1].focus();
        } else if (inputs[5]) {
          inputs[5].focus();
        }
      }
    }
  }

  getOtpValue(): string {
    const inputs = document.querySelectorAll(
      ".otp-box",
    ) as NodeListOf<HTMLInputElement>;
    let val = "";
    inputs.forEach((input) => (val += input.value));
    return val;
  }
}
