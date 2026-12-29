import { Injectable } from "@angular/core";
import { invoke } from "@tauri-apps/api/core";
import { Subject } from "rxjs";

export interface DesktopApp {
  id?: number;
  app_id: string;
  name: string;
  icon: string;
  repo?: string;
  external_url?: string;
  is_installed: boolean;
  is_favorite: boolean;
  description?: string;
  username?: string;
  password?: string;
  token?: string;
  is_proxy_required?: boolean;
  is_external_browser?: boolean; // New attribute for Free Browser Mode
  is_limitless?: boolean; // Legacy/Limitless Mode
  is_csrf_sync?: boolean; // Auto-sync CSRF tokens para Yii2/frameworks
  is_bypass?: boolean; // Bypass total: sin proxy, sin auditoría
  base_path?: string; // SRE context: base path for github apps (ej: /gdoc/)
  sandbox_mode?: 'standard' | 'strict' | 'permissive' | string;
  navigation_whitelist?: string;
  allow_downloads?: boolean;
  allow_popups?: boolean;
  ephemeral?: boolean;
  private_domain?: string;
  private_ip?: string;
  private_port?: number;
  private_ssl_pem?: string;
  private_ssl_pin_sha256?: string;
  private_ssl_subject?: string;
  private_ssl_expires?: string;
  action?: string; // Optional for mapped actions like 'toggleCP'
}

export interface InspectedCertificateInfo {
  pem: string;
  fingerprint_sha256: string;
  subject: string;
  issuer: string;
  expires?: string | null;
  sans: string[];
  cert_count: number;
  source_label: string;
}

export interface SandraServerCertItem {
  name: string;
  path: string;
  size: number;
  format: string;
  last_modified: string;
  is_key: boolean;
  subject?: string;
  issuer?: string;
  expires?: string;
}

@Injectable({
  providedIn: "root",
})
export class DesktopAppsService {
  private appsUpdatedSubject = new Subject<void>();
  public appsUpdated$ = this.appsUpdatedSubject.asObservable();

  constructor() { }

  async getAllApps(): Promise<DesktopApp[]> {
    return await invoke<DesktopApp[]>("get_all_apps");
  }

  async createApp(app: DesktopApp): Promise<number> {
    const res = await invoke<number>("create_app", { app });
    this.appsUpdatedSubject.next(); // Notify
    return res;
  }

  async updateApp(app: DesktopApp): Promise<void> {
    await invoke("update_app", { app });
    this.appsUpdatedSubject.next(); // Notify
  }

  async deleteApp(appId: string): Promise<void> {
    await invoke("delete_app", { appId: appId });
    this.appsUpdatedSubject.next(); // Notify
  }

  async verifyAppInstalled(folderName: string): Promise<boolean> {
    return await invoke<boolean>("verify_app_installed", { folderName });
  }
}
