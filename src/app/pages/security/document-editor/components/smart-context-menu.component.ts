import {
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
  ViewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  ActiveFormatState,
  ContextMenuState,
  ImageWrapMode,
  TableStylePreset,
} from '../models/document-model';

export interface ContextActionPayload {
  type: string;
  value?: any;
}

@Component({
  selector: 'app-smart-context-menu',
  standalone: true,
  imports: [CommonModule],
  template: `
    <!-- 1. FLOATING MINI-TOOLBAR (Estilo Microsoft Word 365 al seleccionar texto) -->
    <div
      #miniEl
      class="sdc-floating-mini-toolbar"
      *ngIf="miniToolbar.visible && !menu.visible"
      [style.left.px]="miniPosX"
      [style.top.px]="miniPosY"
      (pointerdown)="preventSelectionLoss($event)">
      <button
        type="button"
        class="mini-btn"
        [class.active]="activeFormat?.bold"
        (click)="emit('format', 'bold')"
        title="Negrita (Ctrl+B)">
        <i class="fas fa-bold"></i>
      </button>
      <button
        type="button"
        class="mini-btn"
        [class.active]="activeFormat?.italic"
        (click)="emit('format', 'italic')"
        title="Cursiva (Ctrl+I)">
        <i class="fas fa-italic"></i>
      </button>
      <button
        type="button"
        class="mini-btn"
        [class.active]="activeFormat?.underline"
        (click)="emit('format', 'underline')"
        title="Subrayado (Ctrl+U)">
        <i class="fas fa-underline"></i>
      </button>
      <button
        type="button"
        class="mini-btn"
        [class.active]="activeFormat?.strike"
        (click)="emit('format', 'strikeThrough')"
        title="Tachado">
        <i class="fas fa-strikethrough"></i>
      </button>
      <span class="mini-sep"></span>
      <button type="button" class="mini-btn" (click)="emit('fontSizeDelta', -1)" title="Reducir tamaño">
        A<sup style="font-size:8px">−</sup>
      </button>
      <span class="mini-pt">{{ activeFormat?.fontSizePt || 11 }}</span>
      <button type="button" class="mini-btn" (click)="emit('fontSizeDelta', 1)" title="Aumentar tamaño">
        A<sup style="font-size:8px">+</sup>
      </button>
      <span class="mini-sep"></span>
      <button
        type="button"
        class="mini-btn highlight-dot"
        (click)="emit('highlight', '#fef08a')"
        title="Resaltar amarillo">
        <i class="fas fa-highlighter" style="color: #ca8a04;"></i>
      </button>
      <button
        type="button"
        class="mini-btn"
        (click)="emit('highlight', 'transparent')"
        title="Quitar resaltado / formato">
        <i class="fas fa-eraser"></i>
      </button>
      <span class="mini-sep"></span>
      <button type="button" class="mini-btn" (click)="emit('blockTag', 'H2')" title="Convertir en Título">
        H2
      </button>
      <button type="button" class="mini-btn" (click)="emit('callout', 'info')" title="Convertir en Bloque Destacado">
        <i class="fas fa-comment-alt"></i>
      </button>
      <button type="button" class="mini-btn" (click)="emit('link')" title="Insertar enlace">
        <i class="fas fa-link"></i>
      </button>
    </div>

    <!-- 2. MENÚ CONTEXTUAL INTELIGENTE SENSIBLE A LOS 6 CONTEXTOS -->
    <div
      #menuEl
      class="sdc-smart-ctx-menu"
      *ngIf="menu.visible"
      [style.left.px]="positionedX"
      [style.top.px]="positionedY"
      (pointerdown)="preventSelectionLoss($event)"
      (contextmenu)="$event.preventDefault()">

      <!-- Cinta rápida superior de formato cuando hay texto seleccionado o cursor en texto/tabla -->
      <div
        class="ctx-quick-strip"
        *ngIf="menu.kind === 'selection' || menu.kind === 'caret' || menu.kind === 'table'">
        <button type="button" [class.active]="activeFormat?.bold" (click)="emit('format', 'bold')" title="Negrita">
          <i class="fas fa-bold"></i>
        </button>
        <button type="button" [class.active]="activeFormat?.italic" (click)="emit('format', 'italic')" title="Cursiva">
          <i class="fas fa-italic"></i>
        </button>
        <button type="button" [class.active]="activeFormat?.underline" (click)="emit('format', 'underline')" title="Subrayado">
          <i class="fas fa-underline"></i>
        </button>
        <button type="button" (click)="emit('highlight', '#fef08a')" title="Resaltar">
          <i class="fas fa-highlighter" style="color: #ca8a04;"></i>
        </button>
        <button type="button" (click)="emit('format', 'justifyLeft')" title="Alinear izquierda">
          <i class="fas fa-align-left"></i>
        </button>
        <button type="button" (click)="emit('format', 'justifyCenter')" title="Centrar">
          <i class="fas fa-align-center"></i>
        </button>
        <button type="button" (click)="emit('format', 'justifyFull')" title="Justificar">
          <i class="fas fa-align-justify"></i>
        </button>
        <button type="button" (click)="emit('clearFormat')" title="Limpiar formato">
          <i class="fas fa-remove-format"></i>
        </button>
      </div>

      <!-- CONTEXTO A: TEXTO SELECCIONADO -->
      <ng-container *ngIf="menu.kind === 'selection'">
        <button type="button" class="ctx-item" (click)="emit('clipboard', 'cut')">
          <i class="fas fa-cut"></i> <span>Cortar</span> <kbd>Ctrl+X</kbd>
        </button>
        <button type="button" class="ctx-item" (click)="emit('clipboard', 'copy')">
          <i class="fas fa-copy"></i> <span>Copiar</span> <kbd>Ctrl+C</kbd>
        </button>
        <button type="button" class="ctx-item" (click)="emit('clipboard', 'pastePlain')">
          <i class="fas fa-paste"></i> <span>Pegar sin formato</span> <kbd>Ctrl+⇧+V</kbd>
        </button>
        <div class="ctx-sep"></div>
        <div class="ctx-section-title">Transformar Selección</div>
        <button type="button" class="ctx-item" (click)="emit('blockTag', 'H1')">
          <i class="fas fa-heading"></i> <span>Título Principal (H1)</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('blockTag', 'H2')">
          <i class="fas fa-heading" style="font-size:11px"></i> <span>Subtítulo de Sección (H2)</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('callout', 'info')">
          <i class="fas fa-info-circle" style="color:#2563eb"></i> <span>Envolver en Bloque Informativo</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('callout', 'warning')">
          <i class="fas fa-exclamation-triangle" style="color:#d97706"></i> <span>Envolver en Aviso / Atención</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('link')">
          <i class="fas fa-link"></i> <span>Insertar Hipervínculo...</span>
        </button>
      </ng-container>

      <!-- CONTEXTO B: CURSOR VACÍO (PÁRRAFO) -->
      <ng-container *ngIf="menu.kind === 'caret'">
        <button type="button" class="ctx-item" (click)="emit('clipboard', 'paste')">
          <i class="fas fa-clipboard"></i> <span>Pegar</span> <kbd>Ctrl+V</kbd>
        </button>
        <button type="button" class="ctx-item" (click)="emit('clipboard', 'pastePlain')">
          <i class="fas fa-file-alt"></i> <span>Pegar solo texto</span> <kbd>Ctrl+⇧+V</kbd>
        </button>
        <div class="ctx-sep"></div>
        <div class="ctx-section-title">Insertar en Cursor</div>
        <button type="button" class="ctx-item" (click)="emit('insertTable', { rows: 3, cols: 3 })">
          <i class="fas fa-table" style="color:#0f766e"></i> <span>Tabla Institucional 3 × 3</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('insertImage')">
          <i class="fas fa-image" style="color:#2563eb"></i> <span>Imagen desde equipo...</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('callout', 'info')">
          <i class="fas fa- bullhorn fa-bookmark" style="color:#2563eb"></i> <span>Bloque Callout Destacado</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('insertSignature')">
          <i class="fas fa-signature" style="color:#334155"></i> <span>Bloque de Firma Oficial</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('insertStamp', 'VERIFICADO')">
          <i class="fas fa-stamp" style="color:#15803d"></i> <span>Sello Húmedo Institucional</span>
        </button>
        <div class="ctx-sep" *ngIf="isDocumentMode"></div>
        <button type="button" class="ctx-item" *ngIf="isDocumentMode" (click)="emit('insertPageBreak')">
          <i class="fas fa-file-medical" style="color:#16a34a"></i> <span>Nueva Página</span> <kbd>Ctrl+↵</kbd>
        </button>
        <button type="button" class="ctx-item" *ngIf="isDocumentMode" (click)="emit('insertSectionBreak', 'landscape')">
          <i class="fas fa-arrows-alt-h" style="color:#7c3aed"></i> <span>Nueva Sección Horizontal</span>
        </button>
      </ng-container>

      <!-- CONTEXTO C: TABLA (Consciente de colspan / rowspan) -->
      <ng-container *ngIf="menu.kind === 'table'">
        <div class="ctx-section-title">Filas y Columnas</div>
        <button type="button" class="ctx-item" (click)="emit('table', 'insertRowAbove')">
          <i class="fas fa-arrow-up"></i> <span>Insertar fila arriba</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('table', 'insertRowBelow')">
          <i class="fas fa-arrow-down"></i> <span>Insertar fila debajo</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('table', 'insertColLeft')">
          <i class="fas fa-arrow-left"></i> <span>Insertar columna a la izquierda</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('table', 'insertColRight')">
          <i class="fas fa-arrow-right"></i> <span>Insertar columna a la derecha</span>
        </button>
        <div class="ctx-sep"></div>
        <div class="ctx-section-title">Celdas y Diseño</div>
        <button type="button" class="ctx-item" (click)="emit('table', 'mergeRight')">
          <i class="fas fa-compress-arrows-alt"></i> <span>Combinar con celda derecha</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('table', 'splitCell')">
          <i class="fas fa-expand-arrows-alt"></i> <span>Dividir celda</span>
        </button>
        <div class="ctx-color-row">
          <span>Sombreado:</span>
          <button type="button" class="swatch" style="background:#ffffff" (click)="emit('cellBg', 'transparent')" title="Sin fondo"></button>
          <button type="button" class="swatch" style="background:#f1f5f9" (click)="emit('cellBg', '#f1f5f9')" title="Gris claro"></button>
          <button type="button" class="swatch" style="background:#dbeafe" (click)="emit('cellBg', '#dbeafe')" title="Azul suave"></button>
          <button type="button" class="swatch" style="background:#dcfce7" (click)="emit('cellBg', '#dcfce7')" title="Verde suave"></button>
          <button type="button" class="swatch" style="background:#fef3c7" (click)="emit('cellBg', '#fef3c7')" title="Ámbar suave"></button>
          <button type="button" class="swatch" style="background:#fee2e2" (click)="emit('cellBg', '#fee2e2')" title="Rojo suave"></button>
        </div>
        <div class="ctx-color-row">
          <span>Estilo:</span>
          <button type="button" class="preset-chip" (click)="emitTablePreset('institutional')">Oficial</button>
          <button type="button" class="preset-chip" (click)="emitTablePreset('zebra')">Zebra</button>
          <button type="button" class="preset-chip" (click)="emitTablePreset('minimal')">Limpio</button>
        </div>
        <div class="ctx-sep"></div>
        <button type="button" class="ctx-item danger" (click)="emit('table', 'deleteRow')">
          <i class="fas fa-minus-circle"></i> <span>Eliminar fila</span>
        </button>
        <button type="button" class="ctx-item danger" (click)="emit('table', 'deleteCol')">
          <i class="fas fa-minus-square"></i> <span>Eliminar columna</span>
        </button>
        <button type="button" class="ctx-item danger" (click)="emit('table', 'deleteTable')">
          <i class="fas fa-trash-alt"></i> <span>Eliminar tabla completa</span>
        </button>
      </ng-container>

      <!-- CONTEXTO D: IMAGEN / FIGURA -->
      <ng-container *ngIf="menu.kind === 'image'">
        <div class="ctx-section-title">Imagen Seleccionada</div>
        <button type="button" class="ctx-item" (click)="emit('imageCrop')">
          <i class="fas fa-crop-alt" style="color:#16a34a"></i> <span>Recortar imagen a mano (Crop)</span>
        </button>
        <div class="ctx-sep"></div>
        <div class="ctx-section-title">Ajuste de Texto (Text Wrapping)</div>
        <button type="button" class="ctx-item" (click)="emitWrap('inline')">
          <i class="fas fa-grip-lines"></i> <span>En línea con el texto</span>
        </button>
        <button type="button" class="ctx-item" (click)="emitWrap('square-left')">
          <i class="fas fa-indent"></i> <span>Cuadrado a la izquierda (flujo der.)</span>
        </button>
        <button type="button" class="ctx-item" (click)="emitWrap('square-right')">
          <i class="fas fa-outdent"></i> <span>Cuadrado a la derecha (flujo izq.)</span>
        </button>
        <button type="button" class="ctx-item" (click)="emitWrap('top-bottom')">
          <i class="fas fa-arrows-alt-v"></i> <span>Arriba y abajo (centrado)</span>
        </button>
        <button type="button" class="ctx-item" (click)="emitWrap('behind-text')">
          <i class="fas fa-layer-group"></i> <span>Detrás del texto (Sello / Firma)</span>
        </button>
        <button type="button" class="ctx-item" (click)="emitWrap('front-text')">
          <i class="fas fa-clone"></i> <span>Delante del texto (Flotante libre)</span>
        </button>
        <div class="ctx-sep"></div>
        <button type="button" class="ctx-item" (click)="emit('imageCaption')">
          <i class="fas fa-closed-captioning"></i> <span>Añadir / Editar pie de imagen</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('imageResetSize')">
          <i class="fas fa-compress"></i> <span>Restaurar proporción original</span>
        </button>
        <button type="button" class="ctx-item danger" (click)="emit('imageDelete')">
          <i class="fas fa-trash-alt"></i> <span>Eliminar imagen</span>
        </button>
      </ng-container>

      <!-- CONTEXTO E: ENCABEZADO / PIE DE PÁGINA -->
      <ng-container *ngIf="menu.kind === 'header-footer'">
        <div class="ctx-section-title">
          {{ menu.headerFooterZone === 'header' ? 'Encabezado de Página' : 'Pie de Página' }}
        </div>
        <button type="button" class="ctx-item" (click)="emit('editHeaderFooter', menu.headerFooterZone)">
          <i class="fas fa-pen"></i> <span>Editar texto in-situ</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('toggleFirstPageDiff')">
          <i class="fas fa-file"></i> <span>Alternar "Primera página diferente"</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('togglePageNumbers')">
          <i class="fas fa-list-ol"></i> <span>Mostrar / Ocultar numeración Página X de Y</span>
        </button>
        <div class="ctx-sep"></div>
        <button type="button" class="ctx-item danger" (click)="emit('disableHeaderFooter', menu.headerFooterZone)">
          <i class="fas fa-eye-slash"></i> <span>Ocultar zona</span>
        </button>
      </ng-container>

      <!-- CONTEXTO F: SALTO DE PÁGINA / SECCIÓN -->
      <ng-container *ngIf="menu.kind === 'page-break'">
        <div class="ctx-section-title">Salto de Página / Sección</div>
        <button type="button" class="ctx-item" (click)="emit('breakOrientation', 'portrait')">
          <i class="fas fa-file-alt"></i> <span>Sección siguiente: Vertical</span>
        </button>
        <button type="button" class="ctx-item" (click)="emit('breakOrientation', 'landscape')">
          <i class="fas fa-file-alt" style="transform:rotate(90deg)"></i> <span>Sección siguiente: Horizontal</span>
        </button>
        <div class="ctx-sep"></div>
        <button type="button" class="ctx-item danger" (click)="emit('deleteBreak')">
          <i class="fas fa-trash-alt"></i> <span>Eliminar salto y unir páginas</span>
        </button>
      </ng-container>
    </div>
  `,
  styles: [`
    .sdc-floating-mini-toolbar {
      position: fixed;
      z-index: 10120;
      display: inline-flex;
      align-items: center;
      gap: 2px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 9px;
      padding: 4px 6px;
      box-shadow: 0 10px 26px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.08);
      transform: translate(-50%, -100%);
      animation: sdcPopIn 0.12s ease-out;
    }
    .mini-btn {
      width: 26px;
      height: 26px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: #334155;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background 0.12s ease, color 0.12s ease;
    }
    .mini-btn:hover {
      background: #f1f5f9;
      color: #0f172a;
    }
    .mini-btn.active {
      background: #dcfce7;
      color: #15803d;
    }
    .mini-pt {
      font-size: 11px;
      font-weight: 700;
      color: #475569;
      padding: 0 3px;
      min-width: 18px;
      text-align: center;
    }
    .mini-sep {
      width: 1px;
      height: 16px;
      background: #e2e8f0;
      margin: 0 3px;
    }

    .sdc-smart-ctx-menu {
      position: fixed;
      z-index: 10150;
      min-width: 242px;
      max-width: 280px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 11px;
      padding: 6px;
      box-shadow: 0 18px 42px rgba(15, 23, 42, 0.22), 0 4px 10px rgba(15, 23, 42, 0.08);
      display: flex;
      flex-direction: column;
      gap: 2px;
      animation: sdcPopIn 0.11s ease-out;
      user-select: none;
    }
    .ctx-quick-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 2px;
      padding: 3px 4px 6px;
      margin-bottom: 3px;
      border-bottom: 1px solid #e2e8f0;
    }
    .ctx-quick-strip button {
      width: 27px;
      height: 26px;
      border: none;
      border-radius: 6px;
      background: #f8fafc;
      color: #334155;
      font-size: 12px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .ctx-quick-strip button:hover {
      background: #e2e8f0;
      color: #0f172a;
    }
    .ctx-quick-strip button.active {
      background: #dcfce7;
      color: #15803d;
    }
    .ctx-section-title {
      font-size: 10px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.6px;
      color: #64748b;
      padding: 4px 9px 2px;
    }
    .ctx-item {
      border: none;
      background: transparent;
      padding: 6px 9px;
      border-radius: 7px;
      font-size: 12.5px;
      font-weight: 600;
      color: #1e293b;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 9px;
      text-align: left;
      width: 100%;
    }
    .ctx-item i {
      width: 15px;
      text-align: center;
      color: #475569;
      font-size: 12px;
    }
    .ctx-item span {
      flex: 1;
    }
    .ctx-item kbd {
      font-size: 10px;
      font-weight: 700;
      color: #94a3b8;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 4px;
      padding: 1px 4px;
      font-family: inherit;
    }
    .ctx-item:hover {
      background: #f1f5f9;
    }
    .ctx-item.danger {
      color: #dc2626;
    }
    .ctx-item.danger i {
      color: #dc2626;
    }
    .ctx-item.danger:hover {
      background: #fef2f2;
    }
    .ctx-sep {
      height: 1px;
      background: #e2e8f0;
      margin: 3px 4px;
    }
    .ctx-color-row {
      display: flex;
      align-items: center;
      gap: 5px;
      padding: 4px 9px;
      font-size: 11.5px;
      font-weight: 600;
      color: #475569;
    }
    .ctx-color-row span {
      margin-right: auto;
    }
    .swatch {
      width: 18px;
      height: 18px;
      border-radius: 4px;
      border: 1px solid #cbd5e1;
      cursor: pointer;
      padding: 0;
    }
    .swatch:hover {
      transform: scale(1.15);
      border-color: #334155;
    }
    .preset-chip {
      border: 1px solid #cbd5e1;
      background: #f8fafc;
      color: #334155;
      border-radius: 5px;
      padding: 2px 7px;
      font-size: 11px;
      font-weight: 700;
      cursor: pointer;
    }
    .preset-chip:hover {
      background: #e2e8f0;
    }
    @keyframes sdcPopIn {
      from { opacity: 0; transform: scale(0.96); }
      to { opacity: 1; transform: scale(1); }
    }
  `],
})
export class SmartContextMenuComponent implements OnChanges {
  @Input() menu: ContextMenuState = {
    visible: false,
    x: 0,
    y: 0,
    kind: 'caret',
    targetCell: null,
    targetFigure: null,
    targetImage: null,
    targetBreak: null,
    headerFooterZone: null,
  };
  @Input() miniToolbar: { visible: boolean; x: number; y: number } = {
    visible: false,
    x: 0,
    y: 0,
  };
  @Input() activeFormat: ActiveFormatState | null = null;
  @Input() isDocumentMode = true;

  @Output() action = new EventEmitter<ContextActionPayload>();
  @Output() closed = new EventEmitter<void>();

  @ViewChild('menuEl') menuRef?: ElementRef<HTMLElement>;
  @ViewChild('miniEl') miniRef?: ElementRef<HTMLElement>;

  positionedX = 0;
  positionedY = 0;
  miniPosX = 0;
  miniPosY = 0;

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['menu'] && this.menu.visible) {
      this.positionedX = this.menu.x;
      this.positionedY = this.menu.y;
      setTimeout(() => this.clampAndFlipToViewport(), 0);
    }
    if (changes['miniToolbar'] && this.miniToolbar.visible) {
      this.miniPosX = this.miniToolbar.x;
      this.miniPosY = this.miniToolbar.y;
      setTimeout(() => this.alignMiniToolbarToContainer(), 0);
    }
  }

  preventSelectionLoss(event: PointerEvent | MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
  }

  emit(type: string, value?: any): void {
    this.action.emit({ type, value });
  }

  emitWrap(wrap: ImageWrapMode): void {
    this.action.emit({ type: 'imageWrap', value: wrap });
  }

  emitTablePreset(preset: TableStylePreset): void {
    this.action.emit({ type: 'tablePreset', value: preset });
  }

  @HostListener('window:keydown', ['$event'])
  onEscape(event: KeyboardEvent): void {
    if (event.key === 'Escape' && (this.menu.visible || this.miniToolbar.visible)) {
      this.closed.emit();
    }
  }

  private getContainingBlockOffset(el?: HTMLElement): { left: number; top: number } {
    const parent = el?.offsetParent as HTMLElement | null;
    if (!parent || parent === document.body || parent === document.documentElement) {
      return { left: 0, top: 0 };
    }
    const r = parent.getBoundingClientRect();
    return { left: r.left, top: r.top };
  }

  private alignMiniToolbarToContainer(): void {
    const el = this.miniRef?.nativeElement;
    const off = this.getContainingBlockOffset(el);
    this.miniPosX = Math.max(8, this.miniToolbar.x - off.left);
    this.miniPosY = Math.max(8, this.miniToolbar.y - off.top);
  }

  private clampAndFlipToViewport(): void {
    const el = this.menuRef?.nativeElement;
    const off = this.getContainingBlockOffset(el);
    const w = el?.offsetWidth || 256;
    const h = el?.offsetHeight || 310;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let vx = this.menu.x;
    let vy = this.menu.y;

    if (vx + w > vw - 12) {
      vx = Math.max(12, this.menu.x - w);
    }
    if (vy + h > vh - 12) {
      vy = Math.max(12, this.menu.y - h);
    }

    this.positionedX = Math.max(8, vx - off.left);
    this.positionedY = Math.max(8, vy - off.top);
  }
}
