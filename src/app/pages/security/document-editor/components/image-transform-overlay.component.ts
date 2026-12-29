import {
  Component,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { CropPercentages, ImageWrapMode } from '../models/document-model';
import { DocImageProcessorService } from '../services/doc-image-processor.service';
import { DocSelectionService } from '../services/doc-selection.service';

type ResizeHandleDir = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

@Component({
  selector: 'app-image-transform-overlay',
  standalone: true,
  imports: [CommonModule],
  template: `
    <ng-container *ngIf="targetFigure && box.width > 0">
      <!-- GUÍAS MAGNÉTICAS DE ALINEACIÓN (Snap Guides al centro y márgenes) -->
      <div
        class="sdc-snap-line vertical"
        *ngIf="snapGuideX !== null"
        [style.left.px]="snapGuideX"></div>
      <div
        class="sdc-snap-line horizontal"
        *ngIf="snapGuideY !== null"
        [style.top.px]="snapGuideY"></div>

      <!-- INDICADOR DE REUBICACIÓN EN FLUJO (Drop Caret cuando se arrastra una imagen inline/square) -->
      <div
        class="sdc-flow-drop-caret"
        *ngIf="flowDropMarker.visible"
        [style.left.px]="flowDropMarker.x"
        [style.top.px]="flowDropMarker.y"
        [style.height.px]="flowDropMarker.h"></div>

      <!-- ========================================================= -->
      <!-- MODO A: TRANSFORMACIÓN / ESTIRAMIENTO 8-PUNTOS + ARRASTRE -->
      <!-- ========================================================= -->
      <div
        class="sdc-img-overlay-box"
        *ngIf="!isCropping"
        [style.left.px]="box.left"
        [style.top.px]="box.top"
        [style.width.px]="box.width"
        [style.height.px]="box.height"
        (pointerdown)="startMoveDrag($event)"
        (dblclick)="enterCropMode($event)">

        <!-- HUD de dimensiones en tiempo real al redimensionar / mover -->
        <div class="sdc-img-hud" *ngIf="isInteracting">
          {{ Math.round(box.width) }} × {{ Math.round(box.height) }} px
          <span *ngIf="sheetWidthPx > 0">({{ Math.round((box.width / sheetWidthPx) * 100) }}%)</span>
        </div>

        <!-- 4 ESQUINAS: Aspect-Ratio Lock (Shift para libre) -->
        <span class="img-handle corner nw" (pointerdown)="startResize($event, 'nw')" title="Escalar proporcional (Shift = libre)"></span>
        <span class="img-handle corner ne" (pointerdown)="startResize($event, 'ne')" title="Escalar proporcional (Shift = libre)"></span>
        <span class="img-handle corner se" (pointerdown)="startResize($event, 'se')" title="Escalar proporcional (Shift = libre)"></span>
        <span class="img-handle corner sw" (pointerdown)="startResize($event, 'sw')" title="Escalar proporcional (Shift = libre)"></span>

        <!-- 4 LADOS: Estiramiento Libre a mano (Ancho o Alto independiente) -->
        <span class="img-handle side n" (pointerdown)="startResize($event, 'n')" title="Estirar alto libremente"></span>
        <span class="img-handle side s" (pointerdown)="startResize($event, 's')" title="Estirar alto libremente"></span>
        <span class="img-handle side e" (pointerdown)="startResize($event, 'e')" title="Estirar ancho libremente"></span>
        <span class="img-handle side w" (pointerdown)="startResize($event, 'w')" title="Estirar ancho libremente"></span>

        <!-- Píldora flotante rápida anclada debajo de la imagen (0 layout shift) -->
        <div class="sdc-img-quick-bar" *ngIf="!isInteracting" (pointerdown)="$event.stopPropagation(); $event.preventDefault()">
          <button type="button" class="qbar-btn" (click)="enterCropMode($event)" title="Recortar imagen a mano">
            <i class="fas fa-crop-alt"></i> Recortar
          </button>
          <span class="qbar-sep"></span>
          <button type="button" class="qbar-btn" [class.active]="currentWrap === 'inline'" (click)="setWrap('inline')" title="En línea con el texto">
            <i class="fas fa-grip-lines"></i>
          </button>
          <button type="button" class="qbar-btn" [class.active]="currentWrap === 'square-left'" (click)="setWrap('square-left')" title="Cuadrado izquierda">
            <i class="fas fa-align-left"></i>
          </button>
          <button type="button" class="qbar-btn" [class.active]="currentWrap === 'top-bottom'" (click)="setWrap('top-bottom')" title="Centrado arriba y abajo">
            <i class="fas fa-align-center"></i>
          </button>
          <button type="button" class="qbar-btn" [class.active]="currentWrap === 'square-right'" (click)="setWrap('square-right')" title="Cuadrado derecha">
            <i class="fas fa-align-right"></i>
          </button>
          <button type="button" class="qbar-btn" [class.active]="currentWrap === 'behind-text'" (click)="setWrap('behind-text')" title="Detrás del texto (arrastre libre)">
            <i class="fas fa-layer-group"></i> Detrás
          </button>
          <button type="button" class="qbar-btn" [class.active]="currentWrap === 'front-text'" (click)="setWrap('front-text')" title="Delante del texto (arrastre libre)">
            <i class="fas fa-clone"></i> Frente
          </button>
          <span class="qbar-sep"></span>
          <button type="button" class="qbar-btn danger" (click)="deleteFigure.emit()" title="Eliminar imagen (Supr)">
            <i class="fas fa-trash-alt"></i>
          </button>
        </div>
      </div>

      <!-- ========================================================= -->
      <!-- MODO B: RECORTE (CROP) IN-SITU CON MÁSCARA Y 8 ESCUADRAS  -->
      <!-- ========================================================= -->
      <div
        class="sdc-crop-stage"
        *ngIf="isCropping"
        [style.left.px]="cropStageBox.left"
        [style.top.px]="cropStageBox.top"
        [style.width.px]="cropStageBox.width"
        [style.height.px]="cropStageBox.height"
        (pointerdown)="$event.stopPropagation(); $event.preventDefault()">

        <!-- Imagen original completa como referencia de recorte -->
        <img [src]="cropOriginalSrc" class="crop-full-img" alt="Vista de recorte" />

        <!-- 4 Máscaras oscuras sobre el área descartada -->
        <div class="crop-shade" [style.top.%]="0" [style.left.%]="0" [style.right.%]="0" [style.height.%]="cropPct.top"></div>
        <div class="crop-shade" [style.bottom.%]="0" [style.left.%]="0" [style.right.%]="0" [style.height.%]="cropPct.bottom"></div>
        <div
          class="crop-shade"
          [style.top.%]="cropPct.top"
          [style.bottom.%]="cropPct.bottom"
          [style.left.%]="0"
          [style.width.%]="cropPct.left"></div>
        <div
          class="crop-shade"
          [style.top.%]="cropPct.top"
          [style.bottom.%]="cropPct.bottom"
          [style.right.%]="0"
          [style.width.%]="cropPct.right"></div>

        <!-- Ventana activa de recorte con cuadrícula 3x3 y 8 escuadras estilo Word -->
        <div
          class="crop-active-window"
          [style.top.%]="cropPct.top"
          [style.left.%]="cropPct.left"
          [style.right.%]="cropPct.right"
          [style.bottom.%]="cropPct.bottom"
          (pointerdown)="startCropPan($event)">
          <div class="crop-grid-v v1"></div>
          <div class="crop-grid-v v2"></div>
          <div class="crop-grid-h h1"></div>
          <div class="crop-grid-h h2"></div>

          <span class="crop-bracket nw" (pointerdown)="startCropDrag($event, 'nw')"></span>
          <span class="crop-bracket ne" (pointerdown)="startCropDrag($event, 'ne')"></span>
          <span class="crop-bracket se" (pointerdown)="startCropDrag($event, 'se')"></span>
          <span class="crop-bracket sw" (pointerdown)="startCropDrag($event, 'sw')"></span>
          <span class="crop-bracket n" (pointerdown)="startCropDrag($event, 'n')"></span>
          <span class="crop-bracket s" (pointerdown)="startCropDrag($event, 's')"></span>
          <span class="crop-bracket e" (pointerdown)="startCropDrag($event, 'e')"></span>
          <span class="crop-bracket w" (pointerdown)="startCropDrag($event, 'w')"></span>
        </div>

        <!-- Barra de confirmación del recorte -->
        <div class="sdc-crop-actions">
          <button type="button" class="crop-btn apply" (click)="confirmCrop()">
            <i class="fas fa-check"></i> Aplicar recorte
          </button>
          <button type="button" class="crop-btn reset" (click)="resetCropFull()">
            <i class="fas fa-undo"></i> Original
          </button>
          <button type="button" class="crop-btn cancel" (click)="cancelCrop()">
            <i class="fas fa-times"></i> Cancelar
          </button>
        </div>
      </div>
    </ng-container>
  `,
  styles: [`
    .sdc-img-overlay-box {
      position: absolute;
      border: 2px solid #16a34a;
      box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.85);
      cursor: move;
      z-index: 35;
      pointer-events: auto;
      box-sizing: border-box;
    }
    .sdc-img-hud {
      position: absolute;
      top: -28px;
      left: 50%;
      transform: translateX(-50%);
      background: #0f172a;
      color: #ffffff;
      font-size: 11px;
      font-weight: 700;
      padding: 3px 8px;
      border-radius: 5px;
      white-space: nowrap;
      pointer-events: none;
      box-shadow: 0 4px 10px rgba(15, 23, 42, 0.25);
    }
    .img-handle {
      position: absolute;
      background: #ffffff;
      border: 2px solid #16a34a;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.25);
      z-index: 3;
    }
    .img-handle.corner {
      width: 10px;
      height: 10px;
      border-radius: 50%;
    }
    .img-handle.nw { top: -6px; left: -6px; cursor: nwse-resize; }
    .img-handle.ne { top: -6px; right: -6px; cursor: nesw-resize; }
    .img-handle.se { bottom: -6px; right: -6px; cursor: nwse-resize; }
    .img-handle.sw { bottom: -6px; left: -6px; cursor: nesw-resize; }

    .img-handle.side {
      border-radius: 3px;
      background: #16a34a;
      border-color: #ffffff;
    }
    .img-handle.n {
      top: -5px; left: 50%; transform: translateX(-50%);
      width: 18px; height: 7px; cursor: ns-resize;
    }
    .img-handle.s {
      bottom: -5px; left: 50%; transform: translateX(-50%);
      width: 18px; height: 7px; cursor: ns-resize;
    }
    .img-handle.e {
      right: -5px; top: 50%; transform: translateY(-50%);
      width: 7px; height: 18px; cursor: ew-resize;
    }
    .img-handle.w {
      left: -5px; top: 50%; transform: translateY(-50%);
      width: 7px; height: 18px; cursor: ew-resize;
    }

    .sdc-img-quick-bar {
      position: absolute;
      top: calc(100% + 8px);
      left: 50%;
      transform: translateX(-50%);
      display: inline-flex;
      align-items: center;
      gap: 3px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      padding: 3px 6px;
      box-shadow: 0 8px 22px rgba(15, 23, 42, 0.16);
      white-space: nowrap;
      cursor: default;
    }
    .qbar-btn {
      border: none;
      background: transparent;
      color: #334155;
      font-size: 11.5px;
      font-weight: 700;
      padding: 4px 7px;
      border-radius: 5px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .qbar-btn:hover {
      background: #f1f5f9;
      color: #0f172a;
    }
    .qbar-btn.active {
      background: #dcfce7;
      color: #15803d;
    }
    .qbar-btn.danger {
      color: #dc2626;
    }
    .qbar-btn.danger:hover {
      background: #fef2f2;
    }
    .qbar-sep {
      width: 1px;
      height: 15px;
      background: #e2e8f0;
      margin: 0 2px;
    }

    .sdc-snap-line {
      position: absolute;
      pointer-events: none;
      z-index: 45;
    }
    .sdc-snap-line.vertical {
      top: 0;
      bottom: 0;
      width: 1px;
      border-left: 1.5px dashed #06b6d4;
    }
    .sdc-snap-line.horizontal {
      left: 0;
      right: 0;
      height: 1px;
      border-top: 1.5px dashed #06b6d4;
    }
    .sdc-flow-drop-caret {
      position: absolute;
      width: 2.5px;
      background: #2563eb;
      border-radius: 2px;
      box-shadow: 0 0 6px rgba(37, 99, 235, 0.5);
      pointer-events: none;
      z-index: 46;
    }

    /* ESTILOS MODO CROP IN-SITU */
    .sdc-crop-stage {
      position: absolute;
      z-index: 50;
      background: #0f172a;
      box-shadow: 0 14px 36px rgba(15, 23, 42, 0.35);
      user-select: none;
    }
    .crop-full-img {
      width: 100%;
      height: 100%;
      object-fit: fill;
      display: block;
      pointer-events: none;
    }
    .crop-shade {
      position: absolute;
      background: rgba(15, 23, 42, 0.62);
      pointer-events: none;
    }
    .crop-active-window {
      position: absolute;
      border: 1.5px solid #ffffff;
      box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.5);
      cursor: move;
    }
    .crop-grid-v,
    .crop-grid-h {
      position: absolute;
      background: rgba(255, 255, 255, 0.38);
      pointer-events: none;
    }
    .crop-grid-v { top: 0; bottom: 0; width: 1px; }
    .crop-grid-v.v1 { left: 33.33%; }
    .crop-grid-v.v2 { left: 66.66%; }
    .crop-grid-h { left: 0; right: 0; height: 1px; }
    .crop-grid-h.h1 { top: 33.33%; }
    .crop-grid-h.h2 { top: 66.66%; }

    .crop-bracket {
      position: absolute;
      background: #ffffff;
      border: 2px solid #0f172a;
      z-index: 4;
    }
    .crop-bracket.nw, .crop-bracket.ne, .crop-bracket.se, .crop-bracket.sw {
      width: 12px; height: 12px;
    }
    .crop-bracket.nw { top: -5px; left: -5px; cursor: nwse-resize; }
    .crop-bracket.ne { top: -5px; right: -5px; cursor: nesw-resize; }
    .crop-bracket.se { bottom: -5px; right: -5px; cursor: nwse-resize; }
    .crop-bracket.sw { bottom: -5px; left: -5px; cursor: nesw-resize; }

    .crop-bracket.n, .crop-bracket.s {
      width: 22px; height: 7px; left: 50%; transform: translateX(-50%); cursor: ns-resize;
    }
    .crop-bracket.n { top: -4px; }
    .crop-bracket.s { bottom: -4px; }

    .crop-bracket.e, .crop-bracket.w {
      width: 7px; height: 22px; top: 50%; transform: translateY(-50%); cursor: ew-resize;
    }
    .crop-bracket.e { right: -4px; }
    .crop-bracket.w { left: -4px; }

    .sdc-crop-actions {
      position: absolute;
      top: calc(100% + 8px);
      left: 50%;
      transform: translateX(-50%);
      display: inline-flex;
      gap: 5px;
      background: #0f172a;
      padding: 5px 8px;
      border-radius: 8px;
      box-shadow: 0 10px 24px rgba(15, 23, 42, 0.3);
      white-space: nowrap;
    }
    .crop-btn {
      border: none;
      border-radius: 5px;
      padding: 4px 10px;
      font-size: 11.5px;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .crop-btn.apply { background: #16a34a; color: #ffffff; }
    .crop-btn.apply:hover { background: #15803d; }
    .crop-btn.reset { background: #334155; color: #f8fafc; }
    .crop-btn.cancel { background: transparent; color: #cbd5e1; }
  `],
})
export class ImageTransformOverlayComponent implements OnChanges {
  readonly Math = Math;

  @Input() targetFigure: HTMLElement | null = null;
  @Input() stageElement: HTMLElement | null = null;
  @Input() editorElement: HTMLElement | null = null;
  @Input() sheetWidthPx = 816;
  @Input() marginLeftPx = 56;
  @Input() marginRightPx = 56;
  @Input() zoomPct = 100;

  @Output() mutated = new EventEmitter<void>();
  @Output() wrapChanged = new EventEmitter<ImageWrapMode>();
  @Output() deleteFigure = new EventEmitter<void>();

  box = { left: 0, top: 0, width: 0, height: 0 };
  isInteracting = false;
  snapGuideX: number | null = null;
  snapGuideY: number | null = null;
  flowDropMarker = { visible: false, x: 0, y: 0, h: 20 };

  // Estado de Recorte (Crop)
  isCropping = false;
  cropOriginalSrc = '';
  cropPct: CropPercentages = { top: 0, right: 0, bottom: 0, left: 0 };
  cropStageBox = { left: 0, top: 0, width: 0, height: 0 };

  private activeResizeDir: ResizeHandleDir | null = null;
  private activeMoveMode: 'floating' | 'flow' | null = null;
  private activeCropDir: ResizeHandleDir | 'pan' | null = null;
  private dragStart = {
    clientX: 0,
    clientY: 0,
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    figLeft: 0,
    figTop: 0,
    aspect: 1.5,
    crop: { top: 0, right: 0, bottom: 0, left: 0 },
  };

  constructor(
    private imageProcessor: DocImageProcessorService,
    private selectionService: DocSelectionService
  ) {}

  get currentWrap(): ImageWrapMode {
    return (this.targetFigure?.getAttribute('data-wrap') as ImageWrapMode) || 'top-bottom';
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['targetFigure']) {
      this.isCropping = false;
      this.syncOverlayBox();
    } else if (changes['zoomPct'] || changes['marginLeftPx'] || changes['marginRightPx']) {
      this.syncOverlayBox();
    }
  }

  syncOverlayBox(): void {
    if (!this.targetFigure || !this.stageElement || !document.body.contains(this.targetFigure)) {
      this.box = { left: 0, top: 0, width: 0, height: 0 };
      return;
    }
    const stageRect = this.stageElement.getBoundingClientRect();
    const figRect = this.targetFigure.getBoundingClientRect();
    const scale = this.zoomPct / 100;

    this.box = {
      left: (figRect.left - stageRect.left) / scale,
      top: (figRect.top - stageRect.top) / scale,
      width: figRect.width / scale,
      height: figRect.height / scale,
    };
  }

  setWrap(wrap: ImageWrapMode): void {
    this.wrapChanged.emit(wrap);
    setTimeout(() => this.syncOverlayBox(), 0);
  }

  // --- REDIMENSIONAMIENTO EN 8 PUNTOS ---
  startResize(event: PointerEvent, dir: ResizeHandleDir): void {
    event.preventDefault();
    event.stopPropagation();
    if (!this.targetFigure) return;
    this.syncOverlayBox();
    this.activeResizeDir = dir;
    this.isInteracting = true;
    this.dragStart = {
      ...this.dragStart,
      clientX: event.clientX,
      clientY: event.clientY,
      left: this.box.left,
      top: this.box.top,
      width: this.box.width,
      height: this.box.height,
      figLeft: parseFloat(this.targetFigure.style.left || '0') || 0,
      figTop: parseFloat(this.targetFigure.style.top || '0') || 0,
      aspect: Math.max(0.15, this.box.width / Math.max(1, this.box.height)),
    };
    (event.target as HTMLElement)?.setPointerCapture?.(event.pointerId);
  }

  // --- ARRASTRE Y REUBICACIÓN (Flotante con Snap Guides o En Flujo) ---
  startMoveDrag(event: PointerEvent): void {
    if ((event.target as HTMLElement)?.classList.contains('img-handle')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!this.targetFigure) return;
    this.syncOverlayBox();

    const wrap = this.currentWrap;
    this.activeMoveMode = wrap === 'behind-text' || wrap === 'front-text' ? 'floating' : 'flow';
    this.isInteracting = true;
    this.dragStart = {
      ...this.dragStart,
      clientX: event.clientX,
      clientY: event.clientY,
      left: this.box.left,
      top: this.box.top,
      width: this.box.width,
      height: this.box.height,
      figLeft: parseFloat(this.targetFigure.style.left || '') || this.box.left,
      figTop: parseFloat(this.targetFigure.style.top || '') || this.box.top,
    };
    (event.currentTarget as HTMLElement)?.setPointerCapture?.(event.pointerId);
  }

  // --- MODO RECORTE (CROP) IN-SITU ---
  enterCropMode(event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    if (!this.targetFigure) return;
    const img = this.targetFigure.querySelector('img');
    if (!img) return;

    this.syncOverlayBox();
    const orig = this.imageProcessor.getOriginalSource(img);
    this.cropOriginalSrc = orig.dataUrl;
    this.cropPct = this.imageProcessor.parseCropAttr(this.targetFigure.getAttribute('data-crop'));

    // Proyectar la caja completa original alrededor de la ventana visible actual
    const visibleFracW = Math.max(0.1, (100 - this.cropPct.left - this.cropPct.right) / 100);
    const visibleFracH = Math.max(0.1, (100 - this.cropPct.top - this.cropPct.bottom) / 100);
    const fullW = this.box.width / visibleFracW;
    const fullH = this.box.height / visibleFracH;

    this.cropStageBox = {
      left: this.box.left - (this.cropPct.left / 100) * fullW,
      top: this.box.top - (this.cropPct.top / 100) * fullH,
      width: fullW,
      height: fullH,
    };
    this.isCropping = true;
  }

  startCropDrag(event: PointerEvent, dir: ResizeHandleDir): void {
    event.preventDefault();
    event.stopPropagation();
    this.activeCropDir = dir;
    this.dragStart = {
      ...this.dragStart,
      clientX: event.clientX,
      clientY: event.clientY,
      crop: { ...this.cropPct },
    };
    (event.target as HTMLElement)?.setPointerCapture?.(event.pointerId);
  }

  startCropPan(event: PointerEvent): void {
    if ((event.target as HTMLElement)?.classList.contains('crop-bracket')) return;
    event.preventDefault();
    event.stopPropagation();
    this.activeCropDir = 'pan';
    this.dragStart = {
      ...this.dragStart,
      clientX: event.clientX,
      clientY: event.clientY,
      crop: { ...this.cropPct },
    };
    (event.currentTarget as HTMLElement)?.setPointerCapture?.(event.pointerId);
  }

  resetCropFull(): void {
    this.cropPct = { top: 0, right: 0, bottom: 0, left: 0 };
  }

  cancelCrop(): void {
    this.isCropping = false;
  }

  async confirmCrop(): Promise<void> {
    if (!this.targetFigure) return;
    const img = this.targetFigure.querySelector('img');
    if (!img) {
      this.isCropping = false;
      return;
    }

    const baked = await this.imageProcessor.bakeCrop(img, this.cropPct);
    img.src = baked.dataUrl;

    const newVisW = Math.max(
      32,
      Math.round(this.cropStageBox.width * ((100 - this.cropPct.left - this.cropPct.right) / 100))
    );
    const newVisH = Math.max(
      24,
      Math.round(this.cropStageBox.height * ((100 - this.cropPct.top - this.cropPct.bottom) / 100))
    );
    this.targetFigure.style.width = `${newVisW}px`;
    this.targetFigure.style.height = `${newVisH}px`;
    this.targetFigure.setAttribute(
      'data-crop',
      `${Math.round(this.cropPct.top)},${Math.round(this.cropPct.right)},${Math.round(this.cropPct.bottom)},${Math.round(this.cropPct.left)}`
    );

    this.isCropping = false;
    this.syncOverlayBox();
    this.mutated.emit();
  }

  @HostListener('window:pointermove', ['$event'])
  onWindowPointerMove(event: PointerEvent): void {
    const scale = Math.max(0.25, this.zoomPct / 100);
    const dx = (event.clientX - this.dragStart.clientX) / scale;
    const dy = (event.clientY - this.dragStart.clientY) / scale;

    // 1. Resize 8-Handles
    if (this.activeResizeDir && this.targetFigure) {
      const dir = this.activeResizeDir;
      const isCorner = dir.length === 2;
      const lockAspect = isCorner ? !event.shiftKey : event.shiftKey;

      let newW = this.dragStart.width;
      let newH = this.dragStart.height;

      if (dir.includes('e')) newW = this.dragStart.width + dx;
      if (dir.includes('w')) newW = this.dragStart.width - dx;
      if (dir.includes('s')) newH = this.dragStart.height + dy;
      if (dir.includes('n')) newH = this.dragStart.height - dy;

      const maxAllowedW = Math.max(120, this.sheetWidthPx - 24);
      newW = Math.max(36, Math.min(maxAllowedW, newW));
      newH = Math.max(28, Math.min(1300, newH));

      if (lockAspect) {
        if (dir === 'n' || dir === 's') {
          newW = Math.min(maxAllowedW, newH * this.dragStart.aspect);
        } else {
          newH = newW / this.dragStart.aspect;
        }
      }

      this.targetFigure.style.width = `${Math.round(newW)}px`;
      this.targetFigure.style.height = `${Math.round(newH)}px`;

      if (this.currentWrap === 'behind-text' || this.currentWrap === 'front-text') {
        if (dir.includes('w')) {
          this.targetFigure.style.left = `${Math.round(this.dragStart.figLeft + (this.dragStart.width - newW))}px`;
        }
        if (dir.includes('n')) {
          this.targetFigure.style.top = `${Math.round(this.dragStart.figTop + (this.dragStart.height - newH))}px`;
        }
      }

      this.syncOverlayBox();
      return;
    }

    // 2. Movimiento Flotante con Snap Guides
    if (this.activeMoveMode === 'floating' && this.targetFigure && this.editorElement && this.stageElement) {
      let nextLeft = this.dragStart.figLeft + dx;
      let nextTop = Math.max(4, this.dragStart.figTop + dy);

      const editorOffsetLeft =
        (this.editorElement.getBoundingClientRect().left - this.stageElement.getBoundingClientRect().left) / scale;

      const snapThreshold = 7;
      this.snapGuideX = null;
      this.snapGuideY = null;

      // Puntos magnéticos horizontales: margen izquierdo, centro de hoja, margen derecho
      const leftMarginX = this.marginLeftPx;
      const centerX = (this.sheetWidthPx - this.box.width) / 2;
      const rightMarginX = this.sheetWidthPx - this.marginRightPx - this.box.width;

      if (Math.abs(nextLeft - centerX) <= snapThreshold) {
        nextLeft = centerX;
        this.snapGuideX = editorOffsetLeft + this.sheetWidthPx / 2;
      } else if (Math.abs(nextLeft - leftMarginX) <= snapThreshold) {
        nextLeft = leftMarginX;
        this.snapGuideX = editorOffsetLeft + leftMarginX;
      } else if (Math.abs(nextLeft - rightMarginX) <= snapThreshold) {
        nextLeft = rightMarginX;
        this.snapGuideX = editorOffsetLeft + this.sheetWidthPx - this.marginRightPx;
      }

      nextLeft = Math.max(4, Math.min(this.sheetWidthPx - this.box.width - 4, nextLeft));
      this.targetFigure.style.left = `${Math.round(nextLeft)}px`;
      this.targetFigure.style.top = `${Math.round(nextTop)}px`;
      this.syncOverlayBox();
      return;
    }

    // 3. Movimiento en Flujo (muestra drop caret en párrafo/carácter destino)
    if (this.activeMoveMode === 'flow' && this.editorElement && this.stageElement) {
      if (Math.hypot(dx, dy) < 8) return;
      const dropRange = this.selectionService.caretRangeFromPointCompat(event.clientX, event.clientY);
      if (dropRange && this.editorElement.contains(dropRange.startContainer)) {
        const rects = dropRange.getClientRects();
        const stageRect = this.stageElement.getBoundingClientRect();
        if (rects.length > 0) {
          this.flowDropMarker = {
            visible: true,
            x: (rects[0].left - stageRect.left) / scale,
            y: (rects[0].top - stageRect.top) / scale,
            h: Math.max(16, rects[0].height / scale),
          };
        }
      }
      return;
    }

    // 4. Arrastre de escuadras de Recorte (Crop)
    if (this.activeCropDir && this.isCropping) {
      const pctX = (dx / Math.max(1, this.cropStageBox.width)) * 100;
      const pctY = (dy / Math.max(1, this.cropStageBox.height)) * 100;
      const start = this.dragStart.crop;
      const minSpan = 12; // mínimo 12% visible

      if (this.activeCropDir === 'pan') {
        const spanW = 100 - start.left - start.right;
        const spanH = 100 - start.top - start.bottom;
        const newLeft = Math.max(0, Math.min(100 - spanW, start.left + pctX));
        const newTop = Math.max(0, Math.min(100 - spanH, start.top + pctY));
        this.cropPct = {
          left: newLeft,
          right: 100 - spanW - newLeft,
          top: newTop,
          bottom: 100 - spanH - newTop,
        };
        return;
      }

      const next = { ...start };
      if (this.activeCropDir.includes('w')) {
        next.left = Math.max(0, Math.min(100 - next.right - minSpan, start.left + pctX));
      }
      if (this.activeCropDir.includes('e')) {
        next.right = Math.max(0, Math.min(100 - next.left - minSpan, start.right - pctX));
      }
      if (this.activeCropDir.includes('n')) {
        next.top = Math.max(0, Math.min(100 - next.bottom - minSpan, start.top + pctY));
      }
      if (this.activeCropDir.includes('s')) {
        next.bottom = Math.max(0, Math.min(100 - next.top - minSpan, start.bottom - pctY));
      }
      this.cropPct = next;
    }
  }

  @HostListener('window:pointerup', ['$event'])
  onWindowPointerUp(event: PointerEvent): void {
    if (this.activeResizeDir) {
      this.activeResizeDir = null;
      this.isInteracting = false;
      this.syncOverlayBox();
      this.mutated.emit();
      return;
    }

    if (this.activeMoveMode) {
      const mode = this.activeMoveMode;
      this.activeMoveMode = null;
      this.isInteracting = false;
      this.snapGuideX = null;
      this.snapGuideY = null;

      if (mode === 'flow' && this.flowDropMarker.visible && this.targetFigure && this.editorElement) {
        this.flowDropMarker.visible = false;
        const dropRange = this.selectionService.caretRangeFromPointCompat(event.clientX, event.clientY);
        if (
          dropRange &&
          this.editorElement.contains(dropRange.startContainer) &&
          !this.targetFigure.contains(dropRange.startContainer)
        ) {
          if (this.currentWrap === 'inline') {
            dropRange.insertNode(this.targetFigure);
          } else {
            const targetBlock = this.selectionService.getClosestBlock(
              this.editorElement,
              dropRange.startContainer
            );
            if (targetBlock && targetBlock.parentNode) {
              targetBlock.parentNode.insertBefore(this.targetFigure, targetBlock);
            }
          }
        }
      }

      this.flowDropMarker.visible = false;
      this.syncOverlayBox();
      this.mutated.emit();
      return;
    }

    if (this.activeCropDir) {
      this.activeCropDir = null;
    }
  }
}
