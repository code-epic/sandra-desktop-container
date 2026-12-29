import {
  Component,
  EventEmitter,
  HostListener,
  Input,
  Output,
  ElementRef,
  ViewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';

export interface RulerGuideEvent {
  active: boolean;
  offsetPx: number;
  label: string;
}

@Component({
  selector: 'app-doc-ruler',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="sdc-ruler-shell" (pointerdown)="$event.stopPropagation()">
      <div class="sdc-ruler-track" #trackEl [style.width.px]="sheetWidthPx">
        <!-- Zona gris margen izquierdo -->
        <div class="ruler-margin-zone left" [style.width.px]="marginLeftPx"></div>

        <!-- Zona gris margen derecho -->
        <div class="ruler-margin-zone right" [style.width.px]="marginRightPx"></div>

        <!-- Marcas graduadas en centímetros (1 cm ≈ 37.795 px a 96 DPI) -->
        <div
          class="ruler-tick"
          *ngFor="let t of ticks"
          [class.major]="t.isMajor"
          [class.half]="t.isHalf"
          [style.left.px]="t.px">
          <span class="tick-num" *ngIf="t.isMajor && t.cm > 0">{{ t.cm }}</span>
        </div>

        <!-- Handle: Sangría de Primera Línea (triángulo superior estilo Word) -->
        <div
          class="ruler-handle first-line"
          [style.left.px]="marginLeftPx + firstLineIndentPx"
          title="Sangría de primera línea ({{ pxToCm(firstLineIndentPx) }} cm) — Arrastrar"
          (pointerdown)="startDrag($event, 'firstLine')">
          <span class="tri-down"></span>
        </div>

        <!-- Handle: Margen Izquierdo (triángulo inferior + base estilo Word) -->
        <div
          class="ruler-handle margin-left"
          [style.left.px]="marginLeftPx"
          title="Margen izquierdo ({{ pxToCm(marginLeftPx) }} cm) — Arrastrar"
          (pointerdown)="startDrag($event, 'left')">
          <span class="tri-up"></span>
          <span class="rect-base"></span>
        </div>

        <!-- Handle: Margen Derecho -->
        <div
          class="ruler-handle margin-right"
          [style.left.px]="sheetWidthPx - marginRightPx"
          title="Margen derecho ({{ pxToCm(marginRightPx) }} cm) — Arrastrar"
          (pointerdown)="startDrag($event, 'right')">
          <span class="tri-up"></span>
        </div>
      </div>
    </div>
  `,
  styles: [`
    .sdc-ruler-shell {
      display: flex;
      justify-content: center;
      align-items: center;
      background: #f1f5f9;
      border-bottom: 1px solid #cbd5e1;
      padding: 4px 24px;
      user-select: none;
      overflow: hidden;
    }
    .sdc-ruler-track {
      position: relative;
      height: 20px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 3px;
      box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.05);
      flex-shrink: 0;
    }
    .ruler-margin-zone {
      position: absolute;
      top: 0;
      bottom: 0;
      background: #e2e8f0;
      pointer-events: none;
    }
    .ruler-margin-zone.left {
      left: 0;
      border-right: 1px solid #94a3b8;
    }
    .ruler-margin-zone.right {
      right: 0;
      border-left: 1px solid #94a3b8;
    }
    .ruler-tick {
      position: absolute;
      bottom: 0;
      width: 1px;
      height: 4px;
      background: #94a3b8;
      pointer-events: none;
    }
    .ruler-tick.half {
      height: 7px;
      background: #64748b;
    }
    .ruler-tick.major {
      height: 10px;
      background: #475569;
    }
    .tick-num {
      position: absolute;
      bottom: 9px;
      left: -6px;
      width: 14px;
      text-align: center;
      font-size: 9px;
      font-weight: 700;
      font-family: 'Segoe UI', system-ui, sans-serif;
      color: #475569;
      line-height: 1;
    }
    .ruler-handle {
      position: absolute;
      transform: translateX(-50%);
      cursor: ew-resize;
      z-index: 6;
      width: 14px;
      display: flex;
      flex-direction: column;
      align-items: center;
    }
    .ruler-handle.first-line {
      top: -1px;
      height: 10px;
    }
    .ruler-handle.margin-left,
    .ruler-handle.margin-right {
      bottom: -1px;
      height: 11px;
      justify-content: flex-end;
    }
    .tri-down {
      width: 0;
      height: 0;
      border-left: 5px solid transparent;
      border-right: 5px solid transparent;
      border-top: 6px solid #2563eb;
    }
    .tri-up {
      width: 0;
      height: 0;
      border-left: 5px solid transparent;
      border-right: 5px solid transparent;
      border-bottom: 6px solid #0f172a;
    }
    .rect-base {
      width: 10px;
      height: 3px;
      background: #0f172a;
      margin-top: 1px;
    }
    .ruler-handle:hover .tri-up,
    .ruler-handle:hover .tri-down {
      filter: brightness(1.3);
    }
  `],
})
export class DocRulerComponent {
  @Input() sheetWidthPx = 816;
  @Input() marginLeftPx = 56;
  @Input() marginRightPx = 56;
  @Input() firstLineIndentPx = 0;
  @Input() zoomPct = 100;

  @Output() marginsChange = new EventEmitter<{
    marginLeftPx: number;
    marginRightPx: number;
    firstLineIndentPx: number;
    commit: boolean;
  }>();
  @Output() guideChange = new EventEmitter<RulerGuideEvent>();

  @ViewChild('trackEl') trackRef?: ElementRef<HTMLElement>;

  private readonly PX_PER_CM = 96 / 2.54; // 37.79527559 px
  private draggingMode: 'left' | 'right' | 'firstLine' | null = null;

  get ticks(): Array<{ px: number; cm: number; isMajor: boolean; isHalf: boolean }> {
    const stepMm25 = this.PX_PER_CM / 4; // marcas cada 0.25 cm estilo Word
    const list: Array<{ px: number; cm: number; isMajor: boolean; isHalf: boolean }> = [];
    const totalQuarterSteps = Math.floor(this.sheetWidthPx / stepMm25);
    for (let i = 1; i < totalQuarterSteps; i++) {
      list.push({
        px: Math.round(i * stepMm25 * 10) / 10,
        cm: Math.round(i / 4),
        isMajor: i % 4 === 0,
        isHalf: i % 2 === 0 && i % 4 !== 0,
      });
    }
    return list;
  }

  pxToCm(px: number): string {
    return ((px * 2.54) / 96).toFixed(2);
  }

  startDrag(event: PointerEvent, mode: 'left' | 'right' | 'firstLine'): void {
    event.preventDefault();
    event.stopPropagation();
    this.draggingMode = mode;
    (event.target as HTMLElement)?.setPointerCapture?.(event.pointerId);
    this.emitGuide(mode);
  }

  @HostListener('window:pointermove', ['$event'])
  onPointerMove(event: PointerEvent): void {
    if (!this.draggingMode || !this.trackRef?.nativeElement) return;
    const rect = this.trackRef.nativeElement.getBoundingClientRect();
    const scale = rect.width / Math.max(1, this.sheetWidthPx);
    const localX = (event.clientX - rect.left) / Math.max(0.25, scale);

    if (this.draggingMode === 'left') {
      const maxLeft = Math.max(40, this.sheetWidthPx - this.marginRightPx - 140);
      this.marginLeftPx = Math.round(Math.max(16, Math.min(maxLeft, localX)));
    } else if (this.draggingMode === 'right') {
      const rightFromEdge = this.sheetWidthPx - localX;
      const maxRight = Math.max(40, this.sheetWidthPx - this.marginLeftPx - 140);
      this.marginRightPx = Math.round(Math.max(16, Math.min(maxRight, rightFromEdge)));
    } else if (this.draggingMode === 'firstLine') {
      const delta = localX - this.marginLeftPx;
      this.firstLineIndentPx = Math.round(Math.max(0, Math.min(180, delta)));
    }

    this.emitGuide(this.draggingMode);
    this.marginsChange.emit({
      marginLeftPx: this.marginLeftPx,
      marginRightPx: this.marginRightPx,
      firstLineIndentPx: this.firstLineIndentPx,
      commit: false,
    });
  }

  @HostListener('window:pointerup')
  onPointerUp(): void {
    if (!this.draggingMode) return;
    this.draggingMode = null;
    this.guideChange.emit({ active: false, offsetPx: 0, label: '' });
    this.marginsChange.emit({
      marginLeftPx: this.marginLeftPx,
      marginRightPx: this.marginRightPx,
      firstLineIndentPx: this.firstLineIndentPx,
      commit: true,
    });
  }

  private emitGuide(mode: 'left' | 'right' | 'firstLine'): void {
    const offsetPx =
      mode === 'left'
        ? this.marginLeftPx
        : mode === 'right'
          ? this.sheetWidthPx - this.marginRightPx
          : this.marginLeftPx + this.firstLineIndentPx;
    const label =
      mode === 'left'
        ? `Margen izq: ${this.pxToCm(this.marginLeftPx)} cm`
        : mode === 'right'
          ? `Margen der: ${this.pxToCm(this.marginRightPx)} cm`
          : `Sangría 1ª línea: ${this.pxToCm(this.firstLineIndentPx)} cm`;
    this.guideChange.emit({ active: true, offsetPx, label });
  }
}
