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
  scanInstruction: string = 'Ubique su rostro dentro del visor guía';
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

  // Fotos capturadas de cada ángulo para ensamblar el modelo biométrico ligero (3 ángulos)
  anglePhotos: { center?: string; left?: string; right?: string } = {};

  // Estado de los 3 ángulos capturados
  completedAngles = {
    center: false,
    left: false,
    right: false
  };

  currentAngleStep: number = 0; // 0: Centro + Parpadeo, 1: Izquierda, 2: Derecha
  currentAngleProgress: number = 0;
  isShutterFlashing: boolean = false;
  detectedPose: string = 'center';
  private poseHoldCount: number = 0;
  private scanInterval: any = null;
  private isProcessingFrame: boolean = false;
  private readonly TICKS_PER_STEP = 2; // Captura ágil en ~300ms manteniendo postura estable
  private enrollSawEyesClosed = false;
  private enrollBlinkConfirmed = false;

  constructor(
    private biometricsService: BiometricsService,
    private cdr: ChangeDetectorRef
  ) {}

  async ngOnInit() {
    this.username = this.initialUsername || '';
    this.password = this.initialPassword || '';
    this.biometricsService.loadTrackingModels().catch(() => {});
    setTimeout(() => {
      this.initCamera();
    }, 80);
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

  private getExpectedPoseForStep(step: number): string {
    switch (step) {
      case 0: return 'center';
      case 1: return 'left';
      case 2: return 'right';
      default: return 'center';
    }
  }

  startFaceTracker() {
    this.stopScanning();
    this.scanInterval = setInterval(async () => {
      if (!this.videoPlayer || !this.videoPlayer.nativeElement || this.isProcessingFrame) return;
      this.isProcessingFrame = true;
      try {
        const videoEl = this.videoPlayer.nativeElement;

        if (this.currentStep === 'camera') {
          const result = await this.biometricsService.detectFacePoseOnly(videoEl);
          this.isFaceAligned = result.detected;
          this.detectedPose = result.pose || 'center';
          this.scanInstruction = result.detected
            ? 'Rostro centrado. Pulse «Iniciar Registro Facial».'
            : result.message || 'Ubique su rostro dentro del visor';
        } else if (this.currentStep === 'scanning') {
          const expectedPose = this.getExpectedPoseForStep(this.currentAngleStep);
          const readyToCaptureDescriptor = this.poseHoldCount + 1 >= this.TICKS_PER_STEP;

          const fastResult = await this.biometricsService.detectFacePoseOnly(videoEl);
          this.isFaceAligned = fastResult.detected;
          this.detectedPose = fastResult.pose || 'center';

          if (
            this.currentAngleStep === 0 &&
            fastResult.detected &&
            typeof fastResult.ear === 'number'
          ) {
            if (fastResult.ear < 0.23) {
              this.enrollSawEyesClosed = true;
            } else if (this.enrollSawEyesClosed && fastResult.ear >= 0.245) {
              this.enrollBlinkConfirmed = true;
            }
          }

          if (
            fastResult.detected &&
            (fastResult.pose || 'center') === expectedPose &&
            readyToCaptureDescriptor &&
            (this.currentAngleStep !== 0 || this.enrollBlinkConfirmed)
          ) {
            const fullResult = await this.biometricsService.extractFaceDescriptor(videoEl, false);
            if (fullResult.detected && fullResult.vector.length === 128 && fullResult.score >= 60) {
              fullResult.pose = expectedPose as any;
              this.processScanStep(fullResult);
            } else if (!fullResult.detected && fullResult.message) {
              this.scanInstruction = fullResult.message;
            }
          } else {
            this.processScanStep(fastResult);
          }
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
    this.scanProgress = 8;
    this.currentAngleStep = 0;
    this.currentAngleProgress = 0;
    this.poseHoldCount = 0;
    this.enrollSawEyesClosed = false;
    this.enrollBlinkConfirmed = false;
    this.collectedVectors = [];
    this.anglePhotos = {};
    this.completedAngles = {
      center: false,
      left: false,
      right: false
    };
    // Precargar la red 128-D en segundo plano mientras el usuario parpadea
    this.biometricsService.loadRecognitionModel().catch(() => {});
    this.scanInstruction = 'Paso 1 de 3: Mire al frente y parpadee suavemente';
    this.cdr.detectChanges();
  }

  private isConsistentWithBaseline(vector: number[]): boolean {
    if (this.collectedVectors.length === 0) return true;
    const dist = this.biometricsService.euclideanDistance(this.collectedVectors[0], vector);
    return dist <= 0.50;
  }

  processScanStep(result: any) {
    if (!result.detected) {
      this.scanInstruction = result.message || 'Mantenga su rostro visible en el visor';
      this.currentAngleProgress = Math.max(0, this.currentAngleProgress - 15);
      return;
    }

    const pose = result.pose || 'center';
    const hasDescriptor = Array.isArray(result.vector) && result.vector.length === 128;

    // Paso 0: Toma Frontal + Parpadeo activo
    if (this.currentAngleStep === 0) {
      if (pose === 'center') {
        if (!this.enrollBlinkConfirmed) {
          this.poseHoldCount = Math.min(this.TICKS_PER_STEP - 1, this.poseHoldCount + 1);
          this.scanInstruction = this.enrollSawEyesClosed
            ? 'Paso 1 de 3: Abra los ojos mirando al frente'
            : 'Paso 1 de 3: Mire al frente y parpadee suavemente';
        } else {
          this.poseHoldCount++;
          this.scanInstruction = 'Presencia confirmada. Capturando toma frontal...';
        }
      } else {
        this.scanInstruction = 'Paso 1 de 3: Alinee su mirada al frente';
        this.poseHoldCount = Math.max(0, this.poseHoldCount - 1);
      }

      this.currentAngleProgress = Math.min(100, Math.round((this.poseHoldCount / this.TICKS_PER_STEP) * 100));

      if (this.poseHoldCount >= this.TICKS_PER_STEP && this.enrollBlinkConfirmed && hasDescriptor) {
        this.triggerShutterFlash();
        this.collectedVectors.push(result.vector);
        this.cleanPhotoBase64 = this.biometricsService.captureCleanPortrait(this.videoPlayer.nativeElement, result.box);
        this.anglePhotos.center = this.cleanPhotoBase64;
        this.completedAngles.center = true;
        this.scanProgress = 34;
        this.currentAngleStep = 1;
        this.poseHoldCount = 0;
        this.currentAngleProgress = 0;
        this.scanInstruction = 'Paso 2 de 3: Gire levemente el rostro hacia la izquierda';
      }
    }
    // Paso 1: Giro Izquierdo
    else if (this.currentAngleStep === 1) {
      if (pose === 'left') {
        this.poseHoldCount++;
        this.scanInstruction = 'Capturando perfil izquierdo...';
      } else {
        this.scanInstruction = 'Paso 2 de 3: Gire levemente hacia la izquierda';
        this.poseHoldCount = Math.max(0, this.poseHoldCount - 1);
      }

      this.currentAngleProgress = Math.min(100, Math.round((this.poseHoldCount / this.TICKS_PER_STEP) * 100));

      if (this.poseHoldCount >= this.TICKS_PER_STEP && hasDescriptor) {
        if (!this.isConsistentWithBaseline(result.vector)) {
          this.poseHoldCount = Math.max(0, this.poseHoldCount - 1);
          this.scanInstruction = 'Giro excesivo. Rote con suavidad hacia la izquierda.';
          return;
        }
        this.triggerShutterFlash();
        this.collectedVectors.push(result.vector);
        this.anglePhotos.left = this.biometricsService.captureCleanPortrait(this.videoPlayer.nativeElement, result.box);
        this.completedAngles.left = true;
        this.scanProgress = 68;
        this.currentAngleStep = 2;
        this.poseHoldCount = 0;
        this.currentAngleProgress = 0;
        this.scanInstruction = 'Paso 3 de 3: Gire levemente el rostro hacia la derecha';
      }
    }
    // Paso 2: Giro Derecho
    else if (this.currentAngleStep === 2) {
      if (pose === 'right') {
        this.poseHoldCount++;
        this.scanInstruction = 'Capturando perfil derecho...';
      } else {
        this.scanInstruction = 'Paso 3 de 3: Gire levemente hacia la derecha';
        this.poseHoldCount = Math.max(0, this.poseHoldCount - 1);
      }

      this.currentAngleProgress = Math.min(100, Math.round((this.poseHoldCount / this.TICKS_PER_STEP) * 100));

      if (this.poseHoldCount >= this.TICKS_PER_STEP && hasDescriptor) {
        if (!this.isConsistentWithBaseline(result.vector)) {
          this.poseHoldCount = Math.max(0, this.poseHoldCount - 1);
          this.scanInstruction = 'Giro excesivo. Rote con suavidad hacia la derecha.';
          return;
        }
        this.triggerShutterFlash();
        this.collectedVectors.push(result.vector);
        this.anglePhotos.right = this.biometricsService.captureCleanPortrait(this.videoPlayer.nativeElement, result.box);
        this.completedAngles.right = true;
        this.scanProgress = 100;
        this.currentAngleStep = 3;
        this.scanInstruction = 'Perfil biométrico completado.';

        setTimeout(() => {
          this.stopScanning();
          this.biometricsService.stopCamera();
          this.currentStep = 'credentials';
          this.cdr.detectChanges();
        }, 380);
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
      const finalVectors = [...this.collectedVectors];
      const centroid = this.biometricsService.computeCentroidVector(this.collectedVectors);
      if (centroid) {
        finalVectors.unshift(centroid);
      }

      const templateData: FaceTemplateData = {
        vectors: finalVectors,
        version: 3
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
