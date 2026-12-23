import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { UtilsService } from './utils.service';
import { ISandraJwtPayload } from '../models/security.model';

export type ProjectEnvType = 'dev' | 'qa' | 'pro';

export interface ProjectEnvPatterns {
  dev: string;
  qa: string;
  pro: string;
}

export interface ProjectAccessRule {
  id: string;
  sistema: string;
  appIds: string[];
  environments: ProjectEnvType[];
  enabled: boolean;
}

export interface ProjectProfileConfig {
  activeMode: ProjectEnvType | 'auto';
  patterns: ProjectEnvPatterns;
  rules: ProjectAccessRule[];
}

export interface ProjectAccessEvaluation {
  allowed: boolean;
  effectiveMode: ProjectEnvType;
  matchedEnv: ProjectEnvType | null;
  matchedRule: ProjectAccessRule | null;
  login: string;
  sistema: string;
  userAppIds: string[];
}

const STORAGE_KEY = 'sdc_project_profile_rules';

@Injectable({
  providedIn: 'root',
})
export class ProjectProfileService {
  private readonly configSubject: BehaviorSubject<ProjectProfileConfig>;
  readonly config$;

  constructor(private utils: UtilsService) {
    this.configSubject = new BehaviorSubject<ProjectProfileConfig>(this.loadConfig());
    this.config$ = this.configSubject.asObservable();
  }

  get config(): ProjectProfileConfig {
    return this.configSubject.value;
  }

  private getDefaultConfig(): ProjectProfileConfig {
    return {
      activeMode: 'auto',
      patterns: {
        dev: '.dev.',
        qa: '.qa.',
        pro: '.pro.',
      },
      rules: [
        {
          id: 'default-all',
          sistema: '*',
          appIds: ['*'],
          environments: ['dev', 'qa'],
          enabled: true,
        },
      ],
    };
  }

  private loadConfig(): ProjectProfileConfig {
    const defaults = this.getDefaultConfig();
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw) as Partial<ProjectProfileConfig>;
      return {
        activeMode: parsed.activeMode ?? defaults.activeMode,
        patterns: {
          dev: parsed.patterns?.dev ?? defaults.patterns.dev,
          qa: parsed.patterns?.qa ?? defaults.patterns.qa,
          pro: parsed.patterns?.pro ?? defaults.patterns.pro,
        },
        rules: Array.isArray(parsed.rules) && parsed.rules.length > 0 ? parsed.rules : defaults.rules,
      };
    } catch {
      return defaults;
    }
  }

  private saveConfig(next: ProjectProfileConfig): void {
    this.configSubject.next(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch (err) {
      console.warn('[ProjectProfileService] No se pudo guardar configuración:', err);
    }
  }

  setActiveMode(mode: ProjectEnvType | 'auto'): void {
    this.saveConfig({
      ...this.config,
      activeMode: mode,
    });
  }

  updatePatterns(patterns: Partial<ProjectEnvPatterns>): void {
    this.saveConfig({
      ...this.config,
      patterns: { ...this.config.patterns, ...patterns },
    });
  }

  addRule(sistema: string, appIdsRaw: string, environments: ProjectEnvType[]): void {
    const appIds = appIdsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const rule: ProjectAccessRule = {
      id: `rule-${Date.now()}`,
      sistema: sistema.trim() || '*',
      appIds: appIds.length > 0 ? appIds : ['*'],
      environments: environments.length > 0 ? environments : ['dev', 'qa'],
      enabled: true,
    };
    this.saveConfig({
      ...this.config,
      rules: [...this.config.rules, rule],
    });
  }

  toggleRule(ruleId: string, enabled: boolean): void {
    this.saveConfig({
      ...this.config,
      rules: this.config.rules.map((r) => (r.id === ruleId ? { ...r, enabled } : r)),
    });
  }

  removeRule(ruleId: string): void {
    this.saveConfig({
      ...this.config,
      rules: this.config.rules.filter((r) => r.id !== ruleId),
    });
  }

  resetDefaults(): void {
    this.saveConfig(this.getDefaultConfig());
  }

  getActiveJwtToken(): string | null {
    try {
      const uiCfg = JSON.parse(localStorage.getItem('sdc_ui_config') || '{}');
      const varName = uiCfg?.access?.jwtVariableName || 'token';
      const storage = uiCfg?.access?.jwtStorage === 'sessionStorage' ? sessionStorage : localStorage;
      return (
        storage.getItem(varName) ||
        localStorage.getItem('token') ||
        sessionStorage.getItem('token') ||
        null
      );
    } catch {
      return localStorage.getItem('token') || sessionStorage.getItem('token') || null;
    }
  }

  private matchesPatternList(value: string, patternCsv: string): boolean {
    if (!value || !patternCsv) return false;
    const lowerVal = value.toLowerCase();
    return patternCsv
      .split(',')
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean)
      .some((p) => lowerVal.includes(p));
  }

  evaluateJwtAccess(token: string | null, fallbackUsername = ''): ProjectAccessEvaluation {
    let login = (fallbackUsername || '').trim().toLowerCase();
    let sistema = '';
    let userAppIds: string[] = [];

    if (token) {
      try {
        const payload: ISandraJwtPayload | null = this.utils.decodeJwt(token);
        const usuario = payload?.Usuario;
        if (usuario) {
          login = (usuario.usuario || fallbackUsername || '').trim().toLowerCase();
          sistema = (usuario.sistema || '').trim().toLowerCase();
          if (Array.isArray(usuario.Aplicacion)) {
            userAppIds = usuario.Aplicacion
              .map((a) => String(a?.id || '').trim())
              .filter(Boolean);
          }
        }
      } catch {
        // fallback to username only
      }
    }

    if (!token && !login) {
      const fallbackMode: ProjectEnvType =
        this.config.activeMode !== 'auto' ? this.config.activeMode : 'pro';
      return {
        allowed: false,
        effectiveMode: fallbackMode,
        matchedEnv: null,
        matchedRule: null,
        login,
        sistema,
        userAppIds,
      };
    }

    const { patterns, rules, activeMode } = this.config;
    let matchedEnv: ProjectEnvType | null = null;

    if (this.matchesPatternList(login, patterns.dev)) {
      matchedEnv = 'dev';
    } else if (this.matchesPatternList(login, patterns.qa)) {
      matchedEnv = 'qa';
    } else if (this.matchesPatternList(login, patterns.pro)) {
      matchedEnv = 'pro';
    }

    // El login determina el modo inicial; si el usuario selecciona un modo en Configuración, la plataforma se adapta a esa selección.
    const effectiveMode: ProjectEnvType =
      activeMode !== 'auto' ? activeMode : (matchedEnv || 'pro');

    // En producción no se ve Proyectos
    if (effectiveMode === 'pro') {
      return {
        allowed: false,
        effectiveMode,
        matchedEnv,
        matchedRule: null,
        login,
        sistema,
        userAppIds,
      };
    }

    const lowerUserApps = userAppIds.map((id) => id.toLowerCase());
    const matchedRule =
      rules.find((rule) => {
        if (!rule.enabled) return false;
        if (!rule.environments.includes(effectiveMode)) return false;

        const ruleSys = (rule.sistema || '*').trim().toLowerCase();
        const sysMatch = ruleSys === '*' || ruleSys === '' || ruleSys === sistema;
        if (!sysMatch) return false;

        const ruleApps = (rule.appIds || ['*']).map((id) => id.trim().toLowerCase()).filter(Boolean);
        if (ruleApps.length === 0 || ruleApps.includes('*')) return true;

        return ruleApps.some((reqId) => lowerUserApps.includes(reqId));
      }) || null;

    return {
      allowed: !!matchedRule,
      effectiveMode,
      matchedEnv,
      matchedRule,
      login,
      sistema,
      userAppIds,
    };
  }

  evaluateCurrentJwt(fallbackUsername = ''): ProjectAccessEvaluation {
    return this.evaluateJwtAccess(this.getActiveJwtToken(), fallbackUsername);
  }
}
