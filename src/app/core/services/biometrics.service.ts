import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import * as faceapi from '@vladmandic/face-api';

export interface BiometricProfile {
  user_login: string;
  connection_id?: number | null;
  connection_hash?: string | null;
  ip_address?: string | null;
  port?: number | null;
  is_face_enabled: boolean;
  clean_photo_path?: string;
  clean_photo_base64?: string;
  created_at: string;
  updated_at: string;
}

export interface BiometricCredentials {
  username: string;
  password: string;
}

export interface FaceTemplateData {
  vectors: number[][];
  version: number;
}

export type FacePose = 'center' | 'left' | 'right' | 'up' | 'down' | 'unknown';

export interface FaceScanResult {
  detected: boolean;
  score: number;
  vector: number[];
  cleanPhotoBase64?: string;
  message?: string;
  pose?: FacePose;
  yawOffset?: number;
  pitchOffset?: number;
  box?: { x: number; y: number; width: number; height: number };
}

// Precomputed 256-entry table mapping 8-bit LBP values to 59 uniform pattern bins
const LBP_UNIFORM_TABLE: number[] = (() => {
  const table = new Array(256).fill(58); // 58 is the non-uniform bin
  let uniformBin = 0;
  for (let val = 0; val < 256; val++) {
    let transitions = 0;
    for (let i = 0; i < 8; i++) {
      const bitCurrent = (val >> i) & 1;
      const bitNext = (val >> ((i + 1) % 8)) & 1;
      if (bitCurrent !== bitNext) transitions++;
    }
    if (transitions <= 2) {
      table[val] = uniformBin++;
    }
  }
  return table;
})();

@Injectable({
  providedIn: 'root'
})
export class BiometricsService {
  private activeStream: MediaStream | null = null;
  private modelsLoaded = false;
  private modelLoadPromise: Promise<void> | null = null;

  constructor() {}

  /**
   * Carga los modelos de redes neuronales profundas locales (TinyFaceDetector, 68 Landmarks y FaceNet)
   * 100% offline, ejecutados localmente en Tauri mediante WebAssembly / WebGL
   */
  async loadModels(): Promise<void> {
    if (this.modelsLoaded) return;
    if (this.modelLoadPromise) return this.modelLoadPromise;

    this.modelLoadPromise = (async () => {
      const candidatePaths = ['/assets/models', 'assets/models', './assets/models'];
      for (const p of candidatePaths) {
        try {
          await Promise.all([
            faceapi.nets.tinyFaceDetector.load(p),
            faceapi.nets.faceLandmark68TinyNet.load(p),
            faceapi.nets.faceRecognitionNet.load(p)
          ]);
          this.modelsLoaded = true;
          console.log('[BiometricsService] Modelos Face ID cargados correctamente desde:', p);
          return;
        } catch (e) {
          console.warn(`[BiometricsService] Falló carga de modelos desde ${p}:`, e);
        }
      }
      throw new Error('No se pudieron cargar los modelos de Face ID locales');
    })();

    return this.modelLoadPromise;
  }

  /**
   * Inicia la cámara web local y precarga los modelos de inteligencia artificial
   */
  async startCamera(videoElement: HTMLVideoElement): Promise<MediaStream> {
    this.stopCamera();
    try {
      const modelPromise = this.loadModels().catch((e) => console.warn('Error precargando modelos:', e));

      const constraints: MediaStreamConstraints = {
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          facingMode: 'user'
        },
        audio: false
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.activeStream = stream;
      videoElement.srcObject = stream;
      await videoElement.play();

      await modelPromise;
      return stream;
    } catch (err: any) {
      console.error('Error al acceder a la cámara:', err);
      throw new Error(
        err.name === 'NotAllowedError'
          ? 'Permiso de cámara denegado. Habilite el acceso a la cámara en su sistema.'
          : 'No se pudo inicializar la cámara web.'
      );
    }
  }

  /**
   * Detiene la cámara web liberando los recursos del hardware
   */
  stopCamera(): void {
    if (this.activeStream) {
      this.activeStream.getTracks().forEach((track) => track.stop());
      this.activeStream = null;
    }
  }

  /**
   * Extrae el descriptor facial profundo de 128 dimensiones mediante TinyFaceDetector + 68 Landmarks + FaceNet.
   * Totalmente inmune a paredes de fondo, ropa, cadenas, lentes y variaciones de luz.
   */
  async extractFaceDescriptor(video: HTMLVideoElement, captureCleanPhoto: boolean = false): Promise<FaceScanResult> {
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
      return { detected: false, score: 0, vector: [] };
    }

    if (!this.modelsLoaded) {
      await this.loadModels();
    }

    try {
      // Score threshold de 0.65 e inputSize de 416 para detección precisa sin disparos espurios por manos
      const options = new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.65 });
      const detection = await faceapi.detectSingleFace(video, options)
        .withFaceLandmarks(true)
        .withFaceDescriptor();

      if (!detection) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: 'Encuadre su rostro dentro del óvalo'
        };
      }

      const boxObj = {
        x: detection.detection.box.x,
        y: detection.detection.box.y,
        width: detection.detection.box.width,
        height: detection.detection.box.height
      };

      // 1. Verificación de tamaño mínimo del rostro (previene falsos positivos en dedos, manos u objetos distantes)
      if (boxObj.width < 90 || boxObj.height < 90) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: 'Acérquese más a la cámara'
        };
      }

      // 2. Proporción de aspecto de la caja delimitadora (la cabeza humana frontal/semi-lateral es ovalada)
      const boxRatio = boxObj.width / Math.max(1, boxObj.height);
      if (boxRatio < 0.60 || boxRatio > 1.35) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: 'Rostro no alineado o parcialmente fuera de cuadro'
        };
      }

      // 3. Validación anatómica de puntos de referencia 3D (Anti-Oclusión y Anti-Manos)
      const landmarks = detection.landmarks;
      const nose = landmarks.positions[30];
      const leftEye = landmarks.getLeftEye();
      const rightEye = landmarks.getRightEye();
      const mouth = landmarks.getMouth();

      let eyeLX = 0, eyeLY = 0;
      for (const pt of leftEye) { eyeLX += pt.x; eyeLY += pt.y; }
      eyeLX /= leftEye.length; eyeLY /= leftEye.length;

      let eyeRX = 0, eyeRY = 0;
      for (const pt of rightEye) { eyeRX += pt.x; eyeRY += pt.y; }
      eyeRX /= rightEye.length; eyeRY /= rightEye.length;

      const eyeDist = Math.hypot(eyeRX - eyeLX, eyeRY - eyeLY);
      const eyeMidX = (eyeLX + eyeRX) / 2;
      const eyeMidY = (eyeLY + eyeRY) / 2;

      let mouthX = 0, mouthY = 0;
      for (const pt of mouth) { mouthX += pt.x; mouthY += pt.y; }
      mouthX /= mouth.length; mouthY /= mouth.length;

      // Distancia entre ojos debe ser anatómicamente válida
      if (eyeDist < 30) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: 'Rostro muy distante para escaneo biométrico'
        };
      }

      // Distancia ojos a boca vs distancia interpupilar
      const eyeToMouthDist = Math.hypot(mouthX - eyeMidX, mouthY - eyeMidY);
      const eyeMouthRatio = eyeToMouthDist / Math.max(1, eyeDist);

      // En un rostro humano despejado, la relación de la distancia ojo-boca con la interpupilar
      // se sitúa entre 0.68 y 1.70. Si una mano u objeto cruza la cara, los landmarks colapsan.
      if (eyeMouthRatio < 0.68 || eyeMouthRatio > 1.75) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: 'Rostro parcialmente obstruido. Retire manos u objetos.'
        };
      }

      // La punta de la nariz debe encontrarse verticalmente entre los ojos y la boca
      if (nose.y <= eyeMidY || nose.y >= mouthY) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: 'Facciones cubiertas o no identificadas'
        };
      }

      // 4. Verificación de integridad del vector descriptor
      const descriptorVector = Array.from(detection.descriptor);
      if (descriptorVector.length !== 128) {
        return { detected: false, score: 0, vector: [] };
      }

      // Comprobar que el descriptor tenga varianza adecuada (evita descriptores colapsados hacia la media por oclusión)
      let sum = 0;
      for (let i = 0; i < 128; i++) sum += descriptorVector[i];
      const mean = sum / 128;
      let variance = 0;
      for (let i = 0; i < 128; i++) {
        const diff = descriptorVector[i] - mean;
        variance += diff * diff;
      }
      variance /= 128;

      if (variance < 0.002) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: 'Calidad de imagen insuficiente'
        };
      }

      // Desplazamiento horizontal relativo de la nariz (Yaw)
      const yawOffset = (nose.x - eyeMidX) / Math.max(10, eyeDist * 0.45);
      // Desplazamiento vertical de la nariz (Pitch)
      const pitchOffset = (nose.y - eyeMidY) / Math.max(10, eyeDist * 0.70) - 0.70;

      let pose: FacePose = 'center';
      if (yawOffset < -0.25) {
        pose = 'left';
      } else if (yawOffset > 0.25) {
        pose = 'right';
      } else if (pitchOffset < -0.20) {
        pose = 'up';
      } else if (pitchOffset > 0.25) {
        pose = 'down';
      } else {
        pose = 'center';
      }

      let cleanPhotoBase64: string | undefined = undefined;
      if (captureCleanPhoto) {
        cleanPhotoBase64 = this.captureCleanPortrait(video, boxObj);
      }

      return {
        detected: true,
        score: Math.round(detection.detection.score * 100),
        vector: descriptorVector,
        cleanPhotoBase64,
        pose,
        yawOffset,
        pitchOffset,
        box: boxObj,
        message: 'Rostro enfocado correctamente'
      };
    } catch (err) {
      console.error('[BiometricsService] Error en detección neuronal:', err);
      return { detected: false, score: 0, vector: [] };
    }
  }

  /**
   * Sintetiza y reproduce un mensaje de voz femenina (TTS) de bienvenida refinada y natural
   */
  speakWelcome(text: string = 'Bienvenidos a la Plataforma de Sandra Desktop Container, estamos para servirle.', onEnd?: () => void): void {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      if (onEnd) setTimeout(onEnd, 1000);
      return;
    }

    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'es-ES';
      utterance.rate = 0.93; // Ritmo pausado, profesional y claro
      utterance.pitch = 1.14; // Tono femenino cálido y agradable
      utterance.volume = 1.0;

      const pickVoice = () => {
        const voices = window.speechSynthesis.getVoices();
        if (voices.length > 0) {
          const spanishVoices = voices.filter(
            (v) => v.lang.toLowerCase().startsWith('es') || v.lang.includes('ES') || v.lang.includes('MX')
          );

          const femaleKeywords = [
            'monica',
            'paulina',
            'francisca',
            'helena',
            'sabina',
            'paloma',
            'laura',
            'sofia',
            'lucia',
            'female',
            'mujer',
            'google español',
            'microsoft helena',
            'microsoft sabina'
          ];
          const preferredFemaleVoice =
            spanishVoices.find((v) =>
              femaleKeywords.some((kw) => v.name.toLowerCase().includes(kw))
            ) || spanishVoices[0] || voices[0];

          if (preferredFemaleVoice) {
            utterance.voice = preferredFemaleVoice;
          }
        }
      };

      pickVoice();
      if (window.speechSynthesis.onvoiceschanged !== undefined) {
        window.speechSynthesis.onvoiceschanged = pickVoice;
      }

      let finished = false;
      const handleFinish = () => {
        if (!finished) {
          finished = true;
          if (onEnd) onEnd();
        }
      };

      utterance.onend = handleFinish;
      utterance.onerror = (e) => {
        console.warn('[BiometricsService] Error en síntesis de voz:', e);
        handleFinish();
      };

      // Temporizador de seguridad
      setTimeout(handleFinish, 4500);

      window.speechSynthesis.speak(utterance);
    } catch (err) {
      console.error('[BiometricsService] Excepción en speakWelcome:', err);
      if (onEnd) setTimeout(onEnd, 1000);
    }
  }

  /**
   * Genera una fotografía limpia de retrato en formato 512x512 centrada en el rostro del usuario (tipo Pasaporte / Face ID)
   * Aisla completamente el rostro suprimiendo el torso, cadenas, ropa y el fondo de la habitación.
   */
  captureCleanPortrait(video: HTMLVideoElement, box?: { x: number; y: number; width: number; height: number }): string {
    const portraitCanvas = document.createElement('canvas');
    portraitCanvas.width = 512;
    portraitCanvas.height = 512;
    const pCtx = portraitCanvas.getContext('2d');
    if (!pCtx) return '';

    const vw = video.videoWidth;
    const vh = video.videoHeight;

    if (box && box.width > 20) {
      // Recorte ajustado al rostro con margen del 40% (muestra absoluta sin torso ni fondo)
      const centerX = box.x + box.width / 2;
      const centerY = box.y + box.height / 2;
      const faceSize = Math.max(box.width, box.height);
      const cropSize = faceSize * 1.55;

      const cropX = Math.max(0, Math.min(vw - cropSize, centerX - cropSize / 2));
      const cropY = Math.max(0, Math.min(vh - cropSize, centerY - cropSize * 0.52));
      const actualW = Math.min(cropSize, vw - cropX);
      const actualH = Math.min(cropSize, vh - cropY);
      const finalSide = Math.min(actualW, actualH);

      pCtx.drawImage(video, cropX, cropY, finalSide, finalSide, 0, 0, 512, 512);
    } else {
      const cropSize = Math.min(vw, vh);
      const startX = (vw - cropSize) / 2;
      const startY = Math.max(0, (vh - cropSize) / 3);
      pCtx.drawImage(video, startX, startY, cropSize, cropSize, 0, 0, 512, 512);
    }

    return portraitCanvas.toDataURL('image/jpeg', 0.95);
  }

  // --- Comandos Tauri Backend ---

  /**
   * Guarda el perfil biométrico asociado a una conexión y sella las credenciales en el Búnker SQLite
   */
  async saveBiometricVault(
    userLogin: string,
    password: string,
    faceTemplate: FaceTemplateData,
    cleanPhotoBase64: string,
    connectionId?: number | null,
    connectionHash?: string | null,
    ipAddress?: string | null,
    port?: number | null
  ): Promise<BiometricProfile> {
    return await invoke<BiometricProfile>('save_biometric_vault', {
      userLogin,
      password,
      faceTemplate: JSON.stringify(faceTemplate),
      cleanPhotoBase64,
      connectionId: connectionId || null,
      connectionHash: connectionHash || null,
      ipAddress: ipAddress || null,
      port: port ? Number(port) : null
    });
  }

  /**
   * Obtiene el perfil biométrico de un usuario para una conexión específica
   */
  async getBiometricProfile(
    userLogin: string,
    connectionId?: number | null,
    connectionHash?: string | null
  ): Promise<BiometricProfile | null> {
    try {
      return await invoke<BiometricProfile | null>('get_biometric_profile', {
        userLogin,
        connectionId: connectionId || null,
        connectionHash: connectionHash || null
      });
    } catch (e) {
      console.error('Error al obtener perfil biométrico:', e);
      return null;
    }
  }

  /**
   * Verifica la muestra actual del rostro contra el Búnker SQLite para una conexión y retorna credenciales si coincide
   */
  async verifyAndUnlockVault(
    userLogin: string,
    probeTemplate: FaceTemplateData,
    connectionId?: number | null
  ): Promise<BiometricCredentials> {
    return await invoke<BiometricCredentials>('verify_and_unlock_vault', {
      userLogin,
      probeTemplate: JSON.stringify(probeTemplate),
      connectionId: connectionId || null
    });
  }

  /**
   * Activa o desactiva la autenticación biométrica
   */
  async toggleBiometricEnabled(
    userLogin: string,
    enabled: boolean,
    connectionId?: number | null
  ): Promise<boolean> {
    return await invoke<boolean>('toggle_biometric_enabled', {
      userLogin,
      enabled,
      connectionId: connectionId || null
    });
  }

  /**
   * Elimina el perfil biométrico y la foto limpia
   */
  async deleteBiometricProfile(
    userLogin: string,
    connectionId?: number | null
  ): Promise<boolean> {
    return await invoke<boolean>('delete_biometric_profile', {
      userLogin,
      connectionId: connectionId || null
    });
  }

  /**
   * Obtiene la lista de todos los perfiles biométricos registrados
   */
  async getAllBiometricProfiles(): Promise<BiometricProfile[]> {
    try {
      return await invoke<BiometricProfile[]>('get_all_biometric_profiles');
    } catch (e) {
      console.error('Error al obtener lista de perfiles biométricos:', e);
      return [];
    }
  }

  /**
   * Obtiene la foto limpia guardada en base64
   */
  async getBiometricCleanPhoto(
    userLogin: string,
    connectionId?: number | null
  ): Promise<string | null> {
    try {
      return await invoke<string | null>('get_biometric_clean_photo', {
        userLogin,
        connectionId: connectionId || null
      });
    } catch (e) {
      console.error('Error al obtener foto limpia:', e);
      return null;
    }
  }
}
