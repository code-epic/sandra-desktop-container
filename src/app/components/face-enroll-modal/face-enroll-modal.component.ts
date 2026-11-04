import {
  Component,
  OnInit,
  OnDestroy,
  ElementRef,
  ViewChild,
  Output,
  EventEmitter,
  Input,
  ChangeDetectorRef
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { BiometricsService, BiometricProfile, FaceTemplateData } from '../../core/services/biometrics.service';

export type EnrollStep = 'camera' | 'scanning' | 'credentials' | 'success';

@Component({
  selector: 'app-face-enroll-modal',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './face-enroll-modal.component.html',
  styleUrls: ['./face-enroll-modal.component.css']
})
export class FaceEnrollModalComponent implements OnInit, OnDestroy {
  @Input() initialUsername: string = '';
  @Input() initialPassword: string = '';
  @Input() connectionId?: number | null = null;
  @Input() connectionHash?: string | null = null;
  @Input() ipAddress?: string | null = null;
  @Input() port?: number | null = null;

  @Output() onClose = new EventEmitter<void>();
  @Output() onSaved = new EventEmitter<BiometricProfile>();

  @ViewChild('videoPlayer') videoPlayer!: ElementRef<HTMLVideoElement>;

  currentStep: EnrollStep = 'camera';
  scanProgress: number = 0;
  scanInstruction: string = 'Posicione su rostro dentro del óvalo guía';
  isFaceAligned: boolean = false;
  cameraError: string = '';
  isSaving: boolean = false;

  // Credenciales para el búnker
  username: string = '';
  password: string = '';
  hidePassword: boolean = true;

  // Datos biométricos recolectados
  collectedVectors: number[][] = [];
  cleanPhotoBase64: string = '';
  savedProfile: BiometricProfile | null = null;

  // Fotos capturadas de cada ángulo para ensamblar el modelo biométrico
  anglePhotos: { center?: string; left?: string; right?: string; up?: string } = {};

  // Estado de los ángulos capturados (Estilo FaceID)
  completedAngles = {
    center: false,
    left: false,
    right: false,
    up: false
  };

  currentAngleStep: number = 0; // 0: Centro, 1: Izquierda, 2: Derecha, 3: Arriba
  currentAngleProgress: number = 0; // 0 a 100% del ángulo actual
  isShutterFlashing: boolean = false;
  detectedPose: string = 'center';
  private poseHoldCount: number = 0;
  private scanInterval: any = null;
  private isProcessingFrame: boolean = false;
  private readonly TICKS_PER_STEP = 5; // ~750ms manteniendo postura para una experiencia ágil y precisa

  constructor(
    private biometricsService: BiometricsService,
    private cdr: ChangeDetectorRef
  ) {}

  async ngOnInit() {
    this.username = this.initialUsername || '';
    this.password = this.initialPassword || '';
    setTimeout(() => {
      this.initCamera();
    }, 200);
  }

  ngOnDestroy() {
    this.stopScanning();
    this.biometricsService.stopCamera();
  }

  async initCamera() {
    this.cameraError = '';
    try {
      if (this.videoPlayer && this.videoPlayer.nativeElement) {
        await this.biometricsService.startCamera(this.videoPlayer.nativeElement);
        this.startFaceTracker();
      }
    } catch (err: any) {
      this.cameraError = err.message || 'Error al iniciar la cámara';
      this.cdr.detectChanges();
    }
  }

  startFaceTracker() {
    this.stopScanning();
    this.scanInterval = setInterval(async () => {
      if (!this.videoPlayer || !this.videoPlayer.nativeElement || this.isProcessingFrame) return;
      this.isProcessingFrame = true;
      try {
        const result = await this.biometricsService.extractFaceDescriptor(this.videoPlayer.nativeElement, false);

        this.isFaceAligned = result.detected;
        this.detectedPose = result.pose || 'center';

        if (this.currentStep === 'scanning') {
          this.processScanStep(result);
        } else if (this.currentStep === 'camera') {
          this.scanInstruction = result.detected
            ? '¡Rostro encuadrado! Presione "Iniciar Escaneo Biométrico"'
            : result.message || 'Posicione su rostro dentro del óvalo';
        }

        this.cdr.detectChanges();
      } catch (err) {
        console.error('[FaceEnroll] Error rastreando rostro:', err);
      } finally {
        this.isProcessingFrame = false;
      }
    }, 150);
  }

  startScanningProcess() {
    this.currentStep = 'scanning';
    this.scanProgress = 5;
    this.currentAngleStep = 0;
    this.currentAngleProgress = 0;
    this.poseHoldCount = 0;
    this.collectedVectors = [];
    this.anglePhotos = {};
    this.completedAngles = {
      center: false,
      left: false,
      right: false,
      up: false
    };
    this.scanInstruction = 'Paso 1/4: Mire de frente a la cámara (Posición Frontal)';
    this.cdr.detectChanges();
  }

  processScanStep(result: any) {
    if (!result.detected || !result.vector || result.vector.length === 0) {
      this.scanInstruction = 'Mantenga su rostro visible dentro del visor...';
      this.currentAngleProgress = Math.max(0, this.currentAngleProgress - 10);
      return;
    }

    const pose = result.pose || 'center';

    // Paso 0: Centro / Frontal
    if (this.currentAngleStep === 0) {
      if (pose === 'center') {
        this.poseHoldCount++;
        this.scanInstruction = 'Paso 1/4: Mantenga la mirada de frente (Foto Frontal)';
      } else {
        this.scanInstruction = 'Paso 1/4: Mire directamente de frente a la cámara...';
        this.poseHoldCount = Math.max(0, this.poseHoldCount - 1);
      }

      this.currentAngleProgress = Math.min(100, Math.round((this.poseHoldCount / this.TICKS_PER_STEP) * 100));

      if (this.poseHoldCount >= this.TICKS_PER_STEP) {
        this.triggerShutterFlash();
        this.collectedVectors.push(result.vector);
        this.cleanPhotoBase64 = this.biometricsService.captureCleanPortrait(this.videoPlayer.nativeElement, result.box);
        this.anglePhotos.center = this.cleanPhotoBase64;
        this.completedAngles.center = true;
        this.scanProgress = 25;
        this.currentAngleStep = 1;
        this.poseHoldCount = 0;
        this.currentAngleProgress = 0;
        this.scanInstruction = 'Paso 2/4: Gire su rostro suavemente hacia la IZQUIERDA ⮜';
      }
    }
    // Paso 1: Giro Izquierda
    else if (this.currentAngleStep === 1) {
      if (pose === 'left') {
        this.poseHoldCount++;
        this.scanInstruction = '¡Excelente! Mantenga el giro hacia la izquierda...';
      } else {
        this.scanInstruction = 'Paso 2/4: Gire su rostro suavemente hacia la IZQUIERDA ⮜...';
        this.poseHoldCount = Math.max(0, this.poseHoldCount - 1);
      }

      this.currentAngleProgress = Math.min(100, Math.round((this.poseHoldCount / this.TICKS_PER_STEP) * 100));

      if (this.poseHoldCount >= this.TICKS_PER_STEP) {
        this.triggerShutterFlash();
        this.collectedVectors.push(result.vector);
        this.anglePhotos.left = this.biometricsService.captureCleanPortrait(this.videoPlayer.nativeElement, result.box);
        this.completedAngles.left = true;
        this.scanProgress = 50;
        this.currentAngleStep = 2;
        this.poseHoldCount = 0;
        this.currentAngleProgress = 0;
        this.scanInstruction = 'Paso 3/4: Gire su rostro suavemente hacia la DERECHA ⮞';
      }
    }
    // Paso 2: Giro Derecha
    else if (this.currentAngleStep === 2) {
      if (pose === 'right') {
        this.poseHoldCount++;
        this.scanInstruction = '¡Excelente! Mantenga el giro hacia la derecha...';
      } else {
        this.scanInstruction = 'Paso 3/4: Gire su rostro suavemente hacia la DERECHA ⮞...';
        this.poseHoldCount = Math.max(0, this.poseHoldCount - 1);
      }

      this.currentAngleProgress = Math.min(100, Math.round((this.poseHoldCount / this.TICKS_PER_STEP) * 100));

      if (this.poseHoldCount >= this.TICKS_PER_STEP) {
        this.triggerShutterFlash();
        this.collectedVectors.push(result.vector);
        this.anglePhotos.right = this.biometricsService.captureCleanPortrait(this.videoPlayer.nativeElement, result.box);
        this.completedAngles.right = true;
        this.scanProgress = 75;
        this.currentAngleStep = 3;
        this.poseHoldCount = 0;
        this.currentAngleProgress = 0;
        this.scanInstruction = 'Paso 4/4: Incline suavemente su rostro hacia ARRIBA ⮝';
      }
    }
    // Paso 3: Inclinación Arriba
    else if (this.currentAngleStep === 3) {
      if (pose === 'up') {
        this.poseHoldCount++;
        this.scanInstruction = '¡Excelente! Mantenga la inclinación hacia arriba...';
      } else {
        this.scanInstruction = 'Paso 4/4: Incline suavemente su rostro hacia ARRIBA ⮝...';
        this.poseHoldCount = Math.max(0, this.poseHoldCount - 1);
      }

      this.currentAngleProgress = Math.min(100, Math.round((this.poseHoldCount / this.TICKS_PER_STEP) * 100));

      if (this.poseHoldCount >= this.TICKS_PER_STEP) {
        this.triggerShutterFlash();
        this.collectedVectors.push(result.vector);
        this.anglePhotos.up = this.biometricsService.captureCleanPortrait(this.videoPlayer.nativeElement, result.box);
        this.completedAngles.up = true;
        this.scanProgress = 100;
        this.currentAngleStep = 4;
        this.scanInstruction = '¡Modelo biométrico completado con éxito!';

        setTimeout(() => {
          this.stopScanning();
          this.biometricsService.stopCamera();
          this.currentStep = 'credentials';
          this.cdr.detectChanges();
        }, 800);
      }
    }
  }

  triggerShutterFlash() {
    this.isShutterFlashing = true;
    setTimeout(() => {
      this.isShutterFlashing = false;
      this.cdr.detectChanges();
    }, 200);
  }

  stopScanning() {
    if (this.scanInterval) {
      clearInterval(this.scanInterval);
      this.scanInterval = null;
    }
  }

  async saveToBunker() {
    if (!this.username.trim() || !this.password) return;

    this.isSaving = true;
    this.cameraError = '';

    try {
      const templateData: FaceTemplateData = {
        vectors: this.collectedVectors,
        version: 1
      };

      const profile = await this.biometricsService.saveBiometricVault(
        this.username.trim(),
        this.password,
        templateData,
        this.cleanPhotoBase64,
        this.connectionId,
        this.connectionHash,
        this.ipAddress,
        this.port
      );

      this.savedProfile = profile;
      this.currentStep = 'success';
      this.isSaving = false;
      this.onSaved.emit(profile);
      this.cdr.detectChanges();
    } catch (err: any) {
      this.isSaving = false;
      this.cameraError = err.toString() || 'Error al guardar en el Búnker de Seguridad';
      this.cdr.detectChanges();
    }
  }

  close() {
    this.stopScanning();
    this.biometricsService.stopCamera();
    this.onClose.emit();
  }
}
