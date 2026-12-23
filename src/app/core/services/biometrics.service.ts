import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import * as faceapi from '@vladmandic/face-api';
import { AudioService } from './audio.service';

export interface BiometricProfile {
  user_login: string;
  connection_id?: number | null;
  connection_hash?: string | null;
  ip_address?: string | null;
  port?: number | null;
  is_face_enabled: boolean;
  template_version?: number;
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
  ear?: number;
  eyesClosed?: boolean;
  glareRatio?: number;
  lumaGrid?: Float32Array;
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
  private modelsWarmedUp = false;
  private modelLoadPromise: Promise<void> | null = null;

  // Opciones rápidas para rastreo en tiempo real (solo landmarks)
  private readonly fastDetectorOptions = new faceapi.TinyFaceDetectorOptions({
    inputSize: 224,
    scoreThreshold: 0.45
  });

  // Detector de alta precisión (SSD MobileNet v1) para extracción biométrica 128-D
  private readonly highAccuracyDetectorOptions = new faceapi.SsdMobilenetv1Options({
    minConfidence: 0.58
  });

  private readonly fallbackDetectorOptions = new faceapi.TinyFaceDetectorOptions({
    inputSize: 320,
    scoreThreshold: 0.50
  });

  private qualityCanvas: HTMLCanvasElement | null = null;

  constructor(private audioService: AudioService) {
    // Precarga asíncrona en segundo plano para evitar esperas en frío al abrir el login o configuración
    if (typeof window !== 'undefined') {
      setTimeout(() => {
        this.loadModels().catch(() => {});
      }, 600);
    }
  }

  /**
   * Carga los modelos de redes neuronales profundas locales (TinyFaceDetector, 68 Landmarks y FaceNet)
   * y pre-compila los shaders WebGL mediante una pasada de calentamiento en segundo plano.
   */
  async loadModels(): Promise<void> {
    if (this.modelsLoaded) return;
    if (this.modelLoadPromise) return this.modelLoadPromise;

    this.modelLoadPromise = (async () => {
      try {
        const tf = (faceapi as any).tf;
        if (tf) {
          if (typeof tf.getBackend === 'function' && tf.getBackend() !== 'webgl' && typeof tf.setBackend === 'function') {
            try {
              await tf.setBackend('webgl');
            } catch {
              // Fallback automático al backend disponible (wasm/cpu)
            }
          }
          if (typeof tf.ready === 'function') {
            await tf.ready();
          }
        }
      } catch {
        // Ignorar si tf ya está inicializado
      }

      const candidatePaths = ['/assets/models', 'assets/models', './assets/models'];
      let loaded = false;
      for (const p of candidatePaths) {
        try {
          await Promise.all([
            faceapi.nets.tinyFaceDetector.load(p),
            faceapi.nets.ssdMobilenetv1.load(p),
            faceapi.nets.faceLandmark68TinyNet.load(p),
            faceapi.nets.faceLandmark68Net.load(p),
            faceapi.nets.faceRecognitionNet.load(p)
          ]);
          this.modelsLoaded = true;
          loaded = true;
          break;
        } catch (e) {
          console.warn(`[BiometricsService] Falló carga de modelos desde ${p}:`, e);
        }
      }

      if (!loaded) {
        this.modelLoadPromise = null;
        throw new Error('No se pudieron cargar los modelos de Face ID locales');
      }

      // Pre-compilar shaders WebGL en segundo plano sin bloquear
      this.warmUpModels().catch(() => {});
    })();

    return this.modelLoadPromise;
  }

  private async warmUpModels(): Promise<void> {
    if (this.modelsWarmedUp || !this.modelsLoaded || typeof document === 'undefined') return;
    this.modelsWarmedUp = true;
    try {
      const dummy = document.createElement('canvas');
      dummy.width = 96;
      dummy.height = 96;
      const ctx = dummy.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#808080';
        ctx.fillRect(0, 0, 96, 96);
      }
      await faceapi
        .detectSingleFace(dummy, this.fastDetectorOptions)
        .withFaceLandmarks(false)
        .withFaceDescriptor();
    } catch {
      // Calentamiento best-effort
    }
  }

  /**
   * Inicia la cámara web local con resolución ágil y precarga los modelos en paralelo
   */
  async startCamera(videoElement: HTMLVideoElement): Promise<MediaStream> {
    this.stopCamera();
    try {
      const modelPromise = this.loadModels();

      const constraints: MediaStreamConstraints = {
        video: {
          width: { ideal: 480 },
          height: { ideal: 360 },
          frameRate: { ideal: 24, max: 30 },
          facingMode: 'user'
        },
        audio: false
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.activeStream = stream;
      videoElement.srcObject = stream;
      await videoElement.play();

      // Asegurar que el primer frame de video tenga dimensiones reales
      let waitTicks = 0;
      while ((videoElement.videoWidth === 0 || videoElement.videoHeight === 0) && waitTicks < 20) {
        await new Promise((r) => setTimeout(r, 30));
        waitTicks++;
      }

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
   * Valida proporciones anatómicas básicas y calcula la orientación 3D (Yaw/Pitch)
   * ajustada a la vista espejo de la cámara frontal.
   */
  private analyzeDetectionAndLandmarks(
    video: HTMLVideoElement,
    detectionBox: { x: number; y: number; width: number; height: number },
    score: number,
    landmarks: faceapi.FaceLandmarks68
  ): {
    valid: boolean;
    message: string;
    pose: FacePose;
    yawOffset: number;
    pitchOffset: number;
    ear: number;
    eyesClosed: boolean;
    boxObj: { x: number; y: number; width: number; height: number };
    numericScore: number;
  } {
    const vw = video.videoWidth || 480;
    const vh = video.videoHeight || 360;
    const boxObj = {
      x: detectionBox.x,
      y: detectionBox.y,
      width: detectionBox.width,
      height: detectionBox.height
    };

    const minFaceSide = Math.max(54, Math.min(vw, vh) * 0.16);
    if (boxObj.width < minFaceSide || boxObj.height < minFaceSide) {
      return {
        valid: false,
        message: 'Acérquese un poco más a la cámara',
        pose: 'unknown',
        yawOffset: 0,
        pitchOffset: 0,
        ear: 0.30,
        eyesClosed: false,
        boxObj,
        numericScore: 0
      };
    }

    const boxRatio = boxObj.width / Math.max(1, boxObj.height);
    if (boxRatio < 0.50 || boxRatio > 1.50) {
      return {
        valid: false,
        message: 'Centre su rostro dentro del óvalo',
        pose: 'unknown',
        yawOffset: 0,
        pitchOffset: 0,
        ear: 0.30,
        eyesClosed: false,
        boxObj,
        numericScore: 0
      };
    }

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

    const minEyeDist = Math.max(18, minFaceSide * 0.24);
    if (eyeDist < minEyeDist) {
      return {
        valid: false,
        message: 'Acérquese un poco más para el escaneo',
        pose: 'unknown',
        yawOffset: 0,
        pitchOffset: 0,
        ear: 0.30,
        eyesClosed: false,
        boxObj,
        numericScore: 0
      };
    }

    const eyeToMouthDist = Math.hypot(mouthX - eyeMidX, mouthY - eyeMidY);
    const eyeMouthRatio = eyeToMouthDist / Math.max(1, eyeDist);

    if (eyeMouthRatio < 0.48 || eyeMouthRatio > 2.05) {
      return {
        valid: false,
        message: 'Rostro parcialmente cubierto. Retire objetos.',
        pose: 'unknown',
        yawOffset: 0,
        pitchOffset: 0,
        ear: 0.30,
        eyesClosed: false,
        boxObj,
        numericScore: 0
      };
    }

    if (nose.y <= eyeMidY - 4 || nose.y >= mouthY + 4) {
      return {
        valid: false,
        message: 'Mantenga el rostro despejado frente a la cámara',
        pose: 'unknown',
        yawOffset: 0,
        pitchOffset: 0,
        ear: 0.30,
        eyesClosed: false,
        boxObj,
        numericScore: 0
      };
    }

    const ear = this.computeEyeAspectRatio(leftEye, rightEye);
    const eyesClosed = ear < 0.22;

    // Ajuste de espejo (el video usa scaleX(-1)):
    // Cuando el usuario gira hacia SU izquierda, nose.x aumenta en el sensor crudo -> yawOffset negativo = 'left'
    const yawOffset = -(nose.x - eyeMidX) / Math.max(10, eyeDist * 0.50);

    // Relación vertical invariante a escala de la nariz respecto al segmento ojos-boca y distancia interpupilar
    const noseMouthRatio = (nose.y - eyeMidY) / Math.max(10, mouthY - eyeMidY);
    const noseEyeRatio = (nose.y - eyeMidY) / Math.max(10, eyeDist);
    const pitchOffset = noseMouthRatio - 0.57;

    let pose: FacePose = 'center';
    if (yawOffset < -0.17) {
      pose = 'left';
    } else if (yawOffset > 0.17) {
      pose = 'right';
    } else if (noseMouthRatio < 0.48 || noseEyeRatio < 0.48) {
      pose = 'up';
    } else if (noseMouthRatio > 0.74 || noseEyeRatio > 0.86) {
      pose = 'down';
    } else {
      pose = 'center';
    }

    return {
      valid: true,
      message: 'Rostro enfocado correctamente',
      pose,
      yawOffset,
      pitchOffset,
      ear,
      eyesClosed,
      boxObj,
      numericScore: Math.round(score * 100)
    };
  }

  /**
   * Calcula el Eye Aspect Ratio (EAR) promedio de ambos ojos para detección de parpadeo (vida activa).
   */
  private computeEyeAspectRatio(
    leftEye: faceapi.Point[],
    rightEye: faceapi.Point[]
  ): number {
    const singleEar = (pts: faceapi.Point[]): number => {
      if (!pts || pts.length < 6) return 0.30;
      const v1 = Math.hypot(pts[1].x - pts[5].x, pts[1].y - pts[5].y);
      const v2 = Math.hypot(pts[2].x - pts[4].x, pts[2].y - pts[4].y);
      const h = Math.hypot(pts[0].x - pts[3].x, pts[0].y - pts[3].y);
      return (v1 + v2) / Math.max(1e-5, 2.0 * h);
    };
    return (singleEar(leftEye) + singleEar(rightEye)) / 2.0;
  }

  /**
   * Rastreo ultra-rápido (~12-20ms) de encuadre y postura facial SIN ejecutar ResNet-34 (128-D).
   * Ideal para vista previa fluida y guía de ángulos en tiempo real.
   */
  async detectFacePoseOnly(video: HTMLVideoElement): Promise<FaceScanResult> {
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
      return { detected: false, score: 0, vector: [] };
    }

    if (!this.modelsLoaded) {
      await this.loadModels();
    }

    try {
      const detection = await faceapi
        .detectSingleFace(video, this.fastDetectorOptions)
        .withFaceLandmarks(true);

      if (!detection) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: 'Encuadre su rostro dentro del óvalo'
        };
      }

      const analysis = this.analyzeDetectionAndLandmarks(
        video,
        detection.detection.box,
        detection.detection.score,
        detection.landmarks
      );

      if (!analysis.valid) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: analysis.message
        };
      }

      return {
        detected: true,
        score: analysis.numericScore,
        vector: [],
        pose: analysis.pose,
        yawOffset: analysis.yawOffset,
        pitchOffset: analysis.pitchOffset,
        ear: analysis.ear,
        eyesClosed: analysis.eyesClosed,
        box: analysis.boxObj,
        message: analysis.message
      };
    } catch (err) {
      console.error('[BiometricsService] Error en rastreo rápido:', err);
      return { detected: false, score: 0, vector: [] };
    }
  }

  /**
   * Evalúa la calidad óptica (iluminación, contraste y nitidez) de la región del rostro
   * para rechazar tomas oscuras, desenfocadas o con obstrucciones.
   */
  private evaluateFrameQuality(
    video: HTMLVideoElement,
    box: { x: number; y: number; width: number; height: number }
  ): { ok: boolean; reason?: string; glareRatio: number; lumaGrid?: Float32Array } {
    if (typeof document === 'undefined' || video.videoWidth === 0 || video.videoHeight === 0) {
      return { ok: true, glareRatio: 0 };
    }

    if (!this.qualityCanvas) {
      this.qualityCanvas = document.createElement('canvas');
      this.qualityCanvas.width = 64;
      this.qualityCanvas.height = 64;
    }

    const ctx = this.qualityCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { ok: true, glareRatio: 0 };

    const sx = Math.max(0, box.x);
    const sy = Math.max(0, box.y);
    const sw = Math.min(video.videoWidth - sx, box.width);
    const sh = Math.min(video.videoHeight - sy, box.height);
    if (sw < 20 || sh < 20) {
      return { ok: false, reason: 'Acérquese más a la cámara', glareRatio: 0 };
    }

    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, 64, 64);
    const imgData = ctx.getImageData(0, 0, 64, 64).data;

    let sum = 0;
    let sumSq = 0;
    let glarePixels = 0;
    const gray = new Float32Array(64 * 64);
    for (let i = 0, p = 0; i < imgData.length; i += 4, p++) {
      const lum = 0.299 * imgData[i] + 0.587 * imgData[i + 1] + 0.114 * imgData[i + 2];
      gray[p] = lum;
      sum += lum;
      sumSq += lum * lum;
      if (lum >= 246) glarePixels++;
    }

    const total = 64 * 64;
    const mean = sum / total;
    const variance = Math.max(0, sumSq / total - mean * mean);
    const stdDev = Math.sqrt(variance);
    const glareRatio = glarePixels / total;

    if (mean < 32) {
      return { ok: false, reason: 'Iluminación muy baja. Acerque luz frontal.', glareRatio };
    }
    if (mean > 235) {
      return { ok: false, reason: 'Exceso de luz en el rostro. Evite contraluz.', glareRatio };
    }
    if (glareRatio > 0.28) {
      return { ok: false, reason: 'Reflejo de pantalla detectado. Use su rostro real.', glareRatio };
    }
    if (stdDev < 16) {
      return { ok: false, reason: 'Imagen sin contraste suficiente.', glareRatio };
    }

    // Nitidez mediante gradiente horizontal/vertical promedio
    let gradSum = 0;
    let gradCount = 0;
    for (let y = 1; y < 63; y++) {
      for (let x = 1; x < 63; x++) {
        const idx = y * 64 + x;
        const gx = Math.abs(gray[idx + 1] - gray[idx - 1]);
        const gy = Math.abs(gray[idx + 64] - gray[idx - 64]);
        gradSum += gx + gy;
        gradCount++;
      }
    }
    const avgGrad = gradSum / Math.max(1, gradCount);
    if (avgGrad < 5.0) {
      return { ok: false, reason: 'Imagen desenfocada. Mantenga el rostro quieto.', glareRatio };
    }

    // Submuestreo 8x8 para detección de micro-movimiento anti-foto estática
    const lumaGrid = new Float32Array(64);
    for (let gy = 0; gy < 8; gy++) {
      for (let gx = 0; gx < 8; gx++) {
        let acc = 0;
        for (let dy = 0; dy < 8; dy++) {
          for (let dx = 0; dx < 8; dx++) {
            acc += gray[(gy * 8 + dy) * 64 + (gx * 8 + dx)];
          }
        }
        lumaGrid[gy * 8 + gx] = acc / 64;
      }
    }

    return { ok: true, glareRatio, lumaGrid };
  }

  /**
   * Mide la diferencia promedio de luminancia entre dos cuadros consecutivos en la zona facial.
   * Una fotografía estática o imagen congelada produce valores muy cercanos a cero.
   */
  computeFrameMotionDelta(gridA?: Float32Array, gridB?: Float32Array): number {
    if (!gridA || !gridB || gridA.length !== gridB.length) return 0;
    let diffSum = 0;
    for (let i = 0; i < gridA.length; i++) {
      diffSum += Math.abs(gridA[i] - gridB[i]);
    }
    return diffSum / gridA.length;
  }

  /**
   * Extrae el descriptor facial profundo de 128 dimensiones usando SSD MobileNet v1 +
   * Landmarks 68 completos (alineación dlib precisa) + FaceRecognitionNet (ResNet-34).
   */
  async extractFaceDescriptor(video: HTMLVideoElement, captureCleanPhoto: boolean = false): Promise<FaceScanResult> {
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
      return { detected: false, score: 0, vector: [] };
    }

    if (!this.modelsLoaded) {
      await this.loadModels();
    }

    try {
      // Usar detector de alta precisión + landmarks completos (68 puntos) para alineación dlib exacta
      let detection = await faceapi
        .detectSingleFace(video, this.highAccuracyDetectorOptions)
        .withFaceLandmarks(false)
        .withFaceDescriptor();

      if (!detection) {
        detection = await faceapi
          .detectSingleFace(video, this.fallbackDetectorOptions)
          .withFaceLandmarks(false)
          .withFaceDescriptor();
      }

      if (!detection) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: 'Encuadre su rostro dentro del óvalo'
        };
      }

      const analysis = this.analyzeDetectionAndLandmarks(
        video,
        detection.detection.box,
        detection.detection.score,
        detection.landmarks
      );

      if (!analysis.valid) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: analysis.message
        };
      }

      // Rechazar giros extremos (> ~30°) donde la alineación facial pierde precisión biométrica
      if (Math.abs(analysis.yawOffset) > 0.55) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: analysis.pose,
          message: 'Giro muy pronunciado. Mire más hacia la cámara.'
        };
      }

      const quality = this.evaluateFrameQuality(video, analysis.boxObj);
      if (!quality.ok) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: quality.reason || 'Calidad de imagen insuficiente'
        };
      }

      const descriptorVector = Array.from(detection.descriptor);
      if (descriptorVector.length !== 128) {
        return { detected: false, score: 0, vector: [] };
      }

      let sum = 0;
      for (let i = 0; i < 128; i++) sum += descriptorVector[i];
      const mean = sum / 128;
      let variance = 0;
      for (let i = 0; i < 128; i++) {
        const diff = descriptorVector[i] - mean;
        variance += diff * diff;
      }
      variance /= 128;

      if (variance < 0.001) {
        return {
          detected: false,
          score: 0,
          vector: [],
          pose: 'unknown',
          message: 'Iluminación insuficiente. Mejore la luz frontal.'
        };
      }

      let cleanPhotoBase64: string | undefined = undefined;
      if (captureCleanPhoto) {
        cleanPhotoBase64 = this.captureCleanPortrait(video, analysis.boxObj);
      }

      return {
        detected: true,
        score: analysis.numericScore,
        vector: descriptorVector,
        cleanPhotoBase64,
        pose: analysis.pose,
        yawOffset: analysis.yawOffset,
        pitchOffset: analysis.pitchOffset,
        ear: analysis.ear,
        eyesClosed: analysis.eyesClosed,
        glareRatio: quality.glareRatio,
        lumaGrid: quality.lumaGrid,
        box: analysis.boxObj,
        message: analysis.message
      };
    } catch (err) {
      console.error('[BiometricsService] Error en detección neuronal:', err);
      return { detected: false, score: 0, vector: [] };
    }
  }

  /**
   * Distancia Euclidiana estándar entre dos descriptores 128-D de FaceRecognitionNet.
   */
  euclideanDistance(v1: number[], v2: number[]): number {
    if (!v1 || !v2 || v1.length !== v2.length || v1.length === 0) return Infinity;
    let sumSq = 0;
    for (let i = 0; i < v1.length; i++) {
      const diff = v1[i] - v2[i];
      sumSq += diff * diff;
    }
    return Math.sqrt(sumSq);
  }

  /**
   * Calcula la media aritmética (sin re-normalización L2) de los descriptores 128-D,
   * manteniendo exactamente la escala Euclidiana nativa de FaceRecognitionNet (dlib ResNet-34).
   */
  computeCentroidVector(vectors: number[][]): number[] | null {
    const valid = vectors.filter((v) => Array.isArray(v) && v.length === 128);
    if (valid.length === 0) return null;

    const avg = new Array<number>(128).fill(0);
    for (const vec of valid) {
      for (let i = 0; i < 128; i++) {
        avg[i] += vec[i];
      }
    }

    for (let i = 0; i < 128; i++) {
      avg[i] /= valid.length;
    }
    return avg;
  }

  /**
   * Sintetiza y reproduce un mensaje de voz femenina (TTS) de bienvenida refinada y natural
   */
  speakWelcome(text: string = 'Bienvenidos a la Plataforma de Sandra Desktop Container, estamos para servirle.', onEnd?: () => void): void {
    this.audioService.speak(text, onEnd);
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
   * Migra una plantilla biométrica heredada (v1/v2) a v3 (landmarks 68 completos + centroide nativo)
   */
  async migrateBiometricTemplate(
    userLogin: string,
    faceTemplate: FaceTemplateData,
    connectionId?: number | null
  ): Promise<boolean> {
    try {
      return await invoke<boolean>('migrate_biometric_template', {
        userLogin,
        faceTemplate: JSON.stringify(faceTemplate),
        connectionId: connectionId || null
      });
    } catch (e) {
      console.warn('[BiometricsService] No se pudo migrar plantilla biométrica:', e);
      return false;
    }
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
