import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';

export type VoiceTonePreset = 'suave' | 'dulce' | 'profesional' | 'serena';

export type SoundEventType =
  | 'alert'
  | 'warning'
  | 'error'
  | 'delete'
  | 'success'
  | 'chat'
  | 'email'
  | 'new_mail_priority'
  | 'compose_send'
  | 'attach_upload'
  | 'attach_download'
  | 'seal_verified'
  | 'seal_failed'
  | 'workflow_approve'
  | 'workflow_reject'
  | 'sync_start'
  | 'validation_error';

export type SoundPresetId = 'crystal' | 'warm' | 'soft_bell' | 'minimal';

export interface SoundEventConfig {
  enabled: boolean;
  preset: SoundPresetId;
  customAudioDataUrl?: string;
  customFileName?: string;
}

export interface AudioSettings {
  voiceEnabled: boolean;
  voiceTone: VoiceTonePreset;
  voiceName: string;
  voiceRate: number;
  voicePitch: number;
  voiceVolume: number;
  soundsEnabled: boolean;
  masterVolume: number;
  events: Record<SoundEventType, SoundEventConfig>;
}

export interface VoiceToneMeta {
  id: VoiceTonePreset;
  label: string;
  description: string;
  rate: number;
  pitch: number;
}

export interface SoundEventMeta {
  id: SoundEventType;
  label: string;
  description: string;
  icon: string;
}

export const VOICE_TONE_PRESETS: VoiceToneMeta[] = [
  {
    id: 'suave',
    label: 'Suave Natural',
    description: 'Femenina, cálida y con prosodia fluida.',
    rate: 0.98,
    pitch: 1.03,
  },
  {
    id: 'dulce',
    label: 'Dulce y Amigable',
    description: 'Tono delicado, cercano y expresivo.',
    rate: 0.96,
    pitch: 1.06,
  },
  {
    id: 'profesional',
    label: 'Ejecutiva Clara',
    description: 'Firme, articulada y neutral.',
    rate: 1.01,
    pitch: 1.01,
  },
  {
    id: 'serena',
    label: 'Serena Pausada',
    description: 'Ritmo tranquilo ideal para lectura.',
    rate: 0.92,
    pitch: 0.99,
  },
];

export const SOUND_PRESET_OPTIONS: { id: SoundPresetId; label: string }[] = [
  { id: 'crystal', label: 'Cristal Suave' },
  { id: 'warm', label: 'Cálido Orgánico' },
  { id: 'soft_bell', label: 'Campana Sutil' },
  { id: 'minimal', label: 'Minimalista' },
];

export const SOUND_EVENT_METAS: SoundEventMeta[] = [
  { id: 'email', label: 'Correo entrante', description: 'Nuevo mensaje en el buzón seguro.', icon: 'fa-envelope' },
  { id: 'new_mail_priority', label: 'Correo prioritario', description: 'Workflow/action o remitente favorito.', icon: 'fa-envelope-open-text' },
  { id: 'compose_send', label: 'Envío de correo', description: 'Confirmación de envío.', icon: 'fa-paper-plane' },
  { id: 'attach_upload', label: 'Adjunto cargado', description: 'Carga de adjunto completada.', icon: 'fa-file-upload' },
  { id: 'attach_download', label: 'Adjunto descargado', description: 'Descarga de adjunto completada.', icon: 'fa-file-download' },
  { id: 'seal_verified', label: 'Sello verificado', description: 'Certificación/sello válido.', icon: 'fa-certificate' },
  { id: 'seal_failed', label: 'Sello fallido', description: 'Sello ausente o inválido.', icon: 'fa-shield-virus' },
  { id: 'workflow_approve', label: 'Workflow aprobado', description: 'Aprobación de flujo.', icon: 'fa-check-double' },
  { id: 'workflow_reject', label: 'Workflow rechazado', description: 'Rechazo de flujo.', icon: 'fa-ban' },
  { id: 'sync_start', label: 'Sincronización', description: 'Inicio/progreso de sync.', icon: 'fa-sync' },
  { id: 'success', label: 'Éxito / Completado', description: 'Operaciones exitosas y sincronización lista.', icon: 'fa-check-circle' },
  { id: 'validation_error', label: 'Error de validación', description: 'Bloqueo por validación/cabecera/amenaza.', icon: 'fa-exclamation-circle' },
  { id: 'alert', label: 'Alerta del Sistema', description: 'Avisos importantes y notificaciones prioritarias.', icon: 'fa-bell' },
  { id: 'warning', label: 'Advertencia (Warning)', description: 'Precauciones, validaciones o límites próximos.', icon: 'fa-exclamation-triangle' },
  { id: 'error', label: 'Error', description: 'Fallos de conexión, autenticación o proceso.', icon: 'fa-times-circle' },
  { id: 'delete', label: 'Borrar / Eliminar', description: 'Confirmación acústica al eliminar elementos.', icon: 'fa-trash-alt' },
  { id: 'chat', label: 'Mensajes de Texto', description: 'Mensajes entrantes y envíos en el chat.', icon: 'fa-comment-dots' },
];

const STORAGE_KEY = 'sdc_audio_settings';

interface ToneStep {
  freq: number;
  endFreq?: number;
  start: number;
  duration: number;
  type: OscillatorType;
  gain: number;
}

@Injectable({
  providedIn: 'root',
})
export class AudioService {
  private audioCtx: AudioContext | null = null;
  private readonly settingsSubject: BehaviorSubject<AudioSettings>;
  readonly settings$;

  constructor() {
    const initial = this.loadSettings();
    this.settingsSubject = new BehaviorSubject<AudioSettings>(initial);
    this.settings$ = this.settingsSubject.asObservable();
  }

  get settings(): AudioSettings {
    return this.settingsSubject.value;
  }

  private getDefaultSettings(): AudioSettings {
    return {
      voiceEnabled: true,
      voiceTone: 'suave',
      voiceName: '',
      voiceRate: 0.98,
      voicePitch: 1.03,
      voiceVolume: 0.95,
      soundsEnabled: true,
      masterVolume: 0.75,
      events: {
        alert: { enabled: true, preset: 'crystal' },
        warning: { enabled: true, preset: 'warm' },
        error: { enabled: true, preset: 'warm' },
        delete: { enabled: true, preset: 'minimal' },
        success: { enabled: true, preset: 'crystal' },
        chat: { enabled: true, preset: 'soft_bell' },
        email: { enabled: true, preset: 'soft_bell' },
        new_mail_priority: { enabled: true, preset: 'crystal' },
        compose_send: { enabled: true, preset: 'warm' },
        attach_upload: { enabled: true, preset: 'minimal' },
        attach_download: { enabled: true, preset: 'minimal' },
        seal_verified: { enabled: true, preset: 'crystal' },
        seal_failed: { enabled: true, preset: 'warm' },
        workflow_approve: { enabled: true, preset: 'crystal' },
        workflow_reject: { enabled: true, preset: 'warm' },
        sync_start: { enabled: true, preset: 'minimal' },
        validation_error: { enabled: true, preset: 'warm' },
      },
    };
  }

  private loadSettings(): AudioSettings {
    const defaults = this.getDefaultSettings();
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw) as Partial<AudioSettings>;
      const mergedEvents: Record<SoundEventType, SoundEventConfig> = { ...defaults.events };
      if (parsed.events) {
        (Object.keys(defaults.events) as SoundEventType[]).forEach((key) => {
          if (parsed.events && parsed.events[key]) {
            mergedEvents[key] = {
              ...defaults.events[key],
              ...parsed.events[key],
            };
          }
        });
      }
      return {
        ...defaults,
        ...parsed,
        events: mergedEvents,
      };
    } catch {
      return defaults;
    }
  }

  updateSettings(patch: Partial<AudioSettings>): void {
    const next: AudioSettings = {
      ...this.settings,
      ...patch,
      events: patch.events ? { ...this.settings.events, ...patch.events } : this.settings.events,
    };
    this.settingsSubject.next(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch (err) {
      console.warn('[AudioService] No se pudo guardar configuración de audio:', err);
    }
  }

  updateEventConfig(event: SoundEventType, patch: Partial<SoundEventConfig>): void {
    const current = this.settings.events[event];
    this.updateSettings({
      events: {
        ...this.settings.events,
        [event]: { ...current, ...patch },
      },
    });
  }

  applyVoiceTonePreset(presetId: VoiceTonePreset): void {
    const meta = VOICE_TONE_PRESETS.find((t) => t.id === presetId) || VOICE_TONE_PRESETS[0];
    this.updateSettings({
      voiceTone: meta.id,
      voiceRate: meta.rate,
      voicePitch: meta.pitch,
    });
  }

  resetDefaults(): void {
    const defaults = this.getDefaultSettings();
    this.settingsSubject.next(defaults);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(defaults));
    } catch {
      // ignore storage errors
    }
  }

  getAvailableSpanishVoices(): SpeechSynthesisVoice[] {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return [];
    const voices = window.speechSynthesis.getVoices();
    const spanish = voices.filter((v) => v.lang.toLowerCase().startsWith('es'));
    return spanish.length > 0 ? spanish : voices;
  }

  private pickBestFemaleVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | undefined {
    if (voices.length === 0) return undefined;

    if (this.settings.voiceName) {
      const exact = voices.find((v) => v.name === this.settings.voiceName);
      if (exact) return exact;
    }

    const spanish = voices.filter((v) => v.lang.toLowerCase().startsWith('es'));
    const pool = spanish.length > 0 ? spanish : voices;

    const maleKeywords = [
      'jorge',
      'diego',
      'carlos',
      'pablo',
      'raul',
      'juan',
      'alvaro',
      'enrique',
      'male',
      'hombre',
      'eddy',
      'reed',
      'rocko',
      'sandy',
      'grandpa',
    ];
    const femaleKeywords = [
      'natural',
      'neural',
      'online',
      'enhanced',
      'premium',
      'siri',
      'google español',
      'paulina',
      'monica',
      'dalia',
      'elvira',
      'ximena',
      'paloma',
      'sabina',
      'helena',
      'conchita',
      'penelope',
      'valentina',
      'camila',
      'isabela',
      'sofia',
      'lucia',
      'laura',
      'francisca',
      'female',
      'mujer',
    ];

    const scoreVoice = (v: SpeechSynthesisVoice): number => {
      const name = v.name.toLowerCase();
      if (maleKeywords.some((kw) => name.includes(kw))) return -100;
      let score = 0;
      if (name.includes('natural') || name.includes('neural') || name.includes('online')) score += 40;
      if (name.includes('enhanced') || name.includes('premium') || name.includes('siri')) score += 30;
      if (name.includes('google')) score += 20;
      if (femaleKeywords.some((kw) => name.includes(kw))) score += 15;
      if (v.localService) score += 2;
      return score;
    };

    return [...pool].sort((a, b) => scoreVoice(b) - scoreVoice(a))[0];
  }

  private softenSpeechText(raw: string): string {
    return raw
      .replace(/Sandra Desktop Container/gi, 'Sandra Desktop')
      .replace(/\s+/g, ' ')
      .trim();
  }

  speak(text: string, onEnd?: () => void): void {
    const cfg = this.settings;
    if (!cfg.voiceEnabled || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      if (onEnd) setTimeout(onEnd, 400);
      return;
    }

    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(this.softenSpeechText(text));
      utterance.lang = 'es-ES';
      utterance.rate = Math.min(1.3, Math.max(0.75, cfg.voiceRate));
      utterance.pitch = Math.min(1.25, Math.max(0.85, cfg.voicePitch));
      utterance.volume = Math.min(1.0, Math.max(0.0, cfg.voiceVolume));

      const assignAndSpeak = () => {
        const voices = window.speechSynthesis.getVoices();
        const chosen = this.pickBestFemaleVoice(voices);
        if (chosen) {
          utterance.voice = chosen;
          utterance.lang = chosen.lang || 'es-ES';
        }
        window.speechSynthesis.speak(utterance);
      };

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (onEnd) onEnd();
      };

      utterance.onend = finish;
      utterance.onerror = finish;

      if (window.speechSynthesis.getVoices().length > 0) {
        assignAndSpeak();
      } else {
        const prevHandler = window.speechSynthesis.onvoiceschanged;
        window.speechSynthesis.onvoiceschanged = (ev) => {
          if (typeof prevHandler === 'function') {
            prevHandler.call(window.speechSynthesis, ev);
          }
          assignAndSpeak();
        };
        setTimeout(() => {
          if (!settled && !window.speechSynthesis.speaking) {
            assignAndSpeak();
          }
        }, 250);
      }

      setTimeout(finish, 9000);
    } catch (err) {
      console.error('[AudioService] Error en síntesis de voz:', err);
      if (onEnd) setTimeout(onEnd, 400);
    }
  }

  private ambientNodes = new Map<string, { oscs: OscillatorNode[]; gain: GainNode }>();

  private getAudioContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    try {
      if (!this.audioCtx) {
        const Ctx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (Ctx) this.audioCtx = new Ctx();
      }
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
      return this.audioCtx;
    } catch {
      return null;
    }
  }

  startAmbient(id: string = 'mail-sync'): void {
    if (!this.settings.soundsEnabled) return;
    const ctx = this.getAudioContext(); if (!ctx) return;
    if (this.ambientNodes.has(id)) return;
    const osc = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine'; osc.frequency.setValueAtTime(65.41, ctx.currentTime);
    osc2.type = 'triangle'; osc2.frequency.setValueAtTime(130.81, ctx.currentTime);
    gain.gain.setValueAtTime(0, ctx.currentTime);
    gain.gain.linearRampToValueAtTime(0.015 * (this.settings.masterVolume ?? 0.75), ctx.currentTime + 1.5);
    osc.connect(gain); osc2.connect(gain); gain.connect(ctx.destination);
    osc.start(); osc2.start();
    this.ambientNodes.set(id, { oscs: [osc, osc2], gain });
  }

  stopAmbient(id: string = 'mail-sync'): void {
    const node = this.ambientNodes.get(id); if (!node) return;
    const ctx = this.getAudioContext();
    try {
      if (ctx) node.gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.8);
      setTimeout(() => { try { node.oscs.forEach(o => o.stop()); } catch {} }, 1000);
    } catch {}
    this.ambientNodes.delete(id);
  }

  playSound(event: SoundEventType, forcePreview = false): void {
    const cfg = this.settings;
    const evCfg = cfg.events[event];
    if (!forcePreview && (!cfg.soundsEnabled || !evCfg?.enabled)) return;

    const volume = Math.min(1, Math.max(0.05, cfg.masterVolume));

    if (evCfg?.customAudioDataUrl) {
      try {
        const audio = new Audio(evCfg.customAudioDataUrl);
        audio.volume = volume;
        audio.play().catch(() => {
          this.playSynthesized(event, evCfg.preset, volume);
        });
        return;
      } catch {
        // fallback to synthesized
      }
    }

    this.playSynthesized(event, evCfg?.preset || 'crystal', volume);
  }

  private playSynthesized(event: SoundEventType, preset: SoundPresetId, volume: number): void {
    const ctx = this.getAudioContext();
    if (!ctx) return;
    this.scheduleSoundPattern(ctx, ctx.destination, event, preset, volume, ctx.currentTime);
  }

  private getPattern(event: SoundEventType, preset: SoundPresetId): ToneStep[] {
    const pitchShift =
      preset === 'crystal' ? 1.0 : preset === 'warm' ? 0.88 : preset === 'soft_bell' ? 1.08 : 0.95;
    const wave: OscillatorType =
      preset === 'warm' ? 'triangle' : 'sine';

    const scale = (freq: number) => Math.round(freq * pitchShift * 100) / 100;

    switch (event) {
      case 'alert':
        return [
          { freq: scale(587.33), start: 0.0, duration: 0.16, type: wave, gain: 0.22 },
          { freq: scale(880.0), start: 0.14, duration: 0.28, type: 'sine', gain: 0.24 },
        ];
      case 'warning':
        return [
          { freq: scale(440.0), start: 0.0, duration: 0.16, type: 'triangle', gain: 0.2 },
          { freq: scale(392.0), start: 0.17, duration: 0.24, type: 'triangle', gain: 0.18 },
        ];
      case 'error':
        return [
          { freq: scale(329.63), start: 0.0, duration: 0.18, type: 'triangle', gain: 0.2 },
          { freq: scale(261.63), start: 0.15, duration: 0.3, type: 'sine', gain: 0.22 },
        ];
      case 'delete':
        return [
          {
            freq: scale(520),
            endFreq: scale(190),
            start: 0.0,
            duration: 0.18,
            type: 'sine',
            gain: 0.2,
          },
        ];
      case 'success':
        return [
          { freq: scale(523.25), start: 0.0, duration: 0.14, type: wave, gain: 0.18 },
          { freq: scale(659.25), start: 0.09, duration: 0.16, type: wave, gain: 0.19 },
          { freq: scale(783.99), start: 0.18, duration: 0.26, type: 'sine', gain: 0.2 },
          { freq: scale(1046.5), start: 0.27, duration: 0.34, type: 'sine', gain: 0.16 },
        ];
      case 'chat':
        return [
          { freq: scale(698.46), start: 0.0, duration: 0.1, type: 'sine', gain: 0.16 },
          { freq: scale(932.33), start: 0.07, duration: 0.16, type: 'sine', gain: 0.14 },
        ];
      case 'email':
        return [
          { freq: scale(659.25), start: 0.0, duration: 0.14, type: wave, gain: 0.18 },
          { freq: scale(830.61), start: 0.12, duration: 0.16, type: 'sine', gain: 0.19 },
          { freq: scale(987.77), start: 0.24, duration: 0.28, type: 'sine', gain: 0.16 },
        ];
      case 'new_mail_priority':
        return [
          { freq: scale(659.25), start: 0.0, duration: 0.12, type: 'sine', gain: 0.20 },
          { freq: scale(987.77), start: 0.10, duration: 0.18, type: 'sine', gain: 0.22 },
          { freq: scale(1318.5), start: 0.24, duration: 0.28, type: 'sine', gain: 0.16 },
        ];
      case 'compose_send':
        return [
          { freq: scale(880), endFreq: scale(220), start: 0.0, duration: 0.22, type: 'sine', gain: 0.16 },
          { freq: scale(1174.66), start: 0.12, duration: 0.18, type: 'triangle', gain: 0.10 },
        ];
      case 'attach_upload':
        return [
          { freq: scale(440), start: 0.0, duration: 0.08, type: 'sine', gain: 0.14 },
          { freq: scale(660), start: 0.07, duration: 0.12, type: 'sine', gain: 0.14 },
        ];
      case 'attach_download':
        return [
          { freq: scale(660), start: 0.0, duration: 0.08, type: 'sine', gain: 0.14 },
          { freq: scale(440), start: 0.07, duration: 0.12, type: 'sine', gain: 0.14 },
        ];
      case 'seal_verified':
        return [
          { freq: scale(1046.5), start: 0.0, duration: 0.12, type: 'sine', gain: 0.16 },
          { freq: scale(1318.5), start: 0.08, duration: 0.22, type: 'sine', gain: 0.14 },
        ];
      case 'seal_failed':
        return [
          { freq: scale(110), start: 0.0, duration: 0.25, type: 'triangle', gain: 0.18 },
          { freq: scale(98), start: 0.10, duration: 0.25, type: 'triangle', gain: 0.14 },
        ];
      case 'workflow_approve':
        return [
          { freq: scale(523.25), start: 0.0, duration: 0.12, type: 'sine', gain: 0.16 },
          { freq: scale(659.25), start: 0.08, duration: 0.12, type: 'sine', gain: 0.16 },
          { freq: scale(783.99), start: 0.16, duration: 0.22, type: 'sine', gain: 0.18 },
        ];
      case 'workflow_reject':
        return [
          { freq: scale(392), start: 0.0, duration: 0.16, type: 'triangle', gain: 0.18 },
          { freq: scale(349.23), start: 0.14, duration: 0.24, type: 'triangle', gain: 0.16 },
        ];
      case 'sync_start':
        return [
          { freq: scale(392), start: 0.0, duration: 0.18, type: 'sine', gain: 0.10 },
        ];
      case 'validation_error':
        return [
          { freq: scale(220), start: 0.0, duration: 0.09, type: 'triangle', gain: 0.2 },
          { freq: scale(196), start: 0.12, duration: 0.18, type: 'triangle', gain: 0.18 },
        ];
    }
    return this.getPattern('alert', preset);
  }

  private scheduleSoundPattern(
    ctx: BaseAudioContext,
    destination: AudioNode,
    event: SoundEventType,
    preset: SoundPresetId,
    volume: number,
    baseTime: number
  ): number {
    const steps = this.getPattern(event, preset);
    let maxEnd = 0.4;

    for (const step of steps) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = baseTime + step.start;
      const end = start + step.duration;
      if (step.start + step.duration > maxEnd) {
        maxEnd = step.start + step.duration;
      }

      osc.type = step.type;
      osc.frequency.setValueAtTime(step.freq, start);
      if (step.endFreq) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(40, step.endFreq), end);
      }

      const peak = Math.max(0.01, step.gain * volume);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(peak, start + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, end);

      osc.connect(gain);
      gain.connect(destination);

      osc.start(start);
      osc.stop(end + 0.02);
    }

    return maxEnd + 0.08;
  }

  async downloadSoundWav(event: SoundEventType): Promise<void> {
    const evCfg = this.settings.events[event];
    if (evCfg?.customAudioDataUrl) {
      const link = document.createElement('a');
      link.href = evCfg.customAudioDataUrl;
      link.download = evCfg.customFileName || `sandra-${event}.wav`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      return;
    }

    const preset = evCfg?.preset || 'crystal';
    const sampleRate = 44100;
    const steps = this.getPattern(event, preset);
    const totalDuration =
      Math.max(...steps.map((s) => s.start + s.duration), 0.35) + 0.12;
    const frameCount = Math.ceil(sampleRate * totalDuration);

    const offline = new OfflineAudioContext(1, frameCount, sampleRate);
    this.scheduleSoundPattern(offline, offline.destination, event, preset, 0.9, 0);
    const rendered = await offline.startRendering();
    const wavBlob = this.encodeWav(rendered);

    const url = URL.createObjectURL(wavBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `sandra-${event}-${preset}.wav`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async downloadAllSounds(): Promise<void> {
    const events: SoundEventType[] = [
      'alert',
      'warning',
      'error',
      'delete',
      'success',
      'chat',
      'email',
    ];
    for (const ev of events) {
      await this.downloadSoundWav(ev);
      await new Promise((r) => setTimeout(r, 180));
    }
  }

  async setCustomSound(event: SoundEventType, file: File): Promise<void> {
    if (file.size > 1_500_000) {
      throw new Error('El archivo de audio supera el límite de 1.5 MB.');
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('No se pudo leer el archivo de audio.'));
      reader.readAsDataURL(file);
    });
    this.updateEventConfig(event, {
      customAudioDataUrl: dataUrl,
      customFileName: file.name,
      enabled: true,
    });
  }

  clearCustomSound(event: SoundEventType): void {
    this.updateEventConfig(event, {
      customAudioDataUrl: undefined,
      customFileName: undefined,
    });
  }

  private encodeWav(buffer: AudioBuffer): Blob {
    const samples = buffer.getChannelData(0);
    const dataLength = samples.length * 2;
    const ab = new ArrayBuffer(44 + dataLength);
    const view = new DataView(ab);

    const writeStr = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataLength, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, buffer.sampleRate, true);
    view.setUint32(28, buffer.sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataLength, true);

    let offset = 44;
    for (let i = 0; i < samples.length; i++) {
      const clamped = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
      offset += 2;
    }

    return new Blob([ab], { type: 'audio/wav' });
  }
}
