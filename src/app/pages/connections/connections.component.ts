import {
  Component,
  EventEmitter,
  OnInit,
  Output,
  OnDestroy,
  ChangeDetectorRef,
} from "@angular/core";
import { CommonModule } from "@angular/common";
import { FormsModule } from "@angular/forms";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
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

  // Form
  form: Connection = {
    name: "Nueva Conexión",
    ip_address: "",
    port: 22,
    username: "",
    password: "",
  };

  // Logic State
  verifyStatus: "idle" | "checking" | "success" | "error" = "idle";
  isHostAvailable: boolean = false;
  connectionState: "disconnected" | "connecting" | "connected" | "error" =
    "disconnected";

  // Modal State
  showModal: boolean = false;
  connProgress: number = 0;
  connStatusMsg: string = "";

  // Challenge Gate Modal (Validación de Conexión v1/api/captcha/*)
  showChallengeGateModal: boolean = false;
  verifiedConnectionChallenge: ISandraChallengeModel | null = null;
  isExecutingConnect: boolean = false;

  // Confetti Modal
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

  private unlistenFn: any;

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
    if (btnParams) {
      this.confirmBtnParams = btnParams;
    } else {
      this.confirmBtnParams = {
        text: "Confirmar",
        class: "btn-setup-next",
        icon: "fa-check",
      };
    }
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
    this.loadSystemData();
    this.loadSavedConnections();

    // Solicitar permisos de notificación nativa al inicio
    if ("Notification" in window) {
      Notification.requestPermission().then((status) => {
        console.log("NATIVE NOTIFICATION PERMISSION:", status);
      });
    }

    // Listen to global connection status
    this.unlistenFn = await listen("connection-status", (event: any) => {
      const status = event.payload as string; // connecting, connected, disconnected, error
      // console.log('Connection Status Event:', status);

      this.connectionState = status as any;

      if (status === "connecting") {
        this.showModal = true;
        this.connStatusMsg = "Estableciendo enlace seguro...";
        this.connProgress = 30;
      } else if (status === "connected") {
        this.connProgress = 100;
        this.connStatusMsg = "¡Conectado!";

        // Actualizamos estado local inmediatamente para liberar los botones
        if (this.form) {
          this.form.is_connected = true;
        }

        setTimeout(() => {
          this.showModal = false;
          this.showWelcomeModal = true;
          this.audioService.playSound("success");
          this.loadSavedConnections().then(() => this.syncFormStatus()); // Sincronización final con DB
        }, 800);
      } else if (status === "awaiting_auth") {
        this.connProgress = 100;
        this.connStatusMsg = "Perfil seleccionado. Inicie sesión JWT para abrir el canal WebSocket.";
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

    // Listen to authorization status
    listen("connection-authorized", (event: any) => {
      const payload = event.payload;
      if (payload && payload.jwt) {
        // If the currently edited connection is the one connected, update its local JWT too
        if (this.form.is_connected) {
          this.form.jwt = payload.jwt;
        }
        this.loadSavedConnections();
        this.openFeedback(
          "success",
          "Acceso Concedido",
          "Se han otorgado los permisos necesarios. JWT seguro almacenado.",
        );
        this.cdr.detectChanges();
      }
    });
  }

  // Sync the currently edited form with the updated list status
  syncFormStatus() {
    if (!this.form.id) return;
    const updated = this.savedConnections.find((c) => c.id === this.form.id);
    if (updated) {
      this.form.is_connected = updated.is_connected;
    }
  }

  ngOnDestroy() {
    if (this.unlistenFn) this.unlistenFn();
  }

  async loadSystemData() {
    try {
      this.clientId = await invoke("get_or_create_client_id");
      this.localIp = await invoke("get_local_ip");
    } catch (error) {
      console.error("Failed to load system data", error);
    }
  }

  copyId(event: MouseEvent) {
    navigator.clipboard.writeText(this.clientId);
    this.snapService.show("ID Copiado", event);
  }

  copyToClipboard(text: string | undefined, event: MouseEvent) {
    if (!text) return;
    navigator.clipboard.writeText(text);
    this.snapService.show("Copiado al portapapeles", event);
  }

  async loadSavedConnections() {
    try {
      this.savedConnections = await invoke("get_connections");
      this.cdr.detectChanges();
      void this.checkAllServersAvailability(false);
    } catch (error) {
      console.error("Failed to load connections", error);
    }
  }

  get availableServersCount(): number {
    return this.savedConnections.filter(
      (c) => c.is_connected || (c.id !== undefined && this.serverAvailability[c.id] === "online"),
    ).length;
  }

  get activeServersCount(): number {
    return this.savedConnections.filter((c) => !!c.is_connected).length;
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

  // --- Verification Logic ---
  private debounceTimer: any;
  onAddressChange() {
    // Enforce lowercase
    if (this.form.ip_address) {
      this.form.ip_address = this.form.ip_address.toLowerCase();
      // Autocomplete WSS Host
      this.form.wss_host = this.form.ip_address;
    }

    this.verifyStatus = "idle";
    this.isHostAvailable = false;

    if (this.debounceTimer) clearTimeout(this.debounceTimer);

    // Validar ip basico
    if (this.form.ip_address.length < 3) return;

    this.debounceTimer = setTimeout(() => {
      this.verifyHost();
    }, 800);
  }

  async verifyHost(manual = false) {
    this.verifyStatus = "checking";
    this.cdr.detectChanges();
    try {
      const isUp = await invoke("verify_connection_status", {
        ip: this.form.ip_address,
        port: Number(this.form.port),
      });

      if (isUp) {
        this.verifyStatus = "success";
        this.isHostAvailable = true;
        if (this.form.id !== undefined) this.serverAvailability[this.form.id] = "online";
        if (manual) {
          this.audioService.playSound("success");
          this.snapService.show("Servidor disponible", undefined, "success", "fa-check-circle");
        }
      } else {
        this.verifyStatus = "error";
        this.isHostAvailable = false;
        if (this.form.id !== undefined) this.serverAvailability[this.form.id] = "offline";
        if (manual) {
          this.audioService.playSound("warning");
          this.snapService.show("Servidor sin respuesta", undefined, "warning", "fa-exclamation-triangle");
        }
      }
    } catch (err) {
      this.verifyStatus = "error";
      this.isHostAvailable = false;
      if (this.form.id !== undefined) this.serverAvailability[this.form.id] = "offline";
      if (manual) this.audioService.playSound("error");
    } finally {
      this.cdr.detectChanges();
    }
  }

  // --- CRUD ---
  selectConnection(conn: Connection) {
    this.form = { ...conn }; // Copy
    this.verifyHost(); // Re-verify selected
  }

  resetForm() {
    this.form = {
      name: "Nueva Conexión",
      ip_address: "",
      port: 22,
      username: "",
      password: "",
    };
    this.form.id = undefined;
    this.verifyStatus = "idle";
  }

  async save() {
    if (!this.form.name || !this.form.ip_address) return;
    try {
      const isUpdate = !!this.form.id;
      await invoke("save_connection", { connData: this.form });
      await this.loadSavedConnections();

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
          await this.loadSavedConnections();
          if (this.form.id === id) this.resetForm();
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

    // Abrir compuerta de validación de reto Sandra Server (captcha/challenge + captcha/verify)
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
    if (!this.form.ip_address || !this.verifiedConnectionChallenge || this.isExecutingConnect) {
      return;
    }

    this.isExecutingConnect = true;
    this.showChallengeGateModal = false;

    try {
      this.connectionState = "connecting";

      // Adjuntar el JWT de la sesión activa si el formulario no lo tenía cargado
      let currentJwt = this.form.jwt;
      if (!currentJwt) {
        try {
          const uiCfg = JSON.parse(localStorage.getItem("sdc_ui_config") || "{}");
          const varName = uiCfg?.access?.jwtVariableName || "token";
          const target = uiCfg?.access?.jwtStorage === "sessionStorage" ? sessionStorage : localStorage;
          currentJwt =
            target.getItem(varName) ||
            localStorage.getItem("token") ||
            sessionStorage.getItem("token") ||
            undefined;
        } catch {}
      }

      await invoke("connect_to_server", {
        connData: { ...this.form, jwt: currentJwt || this.form.jwt },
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
          // State update handled by listener...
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
