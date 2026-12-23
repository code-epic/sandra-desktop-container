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
import {
  ISandraChallengeModel,
  ISandraJwtPayload,
  SandraLoginEndpointMode,
} from "../../core/models/security.model";
import {
  BiometricsService,
  BiometricProfile,
  FaceTemplateData,
} from "../../core/services/biometrics.service";
import { SandraChallengeService } from "../../core/services/sandra-challenge.service";
import { ChallengeBoxComponent } from "../challenge-box/challenge-box.component";

@Component({
  selector: "app-login-modal",
  standalone: true,
  imports: [CommonModule, FormsModule, ChallengeBoxComponent],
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

  @ViewChild("otp0") otp0!: ElementRef;
  @ViewChild("faceVideo") faceVideo!: ElementRef<HTMLVideoElement>;
  @ViewChild(ChallengeBoxComponent) challengeBox?: ChallengeBoxComponent;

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

  // Token temporal previo a verificación TOTP 2FA
  tempToken: string = "";

  // --- RETO CAPTCHA SANDRA SERVER (`captcha/challenge` + `captcha/verify`) ---
  activeChallengeModel: ISandraChallengeModel | null = null;
  pendingBiometricCredentials: { username: string; password: string } | null = null;

  // --- MODO RECONOCIMIENTO FACIAL LIGERO ---
  isFaceIdAvailable: boolean = false;
  isFaceIdActive: boolean = false;
  faceScanStatus: string = "Ubique su rostro dentro del visor";
  faceScanAligned: boolean = false;
  isFaceUnrecognized: boolean = false;
  isVoiceGreetingActive: boolean = false;
  voiceGreetingText: string = "Identidad confirmada. Bienvenido a Sandra Desktop.";
  faceProfileFound: BiometricProfile | null = null;
  biometricProfiles: BiometricProfile[] = [];

  private faceScanInterval: any = null;
  private unrecognizedStreak: number = 0;
  private readonly REQUIRED_CONSECUTIVE_FRAMES: number = 2;
  private candidateDescriptors: number[][] = [];

  // --- PRUEBA DE PRESENCIA ACTIVA (ANTI-SPOOFING) ---
  livenessChallenge: "blink" | "turn_left" | "turn_right" = "blink";
  livenessPassed: boolean = false;
  livenessPrompt: string = "Parpadee suavemente para confirmar presencia";
  private sawEyesClosed: boolean = false;
  private prevLumaGrid?: Float32Array;
  private staticFrameStreak: number = 0;

  constructor(
    private utils: UtilsService,
    private biometricsService: BiometricsService,
    private challengeService: SandraChallengeService,
    private cdr: ChangeDetectorRef,
  ) {}

  async ngOnInit() {
    this.showModal = true;

    if (!this.connections || this.connections.length === 0) {
      this.showConnectionSelector = false;
    }

    await this.checkBiometricProfiles();
  }

  ngOnDestroy() {
    this.stopFaceIdScan();
  }

  get activeConnectionHash(): string {
    const conn = this.getActiveConnectionObject();
    if (conn?.hash) return conn.hash;
    try {
      const cfg = localStorage.getItem("sdc_ui_config");
      if (cfg) {
        return JSON.parse(cfg)?.connection_hash || "";
      }
    } catch {}
    return "";
  }

  get activeConnectionName(): string {
    const conn = this.getActiveConnectionObject();
    return conn?.name || "Sandra Server";
  }

  onChallengeVerified(model: ISandraChallengeModel) {
    this.activeChallengeModel = model;
    this.errorMessage = "";
    this.cdr.detectChanges();

    // Si la biometría facial ya desbloqueó credenciales y esperaba el reto, continuar de inmediato
    if (this.pendingBiometricCredentials && !this.loading && !this.verifying) {
      const creds = this.pendingBiometricCredentials;
      this.pendingBiometricCredentials = null;
      this.completeBiometricLoginTransition(creds.username, creds.password);
    }
  }

  onChallengeCleared() {
    this.activeChallengeModel = null;
    this.cdr.detectChanges();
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

      const matchingProfile: BiometricProfile | null =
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
        activeProfiles.find((p) => !p.connection_id && (!p.ip_address || p.ip_address === connIp)) ||
        null;

      if (matchingProfile) {
        this.isFaceIdAvailable = true;
        this.faceProfileFound = matchingProfile;
        this.usuario = matchingProfile.user_login;

        // Solo precargar rastreo ligero (~270 KB) cuando realmente existe perfil facial
        this.biometricsService.loadTrackingModels().catch(() => {});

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
      console.error("Error al consultar perfiles biométricos:", e);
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
          Number(c.port) === Number(this.port),
      );
      if (match) return match;
    }
    const storedConn = localStorage.getItem("active_connection");
    if (storedConn) {
      try {
        return JSON.parse(storedConn);
      } catch {}
    }
    return null;
  }

  toggleFaceIdMode(active: boolean) {
    this.isFaceIdActive = active;
    this.pendingBiometricCredentials = null;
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
    this.candidateDescriptors = [];

    if (this.livenessChallenge === "blink") {
      this.livenessPrompt = "Parpadee suavemente para confirmar presencia";
    } else if (this.livenessChallenge === "turn_left") {
      this.livenessPrompt = "Gire levemente hacia la izquierda";
    } else {
      this.livenessPrompt = "Gire levemente hacia la derecha";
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

    if (this.livenessPassed) {
      // Cargar modelo 128-D justo al superar prueba de presencia
      this.biometricsService.loadRecognitionModel().catch(() => {});
    }
  }

  async startFaceIdScan() {
    this.stopFaceIdScan();
    this.resetLivenessChallenge();
    this.faceScanStatus = "Activando cámara segura...";
    this.faceScanAligned = false;
    this.cdr.detectChanges();

    let attempts = 0;
    while ((!this.faceVideo || !this.faceVideo.nativeElement) && attempts < 15) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      attempts++;
    }

    try {
      if (this.faceVideo && this.faceVideo.nativeElement) {
        await this.biometricsService.startCamera(this.faceVideo.nativeElement);
        this.faceScanStatus = this.livenessPrompt;
        this.cdr.detectChanges();

        let isScanningFrame = false;
        this.faceScanInterval = setInterval(async () => {
          if (
            !this.faceVideo ||
            !this.faceVideo.nativeElement ||
            !this.isFaceIdActive ||
            isScanningFrame ||
            !!this.pendingBiometricCredentials
          ) {
            return;
          }
          isScanningFrame = true;
          try {
            const videoEl = this.faceVideo.nativeElement;

            // FASE A (Ultraligera): Mientras no se complete la prueba de vida, solo ejecutar landmarks (~8ms)
            // Cero ejecuciones de ResNet-34 y cero invocaciones Argon2 en Rust.
            if (!this.livenessPassed) {
              const fastPose = await this.biometricsService.detectFacePoseOnly(videoEl);
              this.faceScanAligned = fastPose.detected;

              if (!fastPose.detected) {
                this.faceScanStatus = fastPose.message || "Ubique su rostro dentro del visor";
              } else {
                this.evaluateLivenessProgress(fastPose);
                this.faceScanStatus = this.livenessPassed
                  ? "Presencia confirmada. Verificando identidad..."
                  : this.livenessPrompt;
              }
              this.cdr.detectChanges();
              return;
            }

            // FASE B: Prueba de presencia superada -> extraer descriptor 128-D y validar consistencia
            const scan = await this.biometricsService.extractFaceDescriptor(videoEl, false);
            this.faceScanAligned = scan.detected;

            if (!scan.detected) {
              this.candidateDescriptors = [];
              this.prevLumaGrid = undefined;
              if (scan.message) {
                this.faceScanStatus = scan.message;
              }
            } else {
              if (this.prevLumaGrid && scan.lumaGrid) {
                const delta = this.biometricsService.computeFrameMotionDelta(
                  this.prevLumaGrid,
                  scan.lumaGrid,
                );
                if (delta < 0.30) {
                  this.staticFrameStreak++;
                } else {
                  this.staticFrameStreak = 0;
                }
              }
              this.prevLumaGrid = scan.lumaGrid;

              if (this.staticFrameStreak >= 8) {
                this.candidateDescriptors = [];
                this.resetLivenessChallenge();
                this.faceScanStatus = "Imagen fija detectada. Repita la prueba en vivo.";
              } else if (scan.vector.length === 128 && scan.score >= 60 && !this.loading && !this.verifying) {
                await this.collectAndVerifyDescriptor(scan.vector);
              } else {
                this.faceScanStatus = "Enfoque su rostro frente a la cámara...";
              }
            }
            this.cdr.detectChanges();
          } catch (err) {
            console.error("[FaceID] Error en análisis facial:", err);
            this.candidateDescriptors = [];
          } finally {
            isScanningFrame = false;
          }
        }, 180);
      } else {
        this.toggleFaceIdMode(false);
      }
    } catch (err: any) {
      console.error("[FaceID] Error iniciando cámara:", err);
      this.faceScanStatus = "Cámara no disponible. Ingrese con su contraseña.";
      this.toggleFaceIdMode(false);
    }
  }

  stopFaceIdScan() {
    if (this.faceScanInterval) {
      clearInterval(this.faceScanInterval);
      this.faceScanInterval = null;
    }
    this.candidateDescriptors = [];
    this.prevLumaGrid = undefined;
    this.staticFrameStreak = 0;
    this.biometricsService.stopCamera();
  }

  /**
   * Acumula 2 descriptores 128-D consistentes en memoria antes de invocar `verify_and_unlock_vault`
   * en Rust una única vez (evitando múltiples derivaciones Argon2).
   */
  private async collectAndVerifyDescriptor(probeVector: number[]) {
    if (this.loading || this.verifying || this.isVoiceGreetingActive) return;

    if (this.candidateDescriptors.length > 0) {
      const dist = this.biometricsService.euclideanDistance(
        this.candidateDescriptors[0],
        probeVector,
      );
      if (dist > 0.45) {
        this.candidateDescriptors = [probeVector];
        this.faceScanStatus = "Estabilizando lectura facial...";
        return;
      }
    }

    this.candidateDescriptors.push(probeVector);

    if (this.candidateDescriptors.length < this.REQUIRED_CONSECUTIVE_FRAMES) {
      this.faceScanStatus = "Confirmando rasgos biométricos...";
      return;
    }

    const averaged =
      this.biometricsService.computeCentroidVector(this.candidateDescriptors) ||
      probeVector;
    this.candidateDescriptors = [];

    try {
      const probeTemplate: FaceTemplateData = {
        vectors: [averaged],
        version: 3,
      };

      const currentConn = this.getActiveConnectionObject();
      const connId =
        this.faceProfileFound?.connection_id !== undefined
          ? this.faceProfileFound.connection_id
          : (currentConn?.id ?? null);

      const targetUsers = this.faceProfileFound
        ? [this.faceProfileFound.user_login]
        : Array.from(
            new Set(
              this.biometricProfiles
                .filter((p) => p.is_face_enabled)
                .map((p) => p.user_login),
            ),
          );

      let matchedCredentials: { username: string; password: string } | null = null;

      for (const targetUser of targetUsers) {
        try {
          const credentials = await this.biometricsService.verifyAndUnlockVault(
            targetUser,
            probeTemplate,
            connId,
          );
          if (credentials && credentials.username && credentials.password) {
            matchedCredentials = credentials;
            break;
          }
        } catch {
          // Continuar con siguiente perfil si hubiera más de uno
        }
      }

      if (matchedCredentials) {
        this.unrecognizedStreak = 0;
        this.isFaceUnrecognized = false;

        // Detener cámara inmediatamente para liberar recursos
        this.stopFaceIdScan();

        // Si el usuario aún no ha verificado el reto Captcha Sandra, conservar credenciales desbloqueadas
        // y solicitar que marque el control de verificación para enviar el objeto modelo completo.
        if (!this.activeChallengeModel) {
          this.pendingBiometricCredentials = matchedCredentials;
          this.faceScanStatus = "Identidad confirmada. Complete el reto de seguridad inferior.";
          this.cdr.detectChanges();
          return;
        }

        this.completeBiometricLoginTransition(
          matchedCredentials.username,
          matchedCredentials.password,
        );
      } else {
        this.unrecognizedStreak++;
        if (this.unrecognizedStreak >= 2) {
          this.isFaceUnrecognized = true;
          this.faceScanStatus = "Rostro no registrado en este perfil.";
          this.cdr.detectChanges();

          setTimeout(() => {
            if (this.isFaceIdActive && !this.isVoiceGreetingActive && !this.pendingBiometricCredentials) {
              this.isFaceUnrecognized = false;
              this.unrecognizedStreak = 0;
              this.faceScanStatus = "Ubique su rostro frente a la cámara";
              this.cdr.detectChanges();
            }
          }, 1500);
        }
      }
    } catch {
      this.candidateDescriptors = [];
    }
  }

  private async completeBiometricLoginTransition(username: string, password: string) {
    this.usuario = username;
    this.clave = password;
    this.isFaceIdActive = false;
    this.isVoiceGreetingActive = true;
    this.voiceGreetingText = "Identidad confirmada. Bienvenido a Sandra Desktop.";
    this.cdr.detectChanges();

    this.biometricsService.speakWelcome(this.voiceGreetingText);

    await this.login();
    if (!this.verified) {
      this.isVoiceGreetingActive = false;
      this.cdr.detectChanges();
    }
  }

  backToConnectionSelector() {
    this.stopFaceIdScan();
    this.pendingBiometricCredentials = null;
    this.activeChallengeModel = null;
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
    this.activeChallengeModel = null;
    this.pendingBiometricCredentials = null;
    if (conn.username) {
      this.usuario = conn.username;
    }
    this.onConnectionSelect.emit(conn);

    if (this.requireLogin) {
      this.showConnectionSelector = false;
      this.cdr.detectChanges();
      await this.checkBiometricProfiles(conn);
    } else {
      this.closeModal();
    }
  }

  async login() {
    if (!this.usuario || !this.clave) return;

    if (!this.activeChallengeModel) {
      this.showErrorToast("Complete primero el reto de verificación Sandra.");
      return;
    }

    this.loading = true;
    this.verifying = true;
    this.verified = false;
    this.errorMessage = "";

    try {
      let currentHash = this.activeConnectionHash;
      if (!currentHash) {
        currentHash = await invoke("get_hash_preview", {
          accountName: this.usuario,
        });
      }

      // Payload canónico con los atributos requeridos para login, loginV2 y loginPC
      const payload = this.challengeService.buildLoginPayload(
        this.usuario,
        this.clave,
        this.activeChallengeModel,
      );

      const configuredMode = this.challengeService.getConfiguredLoginMode();
      const candidateModes: SandraLoginEndpointMode[] = [
        configuredMode,
        "loginPC",
        "loginV2",
        "login",
      ].filter((v, idx, arr) => arr.indexOf(v) === idx) as SandraLoginEndpointMode[];

      let response: any = null;
      let lastError: any = null;

      for (const mode of candidateModes) {
        const endpoint = this.challengeService.resolveLoginEndpoint(mode);
        try {
          response = await invoke("api_post_request", {
            ip: this.ipAddress,
            port: this.port,
            endpoint,
            payload,
            hash: currentHash,
            tempAuthToken: null,
          });
          lastError = null;
          break;
        } catch (err: any) {
          lastError = err;
          const errStr = typeof err === "string" ? err : err?.message || "";
          // Solo hacer fallback a loginV2 / login si el endpoint no existe (404/405)
          if (!errStr.includes("HTTP Error 404") && !errStr.includes("HTTP Error 405")) {
            break;
          }
        }
      }

      if (lastError) {
        throw lastError;
      }

      if (response && response.token) {
        const token = response.token;
        let totpRequired = false;
        try {
          const decoded: ISandraJwtPayload = this.utils.decodeJwt(token);
          const usuarioData = decoded?.Usuario;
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
          this.tempToken = token;
          this.verifying = false;
          this.loading = false;
          this.showTotpSection = true;
          setTimeout(() => {
            if (this.otp0) this.otp0.nativeElement.focus();
          }, 100);
        } else {
          this.handleSuccess(token);
        }
      } else {
        throw new Error(response?.msj || response?.message || "No fue posible iniciar la sesión.");
      }
    } catch (err: any) {
      this.verifying = false;
      this.loading = false;
      // Al fallar un intento de login, invalidar el reto usado para evitar rechazo por replay
      this.activeChallengeModel = null;
      if (this.challengeBox) {
        this.challengeBox.reset();
      }
      const msg = this.extractErrorMessage(
        err,
        "Credenciales o verificación rechazadas. Valide usuario, contraseña y reto.",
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
          if (parsed && (parsed.msj || parsed.message || parsed.error)) {
            return parsed.msj || parsed.message || parsed.error;
          }
        }
      } catch {}
    }
    return fallbackStr;
  }

  showErrorToast(msg: string) {
    this.errorMessage = msg;
    this.cdr.detectChanges();
    setTimeout(() => {
      if (this.errorMessage === msg) {
        this.errorMessage = "";
        this.cdr.detectChanges();
      }
    }, 4500);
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

      let currentHash = this.activeConnectionHash;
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
        "El código dinámico es incorrecto o ha expirado.",
      );
      this.showErrorToast(msg);
      setTimeout(() => (this.isOtpInvalid = false), 800);
    }
  }

  async handleSuccess(token: string) {
    this.verified = true;
    this.loading = false;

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

    try {
      await invoke("update_connection_auth", {
        ip: this.ipAddress,
        port: this.port,
        token: token,
      });
    } catch (err) {
      console.error("Error syncing auth to DB:", err);
    }

    void (async () => {
      try {
        const stats: any = await invoke("get_system_telemetry");
        const macAddress = stats.mac_address || "00:00:00:00:00:00";

        let currentHash = this.activeConnectionHash;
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
    this.pendingBiometricCredentials = null;
    this.showModal = false;
    this.onClose.emit();
  }

  goBackToLogin() {
    this.showTotpSection = false;
    this.tempToken = "";
    this.otpCode = "";
  }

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
