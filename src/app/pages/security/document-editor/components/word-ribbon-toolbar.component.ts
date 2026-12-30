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
import { FormsModule } from '@angular/forms';
import {
  ActiveFormatState,
  CalloutTone,
  DocLayoutMeta,
  DocMarginPreset,
  DocOrientation,
  DocPageSize,
  ImageWrapMode,
  RibbonTab,
  SecurityClassification,
  TableStylePreset,
} from '../models/document-model';

export interface RibbonCommandEvent {
  cmd: string;
  payload?: any;
}

@Component({
  selector: 'app-word-ribbon-toolbar',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
    <div class="sdc-ribbon-container" [class.doc-mode]="layout.isDocumentMode" (pointerdown)="onToolbarPointerDown($event)">

      <!-- FILA 1: PESTAÑAS CONTEXTUALES ESTILO MICROSOFT WORD MODERNO (Solo en Modo Documento) -->
      <div class="sdc-ribbon-tabs" *ngIf="layout.isDocumentMode">
        <div class="tabs-left">
          <button
            type="button"
            class="ribbon-tab"
            [class.active]="activeTab === 'home'"
            (click)="selectTab('home')">
            Inicio
          </button>
          <button
            type="button"
            class="ribbon-tab"
            [class.active]="activeTab === 'insert'"
            (click)="selectTab('insert')">
            Insertar
          </button>
          <button
            type="button"
            class="ribbon-tab"
            [class.active]="activeTab === 'layout'"
            (click)="selectTab('layout')">
            Disposición
          </button>
          <button
            type="button"
            class="ribbon-tab"
            [class.active]="activeTab === 'security'"
            (click)="selectTab('security')">
            Sellos y Seguridad
          </button>

          <!-- Pestaña Contextual Automática: Diseño de Tabla (0px layout shift) -->
          <button
            type="button"
            class="ribbon-tab contextual-table"
            *ngIf="activeFormat?.inTable"
            [class.active]="activeTab === 'table'"
            (click)="selectTab('table')">
            <i class="fas fa-table"></i> Diseño de Tabla
          </button>

          <!-- Pestaña Contextual Automática: Formato de Imagen (0px layout shift) -->
          <button
            type="button"
            class="ribbon-tab contextual-image"
            *ngIf="activeFormat?.selectedFigure"
            [class.active]="activeTab === 'image'"
            (click)="selectTab('image')">
            <i class="fas fa-image"></i> Formato de Imagen
          </button>
        </div>

        <div class="tabs-right">
          <button
            type="button"
            class="q-btn"
            [disabled]="!canUndo"
            (click)="fire('undo')"
            title="Deshacer (Ctrl+Z)">
            <i class="fas fa-undo"></i>
          </button>
          <button
            type="button"
            class="q-btn"
            [disabled]="!canRedo"
            (click)="fire('redo')"
            title="Rehacer (Ctrl+Y)">
            <i class="fas fa-redo"></i>
          </button>
          <span class="v-sep"></span>
          <button
            type="button"
            class="q-btn"
            [class.active]="layout.showFormattingMarks"
            (click)="fire('toggleFormattingMarks')"
            title="Mostrar marcas de párrafo y saltos (¶)">
            <i class="fas fa-paragraph"></i>
          </button>
          <button
            type="button"
            class="q-btn"
            [class.active]="layout.showRuler"
            (click)="fire('toggleRuler')"
            title="Mostrar / Ocultar Regla">
            <i class="fas fa-ruler-horizontal"></i>
          </button>

          <!-- Menú PDF (Estándar + Blindado .SSE) -->
          <div class="pop-anchor">
            <button
              type="button"
              class="pdf-split-btn"
              [disabled]="isGeneratingPdf"
              (click)="togglePopover('pdf', $event)">
              <i
                class="fas"
                [class.fa-file-pdf]="!isGeneratingPdf"
                [class.fa-circle-notch]="isGeneratingPdf"
                [class.fa-spin]="isGeneratingPdf"></i>
              <span>PDF</span>
              <i class="fas fa-chevron-down caret-xs"></i>
            </button>
            <div class="ribbon-popover right-align" *ngIf="openPopover === 'pdf'">
              <button type="button" class="pop-item" (click)="fireAndClose('exportPdf', { mode: 'preview' })">
                <i class="fas fa-eye" style="color:#16a34a"></i>
                <div>
                  <strong>Previsualizar PDF</strong>
                  <small>Abrir documento paginado en Visor Sandra</small>
                </div>
              </button>
              <button type="button" class="pop-item" (click)="fireAndClose('exportPdf', { mode: 'sse-attach' })">
                <i class="fas fa-shield-alt" style="color:#1e3a8a"></i>
                <div>
                  <strong>Generar PDF Blindado (.SSE) y Adjuntar</strong>
                  <small>Aplica sello SDC-Seal + PIN y lo anexa al correo</small>
                </div>
              </button>
            </div>
          </div>

          <button
            type="button"
            class="q-btn"
            [class.active]="isFullscreen"
            (click)="fire('toggleFullscreen')"
            [title]="isFullscreen ? 'Salir de pantalla completa' : 'Ampliar editor a pantalla completa'">
            <i class="fas" [class.fa-expand]="!isFullscreen" [class.fa-compress]="isFullscreen"></i>
          </button>
          <button
            type="button"
            class="q-btn close-doc"
            (click)="fire('exitDocumentMode')"
            title="Volver a vista compacta de correo">
            <i class="fas fa-times"></i>
          </button>
        </div>
      </div>

      <!-- FILA 2: CINTA DE COMANDOS CONTEXTUAL (Altura fija = 0 layout shift) -->
      <div class="sdc-ribbon-commands">

        <!-- PESTAÑA INICIO (También usada como barra única cuando !isDocumentMode) -->
        <ng-container *ngIf="!layout.isDocumentMode || activeTab === 'home'">
          <!-- Selector de Plantillas Institucionales -->
          <div class="pop-anchor">
            <button type="button" class="cmd-pill" (click)="togglePopover('templates', $event)" title="Cargar plantilla oficial">
              <i class="fas fa-file-signature" style="color:#0f766e"></i>
              <span>Plantillas</span>
              <i class="fas fa-chevron-down caret-xs"></i>
            </button>
            <div class="ribbon-popover" *ngIf="openPopover === 'templates'">
              <div class="pop-header">Formatos Institucionales</div>
              <button type="button" class="pop-item" (click)="fireAndClose('applyTemplate', 'PUNTO_CUENTA')">
                <i class="fas fa-stamp"></i> <span>Punto de Cuenta Oficial</span>
              </button>
              <button type="button" class="pop-item" (click)="fireAndClose('applyTemplate', 'MEMO')">
                <i class="fas fa-file-alt"></i> <span>Memorándum Interno</span>
              </button>
              <button type="button" class="pop-item" (click)="fireAndClose('applyTemplate', 'RADIOGRAMA')">
                <i class="fas fa-broadcast-tower"></i> <span>Radiograma Seguro</span>
              </button>
              <button type="button" class="pop-item" (click)="fireAndClose('applyTemplate', 'COMUNICADO')">
                <i class="fas fa-bullhorn"></i> <span>Comunicado Oficial</span>
              </button>
              <button type="button" class="pop-item" (click)="fireAndClose('applyTemplate', 'REUNION')">
                <i class="fas fa-users"></i> <span>Acta de Reunión</span>
              </button>
              <button type="button" class="pop-item" (click)="fireAndClose('applyTemplate', 'CAMPAÑA')">
                <i class="fas fa-project-diagram"></i> <span>Plan Operativo / Campaña</span>
              </button>
            </div>
          </div>

          <span class="v-sep"></span>

          <!-- Estilo de bloque -->
          <select
            class="ribbon-select style-sel allow-focus"
            [ngModel]="activeFormat?.blockTag || 'P'"
            (ngModelChange)="fire('blockTag', $event)"
            title="Estilo de párrafo">
            <option value="P">Normal</option>
            <option value="H1">Título 1</option>
            <option value="H2">Título 2</option>
            <option value="H3">Subtítulo (H3)</option>
            <option value="BLOCKQUOTE">Cita Oficial</option>
          </select>

          <!-- Fuente -->
          <select
            class="ribbon-select font-sel allow-focus"
            [ngModel]="normalizedFont"
            (ngModelChange)="fire('fontFamily', $event)"
            title="Tipografía">
            <option value="Segoe UI">Segoe UI</option>
            <option value="Arial">Arial</option>
            <option value="Georgia">Georgia (Serif)</option>
            <option value="Times New Roman">Times New Roman</option>
            <option value="Verdana">Verdana</option>
            <option value="Courier New">Courier New</option>
          </select>

          <!-- Tamaño real en pt -->
          <select
            class="ribbon-select size-sel allow-focus"
            [ngModel]="activeFormat?.fontSizePt || 11"
            (ngModelChange)="fire('fontSizePt', +$event)"
            title="Tamaño de fuente (pt)">
            <option *ngFor="let s of fontSizesPt" [ngValue]="s">{{ s }} pt</option>
          </select>

          <span class="v-sep"></span>

          <!-- Formato inline -->
          <div class="btn-cluster">
            <button type="button" class="cmd-icon" [class.active]="activeFormat?.bold" (click)="fire('format', 'bold')" title="Negrita (Ctrl+B)">
              <i class="fas fa-bold"></i>
            </button>
            <button type="button" class="cmd-icon" [class.active]="activeFormat?.italic" (click)="fire('format', 'italic')" title="Cursiva (Ctrl+I)">
              <i class="fas fa-italic"></i>
            </button>
            <button type="button" class="cmd-icon" [class.active]="activeFormat?.underline" (click)="fire('format', 'underline')" title="Subrayado (Ctrl+U)">
              <i class="fas fa-underline"></i>
            </button>
            <button type="button" class="cmd-icon" [class.active]="activeFormat?.strike" (click)="fire('format', 'strikeThrough')" title="Tachado">
              <i class="fas fa-strikethrough"></i>
            </button>

            <!-- Color de texto -->
            <div class="pop-anchor">
              <button type="button" class="cmd-icon" (click)="togglePopover('textColor', $event)" title="Color de fuente">
                <i class="fas fa-font" [style.borderBottom]="'3px solid ' + currentTextColor"></i>
              </button>
              <div class="ribbon-popover palette-pop" *ngIf="openPopover === 'textColor'">
                <div class="pop-header">Color de Texto</div>
                <div class="swatch-grid">
                  <button
                    type="button"
                    class="color-dot"
                    *ngFor="let c of textColors"
                    [style.background]="c"
                    (click)="currentTextColor = c; fireAndClose('textColor', c)"></button>
                </div>
              </div>
            </div>

            <!-- Resaltador -->
            <div class="pop-anchor">
              <button type="button" class="cmd-icon" (click)="togglePopover('highlight', $event)" title="Color de resaltado">
                <i class="fas fa-highlighter" style="color:#ca8a04"></i>
              </button>
              <div class="ribbon-popover palette-pop" *ngIf="openPopover === 'highlight'">
                <div class="pop-header">Resaltador</div>
                <div class="swatch-grid">
                  <button
                    type="button"
                    class="color-dot"
                    *ngFor="let h of highlightColors"
                    [style.background]="h === 'transparent' ? '#ffffff' : h"
                    (click)="fireAndClose('highlight', h)"
                    [title]="h === 'transparent' ? 'Sin resaltado' : h"></button>
                </div>
              </div>
            </div>
          </div>

          <span class="v-sep"></span>

          <!-- Alineación -->
          <div class="btn-cluster">
            <button type="button" class="cmd-icon" [class.active]="activeFormat?.align === 'left'" (click)="fire('format', 'justifyLeft')" title="Alinear izquierda (Ctrl+Q)">
              <i class="fas fa-align-left"></i>
            </button>
            <button type="button" class="cmd-icon" [class.active]="activeFormat?.align === 'center'" (click)="fire('format', 'justifyCenter')" title="Centrar (Ctrl+T)">
              <i class="fas fa-align-center"></i>
            </button>
            <button type="button" class="cmd-icon" [class.active]="activeFormat?.align === 'right'" (click)="fire('format', 'justifyRight')" title="Alinear derecha (Ctrl+D)">
              <i class="fas fa-align-right"></i>
            </button>
            <button type="button" class="cmd-icon" [class.active]="activeFormat?.align === 'justify'" (click)="fire('format', 'justifyFull')" title="Justificar (Ctrl+J)">
              <i class="fas fa-align-justify"></i>
            </button>
          </div>

          <!-- Interlineado -->
          <div class="pop-anchor" *ngIf="layout.isDocumentMode">
            <button type="button" class="cmd-icon" (click)="togglePopover('lineHeight', $event)" title="Interlineado">
              <i class="fas fa-arrows-alt-v"></i>
            </button>
            <div class="ribbon-popover compact-pop" *ngIf="openPopover === 'lineHeight'">
              <div class="pop-header">Interlineado</div>
              <button type="button" class="pop-item" *ngFor="let lh of ['1.0', '1.15', '1.5', '2.0']" (click)="fireAndClose('lineHeight', lh)">
                <span>{{ lh }}</span>
              </button>
            </div>
          </div>

          <span class="v-sep"></span>

          <!-- Listas y Sangría -->
          <div class="btn-cluster">
            <button type="button" class="cmd-icon" [class.active]="activeFormat?.inList === 'ul'" (click)="fire('format', 'insertUnorderedList')" title="Viñetas">
              <i class="fas fa-list-ul"></i>
            </button>
            <button type="button" class="cmd-icon" [class.active]="activeFormat?.inList === 'ol'" (click)="fire('format', 'insertOrderedList')" title="Lista numerada">
              <i class="fas fa-list-ol"></i>
            </button>
            <button type="button" class="cmd-icon" [class.active]="activeFormat?.inList === 'tree'" (click)="fire('insertHierarchicalList')" title="Lista jerárquica (1, 1.1, 1.1.1 — Tab anida)">
              <i class="fas fa-sitemap"></i>
            </button>
            <button type="button" class="cmd-icon" (click)="fire('format', 'outdent')" title="Disminuir sangría">
              <i class="fas fa-outdent"></i>
            </button>
            <button type="button" class="cmd-icon" (click)="fire('format', 'indent')" title="Aumentar sangría">
              <i class="fas fa-indent"></i>
            </button>
          </div>

          <!-- En modo correo compacto (!isDocumentMode): selector Workflow + botón activar Modo Documento -->
          <ng-container *ngIf="!layout.isDocumentMode">
            <span class="v-sep"></span>
            <button type="button" class="cmd-icon" (click)="fire('triggerImageUpload')" title="Insertar imagen">
              <i class="fas fa-image"></i>
            </button>
            <ng-content select="[workflow-slot]"></ng-content>
          </ng-container>
        </ng-container>

        <!-- PESTAÑA INSERTAR -->
        <ng-container *ngIf="layout.isDocumentMode && activeTab === 'insert'">
          <!-- Selector Matricial Visual N x M estilo Word -->
          <div class="pop-anchor">
            <button type="button" class="cmd-pill" (click)="togglePopover('tableMatrix', $event)">
              <i class="fas fa-table" style="color:#0f766e"></i>
              <span>Tabla</span>
              <i class="fas fa-chevron-down caret-xs"></i>
            </button>
            <div class="ribbon-popover matrix-pop" *ngIf="openPopover === 'tableMatrix'">
              <div class="pop-header">
                Insertar Tabla {{ hoverRows }} × {{ hoverCols }}
              </div>
              <div class="table-matrix-grid" (mouseleave)="hoverRows = 3; hoverCols = 3">
                <ng-container *ngFor="let r of [1,2,3,4,5,6]">
                  <button
                    type="button"
                    class="matrix-cell"
                    *ngFor="let c of [1,2,3,4,5,6,7,8]"
                    [class.lit]="r <= hoverRows && c <= hoverCols"
                    (mouseenter)="hoverRows = r; hoverCols = c"
                    (click)="fireAndClose('insertTable', { rows: r, cols: c, preset: 'institutional' })"></button>
                </ng-container>
              </div>
            </div>
          </div>

          <button type="button" class="cmd-pill" (click)="fire('triggerImageUpload')">
            <i class="fas fa-image" style="color:#2563eb"></i> <span>Imagen</span>
          </button>

          <!-- Bloques Callout -->
          <div class="pop-anchor">
            <button type="button" class="cmd-pill" (click)="togglePopover('callouts', $event)">
              <i class="fas fa-bookmark" style="color:#2563eb"></i>
              <span>Callout / Aviso</span>
              <i class="fas fa-chevron-down caret-xs"></i>
            </button>
            <div class="ribbon-popover" *ngIf="openPopover === 'callouts'">
              <button type="button" class="pop-item" (click)="fireCallout('info')">
                <i class="fas fa-info-circle" style="color:#2563eb"></i> <span>Nota Informativa Oficial</span>
              </button>
              <button type="button" class="pop-item" (click)="fireCallout('warning')">
                <i class="fas fa-exclamation-triangle" style="color:#d97706"></i> <span>Advertencia / Atención</span>
              </button>
              <button type="button" class="pop-item" (click)="fireCallout('danger')">
                <i class="fas fa-shield-alt" style="color:#dc2626"></i> <span>Alerta de Seguridad / Crítico</span>
              </button>
              <button type="button" class="pop-item" (click)="fireCallout('success')">
                <i class="fas fa-check-circle" style="color:#16a34a"></i> <span>Dictamen / Conformidad</span>
              </button>
            </div>
          </div>

          <button type="button" class="cmd-pill" (click)="fire('insertSignature', 1)">
            <i class="fas fa-signature" style="color:#334155"></i> <span>Firma Simple</span>
          </button>
          <button type="button" class="cmd-pill" (click)="fire('insertSignature', 2)">
            <i class="fas fa-user-check" style="color:#334155"></i> <span>Doble Firma</span>
          </button>
          <button type="button" class="cmd-pill" (click)="fire('insertDivider')">
            <i class="fas fa-minus"></i> <span>Divisor</span>
          </button>

          <span class="v-sep"></span>

          <button type="button" class="cmd-pill" (click)="fire('insertPageBreak')" title="Insertar salto de página (Ctrl+Enter)">
            <i class="fas fa-file-medical" style="color:#16a34a"></i> <span>Salto de Página</span>
          </button>

          <div class="pop-anchor">
            <button type="button" class="cmd-pill" (click)="togglePopover('sectionBreak', $event)">
              <i class="fas fa-columns" style="color:#7c3aed"></i>
              <span>Salto de Sección</span>
              <i class="fas fa-chevron-down caret-xs"></i>
            </button>
            <div class="ribbon-popover" *ngIf="openPopover === 'sectionBreak'">
              <button type="button" class="pop-item" (click)="fireAndClose('insertSectionBreak', 'portrait')">
                <i class="fas fa-file-alt"></i> <span>Nueva Sección Vertical</span>
              </button>
              <button type="button" class="pop-item" (click)="fireAndClose('insertSectionBreak', 'landscape')">
                <i class="fas fa-file-alt" style="transform:rotate(90deg)"></i> <span>Nueva Sección Horizontal</span>
              </button>
            </div>
          </div>
        </ng-container>

        <!-- PESTAÑA DISPOSICIÓN (LAYOUT) -->
        <ng-container *ngIf="layout.isDocumentMode && activeTab === 'layout'">
          <label class="inline-field">
            <span>Papel:</span>
            <select
              class="ribbon-select allow-focus"
              [ngModel]="layout.pageSize"
              (ngModelChange)="fireLayout({ pageSize: $event })">
              <option value="letter">Carta (21.6 × 27.9 cm)</option>
              <option value="a4">A4 (21.0 × 29.7 cm)</option>
              <option value="legal">Oficio (21.6 × 35.6 cm)</option>
              <option value="fluid">Continuo Fluido</option>
            </select>
          </label>

          <div class="btn-cluster">
            <button
              type="button"
              class="cmd-pill"
              [class.active]="layout.orientation === 'portrait'"
              (click)="fireLayout({ orientation: 'portrait' })">
              <i class="fas fa-file-alt"></i> <span>Vertical</span>
            </button>
            <button
              type="button"
              class="cmd-pill"
              [class.active]="layout.orientation === 'landscape'"
              (click)="fireLayout({ orientation: 'landscape' })">
              <i class="fas fa-file-alt" style="transform:rotate(90deg)"></i> <span>Horizontal</span>
            </button>
          </div>

          <label class="inline-field">
            <span>Márgenes:</span>
            <select
              class="ribbon-select allow-focus"
              [ngModel]="layout.marginPreset"
              (ngModelChange)="onMarginPreset($event)">
              <option value="normal">Normal (2.0 cm)</option>
              <option value="narrow">Estrecho (1.1 cm)</option>
              <option value="wide">Amplio (3.0 cm)</option>
              <option value="custom">Personalizado (Regla)</option>
            </select>
          </label>

          <label class="inline-field" title="Margen Superior (vertical)">
            <span>Sup:</span>
            <input
              type="number"
              class="ribbon-select allow-focus"
              style="width: 54px;"
              min="16"
              max="120"
              step="4"
              [ngModel]="layout.marginTopPx"
              (ngModelChange)="fireLayout({ marginTopPx: +$event || 48, marginPreset: 'custom' })" />
          </label>

          <label class="inline-field" title="Margen Inferior (vertical)">
            <span>Inf:</span>
            <input
              type="number"
              class="ribbon-select allow-focus"
              style="width: 54px;"
              min="16"
              max="120"
              step="4"
              [ngModel]="layout.marginBottomPx"
              (ngModelChange)="fireLayout({ marginBottomPx: +$event || 48, marginPreset: 'custom' })" />
          </label>

          <label class="inline-field">
            <span>Columnas:</span>
            <select
              class="ribbon-select allow-focus"
              [ngModel]="layout.columns"
              (ngModelChange)="onColumnsChange(+$event)">
              <option [ngValue]="1">1 Columna</option>
              <option [ngValue]="2">2 Columnas</option>
              <option [ngValue]="3">3 Columnas</option>
            </select>
          </label>

          <span class="v-sep"></span>

          <button
            type="button"
            class="cmd-pill"
            [class.active]="layout.headerEnabled"
            (click)="fireLayout({ headerEnabled: !layout.headerEnabled })">
            <i class="fas fa-heading"></i> <span>Encabezado</span>
          </button>
          <button
            type="button"
            class="cmd-pill"
            *ngIf="layout.headerEnabled"
            [class.active]="layout.headerFirstPageDifferent"
            (click)="fireLayout({ headerFirstPageDifferent: !layout.headerFirstPageDifferent })"
            title="Usar encabezado distinto en la portada (página 1)">
            <span>1ª Pág. Dif.</span>
          </button>
          <button
            type="button"
            class="cmd-pill"
            [class.active]="layout.footerEnabled"
            (click)="fireLayout({ footerEnabled: !layout.footerEnabled })">
            <i class="fas fa-shoe-prints"></i> <span>Pie de página</span>
          </button>
        </ng-container>

        <!-- PESTAÑA SELLOS Y SEGURIDAD -->
        <ng-container *ngIf="layout.isDocumentMode && activeTab === 'security'">
          <label class="inline-field">
            <span>Clasificación:</span>
            <select
              class="ribbon-select allow-focus"
              [ngModel]="layout.classification"
              (ngModelChange)="fireLayout({ classification: $event })">
              <option value="">Sin cinta de clasificación</option>
              <option value="USO OFICIAL">USO OFICIAL</option>
              <option value="CONFIDENCIAL">CONFIDENCIAL</option>
              <option value="RESERVADO">RESERVADO</option>
              <option value="ESTRICTO SECRETO">ESTRICTO SECRETO</option>
            </select>
          </label>

          <label class="inline-field">
            <span>Marca de Agua:</span>
            <select
              class="ribbon-select allow-focus"
              [ngModel]="watermarkPresetValue"
              (ngModelChange)="onWatermarkPreset($event)">
              <option value="">Ninguna</option>
              <option value="CONFIDENCIAL">CONFIDENCIAL</option>
              <option value="RESERVADO">RESERVADO</option>
              <option value="BORRADOR">BORRADOR</option>
              <option value="USO OFICIAL">USO OFICIAL</option>
              <option value="COPIA CONTROLADA">COPIA CONTROLADA</option>
              <option value="__CUSTOM__">Personalizada...</option>
            </select>
          </label>

          <input
            *ngIf="showCustomWatermarkInput"
            type="text"
            class="ribbon-text-input allow-focus"
            placeholder="Texto marca de agua..."
            [ngModel]="layout.watermarkText"
            (ngModelChange)="fireLayout({ watermarkText: $event })" />

          <button
            type="button"
            class="cmd-icon"
            *ngIf="layout.watermarkText"
            (click)="fireLayout({ watermarkAngle: layout.watermarkAngle === 'diagonal' ? 'horizontal' : 'diagonal' })"
            [title]="layout.watermarkAngle === 'diagonal' ? 'Cambiar a horizontal' : 'Cambiar a diagonal'">
            <i class="fas fa-sync-alt"></i>
          </button>

          <span class="v-sep"></span>

          <div class="pop-anchor">
            <button type="button" class="cmd-pill" (click)="togglePopover('stamps', $event)">
              <i class="fas fa-stamp" style="color:#b91c1c"></i>
              <span>Insertar Sello Húmedo</span>
              <i class="fas fa-chevron-down caret-xs"></i>
            </button>
            <div class="ribbon-popover" *ngIf="openPopover === 'stamps'">
              <div class="pop-header">Sellos Posicionables (Detrás del Texto)</div>
              <button type="button" class="pop-item" (click)="fireAndClose('insertStamp', 'APROBADO')">
                <i class="fas fa-check-double" style="color:#15803d"></i> <span>Sello APROBADO</span>
              </button>
              <button type="button" class="pop-item" (click)="fireAndClose('insertStamp', 'VERIFICADO')">
                <i class="fas fa-shield-alt" style="color:#1e3a8a"></i> <span>Sello VERIFICADO SDC</span>
              </button>
              <button type="button" class="pop-item" (click)="fireAndClose('insertStamp', 'CONFIDENCIAL')">
                <i class="fas fa-lock" style="color:#b91c1c"></i> <span>Sello CONFIDENCIAL</span>
              </button>
              <button type="button" class="pop-item" (click)="fireAndClose('insertStamp', 'DESPACHO')">
                <i class="fas fa-landmark" style="color:#1e3a8a"></i> <span>Sello DESPACHO OFICIAL</span>
              </button>
            </div>
          </div>
        </ng-container>

        <!-- PESTAÑA CONTEXTUAL: DISEÑO DE TABLA -->
        <ng-container *ngIf="layout.isDocumentMode && activeTab === 'table'">
          <button type="button" class="cmd-pill" (click)="fire('tableAction', 'insertRowAbove')">
            <i class="fas fa-arrow-up"></i> <span>+ Fila arriba</span>
          </button>
          <button type="button" class="cmd-pill" (click)="fire('tableAction', 'insertRowBelow')">
            <i class="fas fa-arrow-down"></i> <span>+ Fila debajo</span>
          </button>
          <button type="button" class="cmd-pill" (click)="fire('tableAction', 'insertColLeft')">
            <i class="fas fa-arrow-left"></i> <span>+ Col. izq</span>
          </button>
          <button type="button" class="cmd-pill" (click)="fire('tableAction', 'insertColRight')">
            <i class="fas fa-arrow-right"></i> <span>+ Col. der</span>
          </button>
          <span class="v-sep"></span>
          <button type="button" class="cmd-pill" (click)="fire('tableAction', 'mergeRight')" title="Combinar celda actual con la derecha">
            <i class="fas fa-compress-arrows-alt"></i> <span>Combinar</span>
          </button>
          <button type="button" class="cmd-pill" (click)="fire('tableAction', 'splitCell')" title="Dividir celda combinada o subdividir columna">
            <i class="fas fa-expand-arrows-alt"></i> <span>Dividir</span>
          </button>
          <span class="v-sep"></span>
          <button type="button" class="cmd-pill" (click)="fireTablePreset('institutional')">Oficial</button>
          <button type="button" class="cmd-pill" (click)="fireTablePreset('zebra')">Zebra</button>
          <button type="button" class="cmd-pill" (click)="fireTablePreset('minimal')">Minimal</button>
          <span class="v-sep"></span>
          <button type="button" class="cmd-pill danger-pill" (click)="fire('tableAction', 'deleteRow')">
            <i class="fas fa-minus"></i> <span>Fila</span>
          </button>
          <button type="button" class="cmd-pill danger-pill" (click)="fire('tableAction', 'deleteCol')">
            <i class="fas fa-minus"></i> <span>Col</span>
          </button>
          <button type="button" class="cmd-pill danger-pill" (click)="fire('tableAction', 'deleteTable')">
            <i class="fas fa-trash-alt"></i>
          </button>
        </ng-container>

        <!-- PESTAÑA CONTEXTUAL: FORMATO DE IMAGEN -->
        <ng-container *ngIf="layout.isDocumentMode && activeTab === 'image'">
          <button type="button" class="cmd-pill primary-emerald" (click)="fire('startImageCrop')">
            <i class="fas fa-crop-alt"></i> <span>Recortar a mano (Crop)</span>
          </button>
          <span class="v-sep"></span>
          <span class="field-tag">Ajuste:</span>
          <button type="button" class="cmd-pill" [class.active]="selectedWrap === 'inline'" (click)="fireWrap('inline')">
            En línea
          </button>
          <button type="button" class="cmd-pill" [class.active]="selectedWrap === 'square-left'" (click)="fireWrap('square-left')">
            Cuadrado Izq
          </button>
          <button type="button" class="cmd-pill" [class.active]="selectedWrap === 'square-right'" (click)="fireWrap('square-right')">
            Cuadrado Der
          </button>
          <button type="button" class="cmd-pill" [class.active]="selectedWrap === 'top-bottom'" (click)="fireWrap('top-bottom')">
            Arriba/Abajo
          </button>
          <button type="button" class="cmd-pill" [class.active]="selectedWrap === 'behind-text'" (click)="fireWrap('behind-text')" title="Colocar detrás del texto (ideal para sellos y firmas)">
            Detrás texto
          </button>
          <button type="button" class="cmd-pill" [class.active]="selectedWrap === 'front-text'" (click)="fireWrap('front-text')" title="Flotante libre delante del texto">
            Delante texto
          </button>
          <span class="v-sep"></span>
          <button type="button" class="cmd-pill" (click)="fire('imageResetAspect')" title="Restaurar relación de aspecto natural">
            <i class="fas fa-compress"></i> <span>1:1 Original</span>
          </button>
          <button type="button" class="cmd-pill danger-pill" (click)="fire('imageDelete')" title="Eliminar imagen">
            <i class="fas fa-trash-alt"></i>
          </button>
        </ng-container>
      </div>
    </div>
  `,
  styles: [`
    .sdc-ribbon-container {
      display: flex;
      flex-direction: column;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 10px 10px 0 0;
      box-shadow: 0 2px 8px rgba(15, 23, 42, 0.04);
      position: relative;
      z-index: 40;
      user-select: none;
    }
    .sdc-ribbon-container:not(.doc-mode) {
      border-radius: 10px;
      margin-bottom: 4px;
    }
    .sdc-ribbon-tabs {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 3px 10px 0;
      background: #f8fafc;
      border-bottom: 1px solid #e2e8f0;
      border-radius: 10px 10px 0 0;
      min-height: 31px;
    }
    .tabs-left,
    .tabs-right {
      display: flex;
      align-items: center;
      gap: 3px;
    }
    .ribbon-tab {
      border: 1px solid transparent;
      border-bottom: none;
      background: transparent;
      color: #475569;
      font-size: 12px;
      font-weight: 700;
      padding: 5px 12px;
      border-radius: 7px 7px 0 0;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      position: relative;
      top: 1px;
      transition: background 0.12s ease, color 0.12s ease;
    }
    .ribbon-tab:hover {
      background: #eef2f6;
      color: #0f172a;
    }
    .ribbon-tab.active {
      background: #ffffff;
      color: #0f172a;
      border-color: #e2e8f0;
      box-shadow: 0 -2px 0 #16a34a inset;
    }
    .ribbon-tab.contextual-image {
      color: #15803d;
      background: #f0fdf4;
      border-color: #bbf7d0;
    }
    .ribbon-tab.contextual-image.active {
      background: #ffffff;
      box-shadow: 0 -2px 0 #16a34a inset;
    }
    .ribbon-tab.contextual-table {
      color: #1d4ed8;
      background: #eff6ff;
      border-color: #bfdbfe;
    }
    .ribbon-tab.contextual-table.active {
      background: #ffffff;
      box-shadow: 0 -2px 0 #2563eb inset;
    }

    .q-btn {
      width: 26px;
      height: 25px;
      border: none;
      border-radius: 5px;
      background: transparent;
      color: #475569;
      font-size: 12px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .q-btn:hover:not(:disabled) {
      background: #e2e8f0;
      color: #0f172a;
    }
    .q-btn:disabled {
      opacity: 0.35;
      cursor: default;
    }
    .q-btn.active {
      background: #dcfce7;
      color: #15803d;
    }
    .q-btn.close-doc:hover {
      background: #fee2e2;
      color: #dc2626;
    }
    .pdf-split-btn {
      height: 25px;
      padding: 0 9px;
      border-radius: 6px;
      border: 1px solid #16a34a;
      background: #16a34a;
      color: #ffffff;
      font-size: 11.5px;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .pdf-split-btn:hover:not(:disabled) {
      background: #15803d;
    }

    .sdc-ribbon-commands {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 5px;
      padding: 5px 10px;
      min-height: 38px;
      background: #ffffff;
    }
    .btn-cluster {
      display: inline-flex;
      align-items: center;
      gap: 2px;
    }
    .cmd-icon {
      width: 28px;
      height: 28px;
      border: 1px solid transparent;
      border-radius: 6px;
      background: transparent;
      color: #334155;
      font-size: 12.5px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .cmd-icon:hover {
      background: #f1f5f9;
      border-color: #e2e8f0;
    }
    .cmd-icon.active {
      background: #dcfce7;
      color: #15803d;
      border-color: #86efac;
    }
    .cmd-pill {
      height: 28px;
      padding: 0 9px;
      border-radius: 6px;
      border: 1px solid #e2e8f0;
      background: #f8fafc;
      color: #1e293b;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
    }
    .cmd-pill:hover {
      background: #f1f5f9;
      border-color: #cbd5e1;
    }
    .cmd-pill.active {
      background: #dcfce7;
      color: #15803d;
      border-color: #86efac;
    }
    .cmd-pill.primary-emerald {
      background: #16a34a;
      border-color: #16a34a;
      color: #ffffff;
    }
    .cmd-pill.primary-emerald:hover {
      background: #15803d;
    }
    .cmd-pill.danger-pill {
      color: #dc2626;
      border-color: #fecaca;
      background: #fff5f5;
    }
    .cmd-pill.danger-pill:hover {
      background: #fee2e2;
    }

    .ribbon-select {
      height: 28px;
      padding: 0 7px;
      border-radius: 6px;
      border: 1px solid #cbd5e1;
      background: #ffffff;
      color: #1e293b;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      outline: none;
    }
    .style-sel { width: 108px; }
    .font-sel { width: 120px; }
    .size-sel { width: 66px; }

    .ribbon-text-input {
      height: 28px;
      width: 150px;
      padding: 0 8px;
      border-radius: 6px;
      border: 1px solid #cbd5e1;
      font-size: 12px;
      color: #0f172a;
      outline: none;
    }
    .inline-field {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11.5px;
      font-weight: 700;
      color: #475569;
    }
    .field-tag {
      font-size: 11px;
      font-weight: 700;
      color: #64748b;
    }
    .v-sep {
      width: 1px;
      height: 20px;
      background: #e2e8f0;
      margin: 0 3px;
    }
    .caret-xs {
      font-size: 9px;
      opacity: 0.7;
    }

    .pop-anchor {
      position: relative;
      display: inline-flex;
    }
    .ribbon-popover {
      position: absolute;
      top: calc(100% + 5px);
      left: 0;
      min-width: 215px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 10px;
      padding: 6px;
      box-shadow: 0 16px 36px rgba(15, 23, 42, 0.16);
      z-index: 120;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .ribbon-popover.right-align {
      left: auto;
      right: 0;
      min-width: 265px;
    }
    .ribbon-popover.compact-pop {
      min-width: 110px;
    }
    .pop-header {
      font-size: 10.5px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: #64748b;
      padding: 4px 8px;
    }
    .pop-item {
      border: none;
      background: transparent;
      padding: 7px 9px;
      border-radius: 7px;
      font-size: 12px;
      font-weight: 600;
      color: #1e293b;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 9px;
      text-align: left;
    }
    .pop-item div {
      display: flex;
      flex-direction: column;
    }
    .pop-item small {
      font-size: 10.5px;
      font-weight: 500;
      color: #64748b;
    }
    .pop-item:hover {
      background: #f1f5f9;
    }

    .palette-pop {
      min-width: 174px;
    }
    .swatch-grid {
      display: grid;
      grid-template-columns: repeat(6, 1fr);
      gap: 5px;
      padding: 4px 6px;
    }
    .color-dot {
      width: 22px;
      height: 22px;
      border-radius: 5px;
      border: 1px solid #cbd5e1;
      cursor: pointer;
      padding: 0;
    }
    .color-dot:hover {
      transform: scale(1.14);
      border-color: #0f172a;
    }

    .matrix-pop {
      min-width: 196px;
      padding: 8px;
    }
    .table-matrix-grid {
      display: grid;
      grid-template-columns: repeat(8, 18px);
      gap: 4px;
      padding: 4px;
      justify-content: center;
    }
    .matrix-cell {
      width: 18px;
      height: 18px;
      border: 1px solid #cbd5e1;
      border-radius: 3px;
      background: #f8fafc;
      cursor: pointer;
      padding: 0;
    }
    .matrix-cell.lit {
      background: #dcfce7;
      border-color: #16a34a;
    }
  `],
})
export class WordRibbonToolbarComponent implements OnChanges {
  @Input() layout!: DocLayoutMeta;
  @Input() activeFormat: ActiveFormatState | null = null;
  @Input() canUndo = false;
  @Input() canRedo = false;
  @Input() isFullscreen = false;
  @Input() isGeneratingPdf = false;

  @Output() command = new EventEmitter<RibbonCommandEvent>();
  @Output() layoutPatch = new EventEmitter<Partial<DocLayoutMeta>>();

  activeTab: RibbonTab = 'home';
  openPopover: string | null = null;
  hoverRows = 3;
  hoverCols = 3;
  currentTextColor = '#0f172a';
  showCustomWatermarkInput = false;

  readonly fontSizesPt = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36];
  readonly textColors = [
    '#0f172a', '#334155', '#64748b', '#1e3a8a', '#2563eb', '#0f766e',
    '#15803d', '#b45309', '#dc2626', '#991b1b', '#6d28d9', '#be185d',
  ];
  readonly highlightColors = [
    'transparent', '#fef08a', '#bbf7d0', '#bfdbfe', '#fed7aa', '#fecaca',
  ];
  private readonly standardWatermarks = [
    '', 'CONFIDENCIAL', 'RESERVADO', 'BORRADOR', 'USO OFICIAL', 'COPIA CONTROLADA',
  ];

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['activeFormat']) {
      const prevFig = changes['activeFormat'].previousValue?.selectedFigure;
      const currFig = this.activeFormat?.selectedFigure;
      if (currFig && !prevFig && this.layout?.isDocumentMode) {
        this.activeTab = 'image';
      } else if (!currFig && this.activeTab === 'image') {
        this.activeTab = 'home';
      }

      if (!this.activeFormat?.inTable && this.activeTab === 'table') {
        this.activeTab = 'home';
      }
    }
  }

  get normalizedFont(): string {
    const f = (this.activeFormat?.fontFamily || 'Segoe UI').toLowerCase();
    if (f.includes('arial')) return 'Arial';
    if (f.includes('georgia')) return 'Georgia';
    if (f.includes('times')) return 'Times New Roman';
    if (f.includes('verdana')) return 'Verdana';
    if (f.includes('courier')) return 'Courier New';
    return 'Segoe UI';
  }

  get selectedWrap(): ImageWrapMode {
    return (this.activeFormat?.selectedFigure?.getAttribute('data-wrap') as ImageWrapMode) || 'top-bottom';
  }

  get watermarkPresetValue(): string {
    const wm = this.layout?.watermarkText || '';
    if (this.showCustomWatermarkInput || !this.standardWatermarks.includes(wm)) {
      return '__CUSTOM__';
    }
    return wm;
  }

  onToolbarPointerDown(event: PointerEvent): void {
    const target = event.target as HTMLElement | null;
    // Permitir foco nativo únicamente en <select> e <input>, preservando Range en todos los botones
    if (target && (target.closest('select') || target.closest('input'))) {
      return;
    }
    event.preventDefault();
  }

  selectTab(tab: RibbonTab): void {
    this.activeTab = tab;
    this.openPopover = null;
  }

  togglePopover(name: string, event: MouseEvent): void {
    event.stopPropagation();
    this.openPopover = this.openPopover === name ? null : name;
  }

  @HostListener('document:click')
  closePopovers(): void {
    this.openPopover = null;
  }

  fire(cmd: string, payload?: any): void {
    this.command.emit({ cmd, payload });
  }

  fireAndClose(cmd: string, payload?: any): void {
    this.openPopover = null;
    this.command.emit({ cmd, payload });
  }

  fireCallout(tone: CalloutTone): void {
    this.fireAndClose('insertCallout', tone);
  }

  fireWrap(wrap: ImageWrapMode): void {
    this.command.emit({ cmd: 'imageWrap', payload: wrap });
  }

  fireTablePreset(preset: TableStylePreset): void {
    this.command.emit({ cmd: 'tablePreset', payload: preset });
  }

  fireLayout(patch: Partial<DocLayoutMeta>): void {
    this.layoutPatch.emit(patch);
  }

  onColumnsChange(val: number): void {
    const cols: 1 | 2 | 3 = val === 2 ? 2 : val === 3 ? 3 : 1;
    this.layoutPatch.emit({ columns: cols });
  }

  onMarginPreset(preset: DocMarginPreset): void {
    if (preset === 'narrow') {
      this.layoutPatch.emit({
        marginPreset: 'narrow',
        marginLeftPx: 32,
        marginRightPx: 32,
        marginTopPx: 30,
        marginBottomPx: 30,
      });
    } else if (preset === 'wide') {
      this.layoutPatch.emit({
        marginPreset: 'wide',
        marginLeftPx: 86,
        marginRightPx: 86,
        marginTopPx: 64,
        marginBottomPx: 64,
      });
    } else if (preset === 'normal') {
      this.layoutPatch.emit({
        marginPreset: 'normal',
        marginLeftPx: 56,
        marginRightPx: 56,
        marginTopPx: 48,
        marginBottomPx: 48,
      });
    } else {
      this.layoutPatch.emit({ marginPreset: 'custom' });
    }
  }

  onWatermarkPreset(val: string): void {
    if (val === '__CUSTOM__') {
      this.showCustomWatermarkInput = true;
      if (!this.layout.watermarkText) {
        this.layoutPatch.emit({ watermarkText: 'DOCUMENTO CONTROLADO' });
      }
    } else {
      this.showCustomWatermarkInput = false;
      this.layoutPatch.emit({ watermarkText: val });
    }
  }
}
