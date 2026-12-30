import {
  AfterViewInit,
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  ViewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import {
  ActiveFormatState,
  CalloutTone,
  ContextMenuState,
  DEFAULT_DOC_LAYOUT,
  DocLayoutMeta,
  DocOrientation,
  extractDocumentEnvelope,
  getSheetDimensionsPx,
  ImageWrapMode,
  RenderedSheet,
  TableStylePreset,
} from '../models/document-model';
import { DocSelectionService } from '../services/doc-selection.service';
import { DocHistoryService } from '../services/doc-history.service';
import { DocPaginationService } from '../services/doc-pagination.service';
import { DocTableService } from '../services/doc-table.service';
import { DocImageProcessorService } from '../services/doc-image-processor.service';
import { DocRulerComponent, RulerGuideEvent } from './doc-ruler.component';
import {
  RibbonCommandEvent,
  WordRibbonToolbarComponent,
} from './word-ribbon-toolbar.component';
import { ImageTransformOverlayComponent } from './image-transform-overlay.component';
import {
  ContextActionPayload,
  SmartContextMenuComponent,
} from './smart-context-menu.component';

@Component({
  selector: 'app-document-editor',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    WordRibbonToolbarComponent,
    DocRulerComponent,
    ImageTransformOverlayComponent,
    SmartContextMenuComponent,
  ],
  providers: [DocHistoryService],
  templateUrl: './document-editor.component.html',
  styleUrls: ['./document-editor.component.css'],
})
export class DocumentEditorComponent implements AfterViewInit, OnChanges, OnDestroy {
  @Input() contentHtml = '';
  @Input() layout: DocLayoutMeta = { ...DEFAULT_DOC_LAYOUT };
  @Input() isFullscreen = false;
  @Input() isGeneratingPdf = false;
  @Input() authorName = 'Funcionario Autorizado';
  @Input() authorRole = 'Analista de Seguridad';
  @Input() placeholder = 'Escriba el contenido del documento aquí...';

  @Output() contentHtmlChange = new EventEmitter<string>();
  @Output() statsChange = new EventEmitter<{ charCount: number; wordCount: number; pageCount: number }>();
  @Output() layoutChange = new EventEmitter<DocLayoutMeta>();
  @Output() fullscreenChange = new EventEmitter<boolean>();
  @Output() templateRequested = new EventEmitter<string>();
  @Output() pdfRequested = new EventEmitter<{ mode: 'preview' | 'sse-attach' }>();
  @Output() rawPasteDetected = new EventEmitter<string>();

  @ViewChild('editorRoot') editorRootRef?: ElementRef<HTMLElement>;
  @ViewChild('deskViewport') deskViewportRef?: ElementRef<HTMLElement>;
  @ViewChild('overlayStage') overlayStageRef?: ElementRef<HTMLElement>;
  @ViewChild('imageFileInput') imageFileInputRef?: ElementRef<HTMLInputElement>;
  @ViewChild('imageOverlay') imageOverlayComponent?: ImageTransformOverlayComponent;

  sheets: RenderedSheet[] = [];
  totalPages = 1;
  currentPage = 1;
  totalStackHeightPx = 1056;
  sheetGapPx = 26;
  wordCount = 0;
  charCount = 0;

  selectedFigure: HTMLElement | null = null;
  activeFormat: ActiveFormatState | null = null;
  editingHeaderFooter: 'header' | 'footer' | null = null;
  pageJumpOpen = false;
  rulerGuide: RulerGuideEvent = { active: false, offsetPx: 0, label: '' };

  ctxMenu: ContextMenuState = {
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
  miniToolbar = { visible: false, x: 0, y: 0 };

  private lastEmittedHtml = '';
  private resizeObserver: ResizeObserver | null = null;
  private rafPaginationId: number | null = null;
  private viewReady = false;

  constructor(
    public historyService: DocHistoryService,
    private selectionService: DocSelectionService,
    private paginationService: DocPaginationService,
    private tableService: DocTableService,
    private imageProcessor: DocImageProcessorService,
    private sanitizer: DomSanitizer
  ) {}

  get primarySheetWidthPx(): number {
    return getSheetDimensionsPx(this.layout.pageSize, this.layout.orientation).width;
  }

  get maxSheetWidthPx(): number {
    if (this.sheets.length === 0) return this.primarySheetWidthPx;
    return Math.max(...this.sheets.map(s => s.widthPx));
  }

  get topBodyInsetPx(): number {
    return this.paginationService.getTopBodyOffsetPx(this.layout);
  }

  get bottomBodyInsetPx(): number {
    return this.paginationService.getBottomBodyOffsetPx(this.layout);
  }

  ngAfterViewInit(): void {
    this.viewReady = true;
    const root = this.editorRootRef?.nativeElement;
    if (root) {
      const unwrapped = extractDocumentEnvelope(this.contentHtml, this.layout);
      root.innerHTML = unwrapped.bodyHtml || '';
      this.lastEmittedHtml = root.innerHTML;
      this.historyService.reset(this.lastEmittedHtml, this.layout);

      this.resizeObserver = new ResizeObserver(() => {
        this.schedulePaginationRecalc();
        this.imageOverlayComponent?.syncOverlayBox();
      });
      this.resizeObserver.observe(root);
    }
    this.schedulePaginationRecalc();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['contentHtml'] && this.viewReady && this.editorRootRef?.nativeElement) {
      const incoming = this.contentHtml || '';
      const unwrapped = extractDocumentEnvelope(incoming, this.layout).bodyHtml;
      if (incoming !== this.lastEmittedHtml && unwrapped !== this.lastEmittedHtml) {
        this.selectedFigure = null;
        this.editorRootRef.nativeElement.innerHTML = unwrapped;
        this.lastEmittedHtml = unwrapped;
        this.historyService.record(unwrapped, this.layout, null, true);
        this.schedulePaginationRecalc();
      }
    }

    if (changes['layout'] && this.viewReady) {
      this.schedulePaginationRecalc();
      setTimeout(() => this.imageOverlayComponent?.syncOverlayBox(), 0);
    }
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    if (this.rafPaginationId !== null) cancelAnimationFrame(this.rafPaginationId);
  }

  trackSheet(_idx: number, sheet: RenderedSheet): number {
    return sheet.pageNumber;
  }

  @HostListener('document:click')
  onGlobalClick(): void {
    this.ctxMenu = { ...this.ctxMenu, visible: false };
    this.pageJumpOpen = false;
  }

  // --- SINCRONIZACIÓN DOM, HISTORIAL Y PAGINACIÓN ---
  private commitDomMutation(atomic = false): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    this.selectionService.saveSelection(root);
    this.recalculatePaginationSync();
    const html = this.getCleanSerializableHtml(root);
    this.lastEmittedHtml = html;
    this.historyService.record(
      html,
      this.layout,
      this.selectionService.getSavedBookmark(),
      atomic
    );
    this.contentHtmlChange.emit(html);
    this.refreshActiveFormat();
  }

  /**
   * Obtiene el HTML limpio sin estilos transitorios de empuje de página (data-sdc-auto-pushed)
   * ni alturas efímeras de .sdc-page-break, garantizando serialización canónica pura.
   */
  private getCleanSerializableHtml(root: HTMLElement): string {
    const clone = root.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('[data-sdc-auto-pushed="true"]').forEach(el => {
      (el as HTMLElement).style.removeProperty('margin-top');
      el.removeAttribute('data-sdc-auto-pushed');
    });
    clone.querySelectorAll('[data-page-break="true"], [data-section-break="true"]').forEach(el => {
      (el as HTMLElement).style.height = '14px';
    });
    return clone.innerHTML;
  }

  private schedulePaginationRecalc(): void {
    if (this.rafPaginationId !== null) cancelAnimationFrame(this.rafPaginationId);
    this.rafPaginationId = requestAnimationFrame(() => {
      this.rafPaginationId = null;
      this.recalculatePaginationSync();
    });
  }

  private recalculatePaginationSync(): void {
    const root = this.editorRootRef?.nativeElement || null;
    const metrics = this.paginationService.recalculateAndSyncDom(root, this.layout);
    this.sheets = metrics.sheets;
    this.totalPages = metrics.totalPages;
    this.totalStackHeightPx = metrics.totalStackHeightPx;
    this.sheetGapPx = metrics.sheetGapPx;
    this.wordCount = metrics.wordCount;
    this.charCount = metrics.charCount;
    this.currentPage = this.paginationService.detectCurrentPageAtCaret(
      root,
      this.sheets,
      this.sheetGapPx
    );
    this.statsChange.emit({
      charCount: this.charCount,
      wordCount: this.wordCount,
      pageCount: this.totalPages,
    });
  }

  private refreshActiveFormat(): void {
    const root = this.editorRootRef?.nativeElement || null;
    this.activeFormat = this.selectionService.inspectActiveFormat(root, this.selectedFigure);
  }

  private updateMiniToolbarPosition(): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root || this.ctxMenu.visible || this.selectedFigure) {
      this.miniToolbar.visible = false;
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) {
      this.miniToolbar.visible = false;
      return;
    }
    const range = sel.getRangeAt(0);
    if (range.collapsed || !root.contains(range.commonAncestorContainer) || !range.toString().trim()) {
      this.miniToolbar.visible = false;
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      this.miniToolbar.visible = false;
      return;
    }
    this.miniToolbar = {
      visible: true,
      x: Math.max(150, Math.min(window.innerWidth - 150, rect.left + rect.width / 2)),
      y: Math.max(48, rect.top - 8),
    };
  }

  // --- EVENTOS DE SUPERFICIE EDITABLE ---
  onSurfaceInput(): void {
    this.miniToolbar.visible = false;
    this.commitDomMutation(false);
  }

  onSelectionActivity(): void {
    const root = this.editorRootRef?.nativeElement || null;
    this.selectionService.saveSelection(root);
    this.refreshActiveFormat();
    this.currentPage = this.paginationService.detectCurrentPageAtCaret(
      root,
      this.sheets,
      this.sheetGapPx
    );
    this.updateMiniToolbarPosition();
  }

  onSurfaceMouseUp(_event: MouseEvent): void {
    setTimeout(() => this.onSelectionActivity(), 10);
  }

  onSurfaceBlur(): void {
    this.selectionService.saveSelection(this.editorRootRef?.nativeElement || null);
  }

  onDeskScroll(): void {
    this.closeFloatingMenus();
    this.imageOverlayComponent?.syncOverlayBox();
  }

  closeFloatingMenus(): void {
    this.ctxMenu = { ...this.ctxMenu, visible: false };
    this.miniToolbar.visible = false;
  }

  onDeskBackgroundClick(event: MouseEvent): void {
    if (event.target === this.deskViewportRef?.nativeElement) {
      this.selectedFigure = null;
      this.closeHeaderFooterEdit();
      this.refreshActiveFormat();
    }
  }

  onSurfaceClick(event: MouseEvent): void {
    this.ctxMenu = { ...this.ctxMenu, visible: false };
    if (this.editingHeaderFooter) {
      this.closeHeaderFooterEdit();
    }

    const target = event.target as HTMLElement | null;
    if (!target) return;

    // Selección directa de imagen o figura
    if (target.tagName === 'IMG' || target.closest('figure.sdc-figure')) {
      event.stopPropagation();
      const img = (target.tagName === 'IMG' ? target : target.querySelector('img')) as HTMLImageElement | null;
      if (img) {
        const fig = this.imageProcessor.ensureFigureWrapper(img);
        this.selectedFigure = fig;
        this.miniToolbar.visible = false;
        this.refreshActiveFormat();
        return;
      }
    }

    this.selectedFigure = null;
    this.refreshActiveFormat();
  }

  onSurfaceDblClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'IMG' || target.closest('figure.sdc-figure'))) {
      event.preventDefault();
      event.stopPropagation();
      const img = (target.tagName === 'IMG' ? target : target.querySelector('img')) as HTMLImageElement | null;
      if (img) {
        this.selectedFigure = this.imageProcessor.ensureFigureWrapper(img);
        this.refreshActiveFormat();
        setTimeout(() => this.imageOverlayComponent?.enterCropMode(), 15);
      }
    }
  }

  // --- MENÚ CONTEXTUAL INTELIGENTE (6 CONTEXTOS REALES) ---
  onSurfaceContextMenu(event: MouseEvent): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    event.preventDefault();
    event.stopPropagation();

    const target = event.target as HTMLElement | null;

    // 1. Imagen / Figura
    if (target && (target.tagName === 'IMG' || target.closest('figure.sdc-figure'))) {
      const img = (target.tagName === 'IMG' ? target : target.querySelector('img')) as HTMLImageElement;
      const fig = this.imageProcessor.ensureFigureWrapper(img);
      this.selectedFigure = fig;
      this.refreshActiveFormat();
      this.ctxMenu = {
        visible: true,
        x: event.clientX,
        y: event.clientY,
        kind: 'image',
        targetCell: null,
        targetFigure: fig,
        targetImage: img,
        targetBreak: null,
        headerFooterZone: null,
      };
      return;
    }

    // 2. Salto de página / sección
    const breakEl = target?.closest(
      '[data-page-break="true"], [data-section-break="true"], .sdc-page-break, .sdc-page-break-gap'
    ) as HTMLElement | null;
    if (breakEl && root.contains(breakEl)) {
      this.ctxMenu = {
        visible: true,
        x: event.clientX,
        y: event.clientY,
        kind: 'page-break',
        targetCell: null,
        targetFigure: null,
        targetImage: null,
        targetBreak: breakEl,
        headerFooterZone: null,
      };
      return;
    }

    // Capturar o preservar el Range exacto bajo el clic derecho
    const capturedRange = this.selectionService.captureSelectionAtPoint(
      root,
      event.clientX,
      event.clientY
    );
    this.selectedFigure = null;
    this.refreshActiveFormat();

    // 3. Celda de Tabla (si no hay texto multi-palabra seleccionado que requiera transformación rápida, o incluso dentro de tabla)
    const cell = target?.closest('td,th') as HTMLTableCellElement | null;
    const hasTextSel = Boolean(capturedRange && !capturedRange.collapsed && capturedRange.toString().trim().length > 0);

    if (cell && root.contains(cell) && !hasTextSel) {
      this.ctxMenu = {
        visible: true,
        x: event.clientX,
        y: event.clientY,
        kind: 'table',
        targetCell: cell,
        targetFigure: null,
        targetImage: null,
        targetBreak: null,
        headerFooterZone: null,
      };
      return;
    }

    // 4. Texto Seleccionado vs 5. Cursor Vacío
    this.ctxMenu = {
      visible: true,
      x: event.clientX,
      y: event.clientY,
      kind: hasTextSel ? 'selection' : 'caret',
      targetCell: cell && root.contains(cell) ? cell : null,
      targetFigure: null,
      targetImage: null,
      targetBreak: null,
      headerFooterZone: null,
    };
  }

  onHeaderFooterContextMenu(event: MouseEvent, zone: 'header' | 'footer'): void {
    event.preventDefault();
    event.stopPropagation();
    this.ctxMenu = {
      visible: true,
      x: event.clientX,
      y: event.clientY,
      kind: 'header-footer',
      targetCell: null,
      targetFigure: null,
      targetImage: null,
      targetBreak: null,
      headerFooterZone: zone,
    };
  }

  // --- ATAJOS DE TECLADO, SLASH COMMAND /pagina Y FUSIÓN CON BACKSPACE ---
  onSurfaceKeydown(event: KeyboardEvent): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;

    // Eliminar figura seleccionada con Delete / Backspace
    if (this.selectedFigure && (event.key === 'Delete' || event.key === 'Backspace')) {
      event.preventDefault();
      this.removeSelectedFigure();
      return;
    }

    if (event.key === 'Escape') {
      this.selectedFigure = null;
      this.closeFloatingMenus();
      this.closeHeaderFooterEdit();
      return;
    }

    // Comando intuitivo "/pagina" o "---pagina" + Enter -> Salto de página limpio
    if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.shiftKey && this.layout.isDocumentMode) {
      const sel = window.getSelection();
      const block = sel?.anchorNode ? this.selectionService.getClosestBlock(root, sel.anchorNode) : null;
      const txt = (block?.textContent || '').trim().toLowerCase();
      if (block && (txt === '/pagina' || txt === '/página' || txt === '---pagina' || txt === '/page')) {
        event.preventDefault();
        const breakEl = this.createPageBreakNode();
        block.replaceWith(breakEl);
        const nextP = document.createElement('p');
        nextP.innerHTML = '<br>';
        breakEl.after(nextP);
        this.placeCaretAtStart(nextP);
        this.commitDomMutation(true);
        return;
      }
    }

    // Fusión limpia de páginas al presionar Backspace al inicio de una página posterior a un salto manual
    if (event.key === 'Backspace' && !event.ctrlKey && !event.metaKey) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && sel.getRangeAt(0).collapsed) {
        const r = sel.getRangeAt(0);
        const isBreakEl = (el: Node | null): el is HTMLElement =>
          el instanceof HTMLElement &&
          (el.hasAttribute('data-page-break') ||
            el.hasAttribute('data-section-break') ||
            el.classList.contains('sdc-page-break') ||
            el.classList.contains('sdc-page-break-gap'));

        if (r.startContainer === root && r.startOffset > 0) {
          const prevNode = root.childNodes[r.startOffset - 1] || null;
          if (isBreakEl(prevNode)) {
            event.preventDefault();
            prevNode.remove();
            this.commitDomMutation(true);
            return;
          }
        }

        const block = this.selectionService.getClosestBlock(root, r.startContainer);
        if (block) {
          const isEmptyBlock = (block.textContent || '').trim() === '' && !block.querySelector('img,table');
          const atStart = r.startOffset === 0 || isEmptyBlock;
          const prev = block.previousElementSibling as HTMLElement | null;
          if (atStart && isBreakEl(prev)) {
            event.preventDefault();
            const targetPrev = prev.previousElementSibling as HTMLElement | null;
            prev.remove();
            if (isEmptyBlock && targetPrev) {
              block.remove();
              this.placeCaretAtEnd(targetPrev);
            }
            this.commitDomMutation(true);
            return;
          }
        }
      }
    }

    // Tab en listas jerárquicas y celdas de tabla
    if (event.key === 'Tab') {
      event.preventDefault();
      const sel = window.getSelection();
      const anchor = sel?.anchorNode as HTMLElement | null;
      const anchorEl = anchor?.nodeType === Node.TEXT_NODE ? anchor.parentElement : anchor;

      const li = anchorEl?.closest?.('li');
      if (li && root.contains(li)) {
        document.execCommand(event.shiftKey ? 'outdent' : 'indent', false);
        const parentList = li.closest('ol');
        if (parentList && !parentList.classList.contains('tree-list')) {
          parentList.classList.add('tree-list');
        }
        this.commitDomMutation(true);
        return;
      }

      const cell = anchorEl?.closest?.('td,th') as HTMLTableCellElement | null;
      if (cell && root.contains(cell)) {
        const table = cell.closest('table');
        if (table) {
          const cells = Array.from(table.querySelectorAll('td,th')) as HTMLElement[];
          const idx = cells.indexOf(cell);
          const nextIdx = event.shiftKey ? idx - 1 : idx + 1;
          if (nextIdx >= 0 && nextIdx < cells.length) {
            const targetCell = cells[nextIdx];
            this.placeCaretAtEnd(targetCell);
          } else if (!event.shiftKey && nextIdx === cells.length) {
            // Al llegar a la última celda de la tabla, Tab añade automáticamente una nueva fila estilo Word
            this.tableService.insertRow(cell, 'below');
            const updatedCells = Array.from(table.querySelectorAll('td,th')) as HTMLElement[];
            if (updatedCells[cells.length]) this.placeCaretAtStart(updatedCells[cells.length]);
            this.commitDomMutation(true);
          }
          return;
        }
      }

      document.execCommand('insertHTML', false, '&nbsp;&nbsp;&nbsp;&nbsp;');
      this.commitDomMutation(false);
      return;
    }

    const mod = event.ctrlKey || event.metaKey;
    if (!mod) return;
    const key = event.key.toLowerCase();

    if (key === 'z' && !event.shiftKey) {
      event.preventDefault();
      this.performUndo();
    } else if (key === 'y' || (key === 'z' && event.shiftKey)) {
      event.preventDefault();
      this.performRedo();
    } else if (key === 'b') {
      event.preventDefault();
      this.execFormat('bold');
    } else if (key === 'i') {
      event.preventDefault();
      this.execFormat('italic');
    } else if (key === 'u') {
      event.preventDefault();
      this.execFormat('underline');
    } else if (key === 't') {
      event.preventDefault();
      this.execFormat('justifyCenter');
    } else if (key === 'j') {
      event.preventDefault();
      this.execFormat('justifyFull');
    } else if (key === 'q' || key === 'l') {
      event.preventDefault();
      this.execFormat('justifyLeft');
    } else if (key === 'd' || key === 'r') {
      event.preventDefault();
      this.execFormat('justifyRight');
    } else if (key === 'enter' && this.layout.isDocumentMode) {
      event.preventDefault();
      this.insertPageBreak();
    }
  }

  // --- EJECUCIÓN DE COMANDOS DEL RIBBON Y MENÚ CONTEXTUAL ---
  onRibbonCommand(ev: RibbonCommandEvent): void {
    switch (ev.cmd) {
      case 'undo':
        this.performUndo();
        break;
      case 'redo':
        this.performRedo();
        break;
      case 'toggleFormattingMarks':
        this.applyLayoutPatch({ showFormattingMarks: !this.layout.showFormattingMarks });
        break;
      case 'toggleRuler':
        this.applyLayoutPatch({ showRuler: !this.layout.showRuler });
        break;
      case 'toggleFullscreen':
        this.fullscreenChange.emit(!this.isFullscreen);
        break;
      case 'exitDocumentMode':
        this.applyLayoutPatch({ isDocumentMode: false });
        if (this.isFullscreen) this.fullscreenChange.emit(false);
        break;
      case 'exportPdf':
        this.pdfRequested.emit(ev.payload || { mode: 'preview' });
        break;
      case 'applyTemplate':
        this.templateRequested.emit(ev.payload);
        break;
      case 'format':
        this.execFormat(ev.payload);
        break;
      case 'blockTag':
        if (this.editorRootRef?.nativeElement) {
          this.selectionService.setBlockTag(this.editorRootRef.nativeElement, ev.payload);
          this.commitDomMutation(true);
        }
        break;
      case 'fontFamily':
        if (this.editorRootRef?.nativeElement) {
          this.selectionService.applyInlineStyle(this.editorRootRef.nativeElement, {
            fontFamily: ev.payload,
          });
          this.commitDomMutation(true);
        }
        break;
      case 'fontSizePt':
        if (this.editorRootRef?.nativeElement) {
          this.selectionService.applyInlineStyle(this.editorRootRef.nativeElement, {
            fontSize: `${ev.payload}pt`,
          });
          this.commitDomMutation(true);
        }
        break;
      case 'textColor':
        if (this.editorRootRef?.nativeElement) {
          this.selectionService.applyInlineStyle(this.editorRootRef.nativeElement, {
            color: ev.payload,
          });
          this.commitDomMutation(true);
        }
        break;
      case 'highlight':
        if (this.editorRootRef?.nativeElement) {
          this.selectionService.applyInlineStyle(this.editorRootRef.nativeElement, {
            backgroundColor: ev.payload,
          });
          this.commitDomMutation(true);
        }
        break;
      case 'lineHeight':
        if (this.editorRootRef?.nativeElement) {
          this.selectionService.applyBlockStyle(this.editorRootRef.nativeElement, {
            lineHeight: ev.payload,
          });
          this.commitDomMutation(true);
        }
        break;
      case 'insertHierarchicalList':
        this.insertSnippet(
          `<ol class="tree-list"><li>Punto principal<ol class="tree-list"><li>Sub-punto (Tab para anidar)</li></ol></li></ol><p><br></p>`
        );
        break;
      case 'insertTable':
        this.insertSnippet(
          this.tableService.createTableHtml(
            ev.payload?.rows || 3,
            ev.payload?.cols || 3,
            ev.payload?.preset || 'institutional'
          )
        );
        break;
      case 'triggerImageUpload':
        if (this.imageFileInputRef?.nativeElement) {
          this.imageFileInputRef.nativeElement.value = '';
          this.imageFileInputRef.nativeElement.click();
        }
        break;
      case 'insertCallout':
        this.insertCalloutBlock(ev.payload || 'info');
        break;
      case 'insertSignature':
        this.insertSignatureBlock(ev.payload || 1);
        break;
      case 'insertDivider':
        this.insertSnippet(
          `<hr style="border: none; border-top: 1.5px solid #94a3b8; margin: 16px 0;" /><p><br></p>`
        );
        break;
      case 'insertStamp':
        this.insertOfficialStamp(ev.payload || 'VERIFICADO');
        break;
      case 'insertPageBreak':
        this.insertPageBreak();
        break;
      case 'insertSectionBreak':
        this.insertSectionBreak(ev.payload || 'landscape');
        break;
      case 'tableAction':
        this.runTableOperation(ev.payload, this.activeFormat?.tableCell || null);
        break;
      case 'tablePreset':
        if (this.activeFormat?.tableCell) {
          const tbl = this.activeFormat.tableCell.closest('table');
          if (tbl) {
            this.tableService.applyTablePreset(tbl, ev.payload);
            this.commitDomMutation(true);
          }
        }
        break;
      case 'startImageCrop':
        this.imageOverlayComponent?.enterCropMode();
        break;
      case 'imageWrap':
        this.onImageWrapChanged(ev.payload);
        break;
      case 'imageResetAspect':
        this.resetSelectedImageAspect();
        break;
      case 'imageDelete':
        this.removeSelectedFigure();
        break;
    }
  }

  async onContextAction(act: ContextActionPayload): Promise<void> {
    const menuSnap = { ...this.ctxMenu };
    this.ctxMenu = { ...this.ctxMenu, visible: false };
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;

    switch (act.type) {
      case 'format':
        this.execFormat(act.value);
        break;
      case 'fontSizeDelta': {
        const cur = this.activeFormat?.fontSizePt || 11;
        const next = Math.max(8, Math.min(48, cur + (act.value > 0 ? 1 : -1)));
        this.selectionService.applyInlineStyle(root, { fontSize: `${next}pt` });
        this.commitDomMutation(true);
        break;
      }
      case 'highlight':
        this.selectionService.applyInlineStyle(root, { backgroundColor: act.value });
        this.commitDomMutation(true);
        break;
      case 'clearFormat':
        this.selectionService.restoreSelection(root);
        document.execCommand('removeFormat', false);
        this.commitDomMutation(true);
        break;
      case 'blockTag':
        this.selectionService.setBlockTag(root, act.value);
        this.commitDomMutation(true);
        break;
      case 'callout':
        this.insertCalloutBlock(act.value || 'info');
        break;
      case 'link': {
        const bookmark = this.selectionService.getSavedBookmark();
        const url = window.prompt('Dirección del enlace (https:// o mailto:):', 'https://');
        if (url && /^(https?:|mailto:)/i.test(url.trim())) {
          this.selectionService.restoreSelection(root, bookmark);
          document.execCommand('createLink', false, url.trim());
          this.commitDomMutation(true);
        }
        break;
      }
      case 'clipboard':
        await this.handleClipboardAction(act.value);
        break;
      case 'insertTable':
        this.insertSnippet(this.tableService.createTableHtml(act.value?.rows || 3, act.value?.cols || 3));
        break;
      case 'insertImage':
        this.imageFileInputRef?.nativeElement.click();
        break;
      case 'insertSignature':
        this.insertSignatureBlock(1);
        break;
      case 'insertStamp':
        this.insertOfficialStamp(act.value || 'VERIFICADO');
        break;
      case 'insertPageBreak':
        this.insertPageBreak();
        break;
      case 'insertSectionBreak':
        this.insertSectionBreak(act.value || 'landscape');
        break;
      case 'table':
        this.runTableOperation(act.value, menuSnap.targetCell || this.activeFormat?.tableCell || null);
        break;
      case 'cellBg': {
        const cell = menuSnap.targetCell || this.activeFormat?.tableCell;
        if (cell) {
          this.tableService.setCellShading(cell, act.value);
          this.commitDomMutation(true);
        }
        break;
      }
      case 'tablePreset': {
        const cell = menuSnap.targetCell || this.activeFormat?.tableCell;
        const tbl = cell?.closest('table');
        if (tbl) {
          this.tableService.applyTablePreset(tbl, act.value as TableStylePreset);
          this.commitDomMutation(true);
        }
        break;
      }
      case 'imageCrop':
        if (menuSnap.targetFigure) this.selectedFigure = menuSnap.targetFigure;
        setTimeout(() => this.imageOverlayComponent?.enterCropMode(), 15);
        break;
      case 'imageWrap':
        if (menuSnap.targetFigure) this.selectedFigure = menuSnap.targetFigure;
        this.onImageWrapChanged(act.value as ImageWrapMode);
        break;
      case 'imageCaption': {
        const fig = menuSnap.targetFigure || this.selectedFigure;
        if (fig) {
          let cap = fig.querySelector('figcaption');
          const prevText = cap?.textContent || 'Ilustración: Evidencia documental';
          const nextText = window.prompt('Pie de ilustración:', prevText);
          if (nextText !== null) {
            if (!nextText.trim()) {
              cap?.remove();
            } else {
              if (!cap) {
                cap = document.createElement('figcaption');
                fig.appendChild(cap);
              }
              cap.textContent = nextText.trim();
            }
            this.commitDomMutation(true);
            setTimeout(() => this.imageOverlayComponent?.syncOverlayBox(), 0);
          }
        }
        break;
      }
      case 'imageResetSize':
        if (menuSnap.targetFigure) this.selectedFigure = menuSnap.targetFigure;
        this.resetSelectedImageAspect();
        break;
      case 'imageDelete':
        if (menuSnap.targetFigure) this.selectedFigure = menuSnap.targetFigure;
        this.removeSelectedFigure();
        break;
      case 'editHeaderFooter':
        this.activateHeaderFooterEdit(act.value || 'header');
        break;
      case 'toggleFirstPageDiff':
        this.applyLayoutPatch({
          headerEnabled: true,
          headerFirstPageDifferent: !this.layout.headerFirstPageDifferent,
        });
        break;
      case 'togglePageNumbers':
        this.applyLayoutPatch({
          footerEnabled: true,
          footerShowPageNumbers: !this.layout.footerShowPageNumbers,
        });
        break;
      case 'disableHeaderFooter':
        if (act.value === 'header') this.applyLayoutPatch({ headerEnabled: false });
        else this.applyLayoutPatch({ footerEnabled: false, footerShowPageNumbers: false });
        this.editingHeaderFooter = null;
        break;
      case 'breakOrientation':
        if (menuSnap.targetBreak) {
          const orient = act.value as DocOrientation;
          menuSnap.targetBreak.setAttribute('data-section-break', 'true');
          menuSnap.targetBreak.setAttribute('data-orientation', orient);
          menuSnap.targetBreak.setAttribute(
            'data-break-label',
            `══ Salto de Sección (${orient === 'landscape' ? 'Horizontal' : 'Vertical'}) ══`
          );
          this.commitDomMutation(true);
        }
        break;
      case 'deleteBreak':
        if (menuSnap.targetBreak) {
          menuSnap.targetBreak.remove();
          this.commitDomMutation(true);
        }
        break;
    }
  }

  private execFormat(cmd: string, val?: string): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    this.selectionService.restoreSelection(root);
    document.execCommand(cmd, false, val);
    this.commitDomMutation(true);
    this.updateMiniToolbarPosition();
  }

  private insertSnippet(html: string): HTMLElement | null {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return null;
    const inserted = this.selectionService.insertHtmlAtSelection(root, html);
    this.commitDomMutation(true);
    return inserted;
  }

  // --- BLOQUES MODERNOS, SALTOS Y PÁGINAS ---
  private insertCalloutBlock(tone: CalloutTone): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    const range = this.selectionService.restoreSelection(root);
    const selectedText = range && !range.collapsed ? range.toString().trim() : '';

    const styles: Record<CalloutTone, { bg: string; border: string; title: string }> = {
      info: { bg: '#eff6ff', border: '#2563eb', title: 'NOTA INFORMATIVA' },
      warning: { bg: '#fffbeb', border: '#d97706', title: 'ATENCIÓN / OBSERVACIÓN' },
      danger: { bg: '#fef2f2', border: '#dc2626', title: 'DIRECTIVA DE SEGURIDAD' },
      success: { bg: '#f0fdf4', border: '#16a34a', title: 'CONFORMIDAD / RESOLUCIÓN' },
    };
    const cfg = styles[tone] || styles.info;
    const bodyText = selectedText || 'Detalle aquí la observación institucional o instrucción destacada.';

    const html =
      `<aside class="sdc-callout" data-callout="${tone}" ` +
      `style="background-color: ${cfg.bg}; border-left: 4px solid ${cfg.border}; border-radius: 6px; padding: 11px 15px; margin: 12px 0;">` +
      `<p style="margin: 0 0 3px; font-size: 9.5pt; font-weight: 800; letter-spacing: 0.6px; color: ${cfg.border};">${cfg.title}</p>` +
      `<p style="margin: 0; color: #0f172a;">${bodyText}</p>` +
      `</aside><p><br></p>`;

    this.insertSnippet(html);
  }

  private insertSignatureBlock(signers: 1 | 2): void {
    const name = this.authorName || 'Funcionario Autorizado';
    const role = this.authorRole || 'Cargo Institucional';
    if (signers === 1) {
      this.insertSnippet(
        `<div style="margin: 34px auto 14px; text-align: center; max-width: 320px;">` +
          `<div style="border-top: 1.5px solid #334155; padding-top: 6px;">` +
          `<strong>${name}</strong><br>` +
          `<span style="font-size: 9.5pt; color: #64748b;">${role}</span>` +
          `</div></div><p><br></p>`
      );
    } else {
      this.insertSnippet(
        `<table class="sdc-columns-table" style="width: 100%; border-collapse: collapse; margin: 30px 0 14px; table-layout: fixed;">` +
          `<tr>` +
          `<td style="width: 50%; text-align: center; padding: 24px 14px 4px; border: none;">` +
          `<div style="border-top: 1.5px solid #334155; width: 82%; margin: 0 auto; padding-top: 6px;">` +
          `<strong>${name}</strong><br><span style="font-size: 9.5pt; color: #64748b;">${role}</span>` +
          `</div></td>` +
          `<td style="width: 50%; text-align: center; padding: 24px 14px 4px; border: none;">` +
          `<div style="border-top: 1.5px solid #334155; width: 82%; margin: 0 auto; padding-top: 6px;">` +
          `<strong>AUTORIDAD QUE APRUEBA</strong><br><span style="font-size: 9.5pt; color: #64748b;">Firma y Sello</span>` +
          `</div></td>` +
          `</tr></table><p><br></p>`
      );
    }
  }

  private insertOfficialStamp(label: string): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    const stamp = this.imageProcessor.generateOfficialStampPng(label);
    const currentSheet = this.sheets[Math.max(0, this.currentPage - 1)];
    const topBase = (currentSheet?.topOffsetPx || 0) + 140;
    const leftBase = Math.round(this.primarySheetWidthPx / 2 - 75);

    const fig = document.createElement('figure');
    fig.className = 'sdc-figure sdc-wrap-behind-text';
    fig.contentEditable = 'false';
    fig.setAttribute('data-wrap', 'behind-text');
    fig.setAttribute('data-crop', '0,0,0,0');
    fig.setAttribute(
      'style',
      this.imageProcessor.computeFigureInlineStyle('behind-text', 150, 150, leftBase, topBase)
    );
    fig.innerHTML =
      `<img src="${stamp.dataUrl}" alt="Sello ${label}" data-img-id="${stamp.imgId}" ` +
      `data-orig-w="${stamp.width}" data-orig-h="${stamp.height}" ` +
      `style="width: 100%; height: 100%; object-fit: fill; display: block;" />`;

    root.appendChild(fig);
    this.selectedFigure = fig;
    this.commitDomMutation(true);
    setTimeout(() => this.imageOverlayComponent?.syncOverlayBox(), 10);
  }

  private createPageBreakNode(sectionOrientation?: DocOrientation): HTMLElement {
    const div = document.createElement('div');
    div.className = 'sdc-page-break';
    div.contentEditable = 'false';
    div.setAttribute('style', 'page-break-after: always; break-after: page; height: 28px;');
    if (sectionOrientation) {
      div.setAttribute('data-section-break', 'true');
      div.setAttribute('data-orientation', sectionOrientation);
      div.setAttribute(
        'data-break-label',
        `══ Salto de Sección (${sectionOrientation === 'landscape' ? 'Horizontal' : 'Vertical'}) ══`
      );
    } else {
      div.setAttribute('data-page-break', 'true');
      div.setAttribute('data-break-label', '┈┈ Salto de Página (Clic derecho o Backspace para unir) ┈┈');
    }
    return div;
  }

  insertPageBreak(): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    const range = this.selectionService.restoreSelection(root);
    if (!range) return;

    const breakNode = this.createPageBreakNode();
    const nextP = document.createElement('p');
    nextP.innerHTML = '<br>';

    const topBlock = this.getTopLevelChild(root, range.startContainer);
    if (topBlock && topBlock.parentNode === root) {
      topBlock.after(breakNode);
      breakNode.after(nextP);
    } else {
      root.appendChild(breakNode);
      root.appendChild(nextP);
    }

    this.placeCaretAtStart(nextP);
    this.commitDomMutation(true);
    setTimeout(() => nextP.scrollIntoView({ behavior: 'smooth', block: 'center' }), 25);
  }

  insertSectionBreak(orientation: DocOrientation): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    const range = this.selectionService.restoreSelection(root);
    const breakNode = this.createPageBreakNode(orientation);
    const nextP = document.createElement('p');
    nextP.innerHTML = '<br>';

    const topBlock = range ? this.getTopLevelChild(root, range.startContainer) : null;
    if (topBlock && topBlock.parentNode === root) {
      topBlock.after(breakNode);
      breakNode.after(nextP);
    } else {
      root.appendChild(breakNode);
      root.appendChild(nextP);
    }

    this.placeCaretAtStart(nextP);
    this.commitDomMutation(true);
    setTimeout(() => nextP.scrollIntoView({ behavior: 'smooth', block: 'center' }), 25);
  }

  /** Acción limpia del Hover Reveal en la brecha entre la hoja pageNum y pageNum+1. */
  insertPageAtBoundary(afterPageNumber: number, event: MouseEvent): void {
    event.stopPropagation();
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    const sheet = this.sheets.find(s => s.pageNumber === afterPageNumber);
    if (!sheet) {
      this.appendNewPageAtEnd(event);
      return;
    }

    const boundaryBottom = sheet.topOffsetPx + sheet.heightPx;
    const children = Array.from(root.children) as HTMLElement[];
    let anchorEl: HTMLElement | null = null;
    for (const ch of children) {
      if (ch.offsetTop < boundaryBottom) {
        anchorEl = ch;
      } else {
        break;
      }
    }

    const breakBefore = this.createPageBreakNode();
    const emptyPageP = document.createElement('p');
    emptyPageP.innerHTML = '<br>';
    const breakAfter = this.createPageBreakNode();

    if (anchorEl) {
      // Si el último nodo de esa hoja ya es un salto de página, solo insertamos la hoja vacía después de él
      if (anchorEl.hasAttribute('data-page-break') || anchorEl.hasAttribute('data-section-break')) {
        anchorEl.after(emptyPageP);
        emptyPageP.after(breakAfter);
      } else {
        anchorEl.after(breakBefore);
        breakBefore.after(emptyPageP);
        emptyPageP.after(breakAfter);
      }
    } else {
      root.appendChild(breakBefore);
      root.appendChild(emptyPageP);
    }

    this.placeCaretAtStart(emptyPageP);
    this.commitDomMutation(true);
    setTimeout(() => emptyPageP.scrollIntoView({ behavior: 'smooth', block: 'center' }), 30);
  }

  /** Acción limpia del Hover Reveal al pie de la última hoja. */
  appendNewPageAtEnd(event: MouseEvent): void {
    event.stopPropagation();
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    if (!root.innerHTML.trim()) {
      const firstP = document.createElement('p');
      firstP.innerHTML = '<br>';
      root.appendChild(firstP);
    }
    const breakNode = this.createPageBreakNode();
    const nextP = document.createElement('p');
    nextP.innerHTML = '<br>';
    root.appendChild(breakNode);
    root.appendChild(nextP);
    this.placeCaretAtStart(nextP);
    this.commitDomMutation(true);
    setTimeout(() => nextP.scrollIntoView({ behavior: 'smooth', block: 'center' }), 30);
  }

  deletePageAtBoundary(pageNumber: number, event: MouseEvent): void {
    event.stopPropagation();
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    const breaks = Array.from(
      root.querySelectorAll('[data-page-break="true"], [data-section-break="true"], .sdc-page-break, .sdc-page-break-gap')
    ) as HTMLElement[];
    const targetBreak = breaks[pageNumber - 2] || breaks[breaks.length - 1];
    if (!targetBreak) return;

    const nextEl = targetBreak.nextElementSibling as HTMLElement | null;
    const prevEl = targetBreak.previousElementSibling as HTMLElement | null;
    targetBreak.remove();
    if (nextEl && (nextEl.textContent || '').trim() === '' && !nextEl.querySelector('img,table')) {
      nextEl.remove();
    }
    if (prevEl) {
      this.placeCaretAtEnd(prevEl);
    }
    this.commitDomMutation(true);
  }

  toggleCollapseWhiteSpace(event: MouseEvent): void {
    event.stopPropagation();
    this.applyLayoutPatch({ collapseWhiteSpace: !this.layout.collapseWhiteSpace });
  }

  scrollToPage(pageNum: number): void {
    const desk = this.deskViewportRef?.nativeElement;
    const sheet = this.sheets.find(s => s.pageNumber === pageNum);
    const root = this.editorRootRef?.nativeElement;
    if (!desk || !sheet) return;
    const scale = this.layout.zoomPct / 100;
    desk.scrollTo({ top: Math.max(0, sheet.topOffsetPx * scale), behavior: 'smooth' });

    if (root) {
      root.focus();
      if (pageNum > 1) {
        const breaks = Array.from(
          root.querySelectorAll('[data-page-break="true"], [data-section-break="true"], .sdc-page-break, .sdc-page-break-gap')
        ) as HTMLElement[];
        const targetBreak = breaks[pageNum - 2];
        if (targetBreak) {
          let nextEl = targetBreak.nextElementSibling as HTMLElement | null;
          if (!nextEl) {
            nextEl = document.createElement('p');
            nextEl.innerHTML = '<br>';
            targetBreak.after(nextEl);
          }
          this.placeCaretAtStart(nextEl);
          return;
        }
      }
      const children = Array.from(root.children) as HTMLElement[];
      const targetChild = children.find(ch => ch.offsetTop >= sheet.topOffsetPx - 24) || children[children.length - 1];
      if (targetChild) {
        this.placeCaretAtStart(targetChild);
      }
    }
  }

  adjustZoom(delta: number): void {
    const next = Math.max(50, Math.min(200, this.layout.zoomPct + delta));
    this.applyLayoutPatch({ zoomPct: next });
  }

  // --- TABLAS, IMÁGENES, REGLA, ENCABEZADOS Y PORTAPAPELES ---
  private runTableOperation(op: string, cell: HTMLTableCellElement | null): void {
    if (!cell) return;
    switch (op) {
      case 'insertRowAbove':
        this.tableService.insertRow(cell, 'above');
        break;
      case 'insertRowBelow':
        this.tableService.insertRow(cell, 'below');
        break;
      case 'insertColLeft':
        this.tableService.insertColumn(cell, 'left');
        break;
      case 'insertColRight':
        this.tableService.insertColumn(cell, 'right');
        break;
      case 'mergeRight':
        this.tableService.mergeWithRightCell(cell);
        break;
      case 'splitCell':
        this.tableService.splitCell(cell);
        break;
      case 'deleteRow':
        this.tableService.deleteRow(cell);
        break;
      case 'deleteCol':
        this.tableService.deleteColumn(cell);
        break;
      case 'deleteTable':
        this.tableService.deleteTable(cell);
        break;
    }
    this.commitDomMutation(true);
  }

  async onImageFileSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input?.files?.[0];
    if (!file) return;
    await this.insertImageFile(file);
  }

  private async insertImageFile(file: File): Promise<void> {
    if (this.editingHeaderFooter) {
      const hfEl = document.querySelector('.hf-rich-editor') as HTMLElement | null;
      if (hfEl) {
        const processed = await this.imageProcessor.processUploadedFile(file);
        hfEl.focus();
        document.execCommand(
          'insertHTML',
          false,
          `<img src="${processed.dataUrl}" alt="${file.name}" style="max-height: 28px; width: auto; vertical-align: middle; margin: 0 6px;" />`
        );
        const isFirst = this.editingHeaderFooter === 'header' && this.layout.headerFirstPageDifferent;
        this.onHfRichInput(this.editingHeaderFooter, isFirst, hfEl.innerHTML);
        return;
      }
    }

    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    const processed = await this.imageProcessor.processUploadedFile(file);
    const maxW = Math.min(420, Math.round(this.primarySheetWidthPx * 0.56));
    const figHtml = this.imageProcessor.buildFigureHtml(processed, file.name, maxW, 'top-bottom') + '<p><br></p>';
    const inserted = this.insertSnippet(figHtml);
    if (inserted && inserted.classList.contains('sdc-figure')) {
      this.selectedFigure = inserted;
      this.refreshActiveFormat();
      setTimeout(() => this.imageOverlayComponent?.syncOverlayBox(), 15);
    }
  }

  onImageOverlayMutated(): void {
    this.commitDomMutation(true);
  }

  onImageWrapChanged(wrap: ImageWrapMode): void {
    if (!this.selectedFigure) return;
    this.imageProcessor.applyWrapMode(
      this.selectedFigure,
      wrap,
      this.editorRootRef?.nativeElement || null
    );
    this.commitDomMutation(true);
    setTimeout(() => this.imageOverlayComponent?.syncOverlayBox(), 10);
  }

  resetSelectedImageAspect(): void {
    if (!this.selectedFigure) return;
    const img = this.selectedFigure.querySelector('img');
    if (!img) return;
    const natW = img.naturalWidth || Number(img.getAttribute('data-orig-w')) || 300;
    const natH = img.naturalHeight || Number(img.getAttribute('data-orig-h')) || 200;
    const currentW = parseFloat(this.selectedFigure.style.width || '') || 280;
    const restoredH = Math.max(28, Math.round(currentW * (natH / Math.max(1, natW))));
    this.selectedFigure.style.height = `${restoredH}px`;
    this.commitDomMutation(true);
    setTimeout(() => this.imageOverlayComponent?.syncOverlayBox(), 10);
  }

  removeSelectedFigure(): void {
    if (!this.selectedFigure) return;
    this.selectedFigure.remove();
    this.selectedFigure = null;
    this.commitDomMutation(true);
  }

  onRulerMarginsChange(ev: {
    marginLeftPx: number;
    marginRightPx: number;
    firstLineIndentPx: number;
    commit: boolean;
  }): void {
    this.layout = {
      ...this.layout,
      marginPreset: 'custom',
      marginLeftPx: ev.marginLeftPx,
      marginRightPx: ev.marginRightPx,
      firstLineIndentPx: ev.firstLineIndentPx,
    };
    this.schedulePaginationRecalc();
    this.imageOverlayComponent?.syncOverlayBox();
    if (ev.commit) {
      this.layoutChange.emit(this.layout);
      this.historyService.record(
        this.lastEmittedHtml,
        this.layout,
        this.selectionService.getSavedBookmark(),
        true
      );
    }
  }

  applyLayoutPatch(patch: Partial<DocLayoutMeta>): void {
    this.layout = { ...this.layout, ...patch };
    this.layoutChange.emit(this.layout);
    this.schedulePaginationRecalc();
    setTimeout(() => this.imageOverlayComponent?.syncOverlayBox(), 10);
  }

  activateHeaderFooterEdit(zone: 'header' | 'footer', event?: MouseEvent): void {
    event?.stopPropagation();
    if (zone === 'header' && !this.layout.headerEnabled) {
      this.layout = { ...this.layout, headerEnabled: true };
    } else if (zone === 'footer' && !this.layout.footerEnabled) {
      this.layout = { ...this.layout, footerEnabled: true };
    }
    this.editingHeaderFooter = zone;
    this.layoutChange.emit(this.layout);
    this.schedulePaginationRecalc();
    setTimeout(() => {
      const hfEl = document.querySelector('.hf-rich-editor') as HTMLElement | null;
      hfEl?.focus();
    }, 20);
  }

  onHeaderFooterTextChange(): void {
    this.layoutChange.emit({ ...this.layout });
  }

  getHfInitialHtml(zone: 'header' | 'footer', isFirstPageDiff: boolean): SafeHtml {
    const raw = zone === 'header'
      ? (isFirstPageDiff ? this.layout.headerFirstPageText : this.layout.headerText)
      : this.layout.footerText;
    return this.sanitizer.bypassSecurityTrustHtml(raw || '');
  }

  getHfSafeHtml(raw: string): SafeHtml {
    return this.sanitizer.bypassSecurityTrustHtml(raw || '');
  }

  onHfRichInput(zone: 'header' | 'footer', isFirstPageDiff: boolean, html: string): void {
    if (zone === 'header') {
      if (isFirstPageDiff) {
        this.layout = { ...this.layout, headerFirstPageText: html };
      } else {
        this.layout = { ...this.layout, headerText: html };
      }
    } else {
      this.layout = { ...this.layout, footerText: html };
    }
    this.layoutChange.emit({ ...this.layout });
  }

  hfExec(action: 'bold' | 'h3' | 'alignCenter' | 'table' | 'image'): void {
    const hfEl = document.querySelector('.hf-rich-editor') as HTMLElement | null;
    if (!hfEl || !this.editingHeaderFooter) return;
    hfEl.focus();
    if (action === 'bold') {
      document.execCommand('bold', false);
    } else if (action === 'h3') {
      document.execCommand('formatBlock', false, 'H3');
    } else if (action === 'alignCenter') {
      document.execCommand('justifyCenter', false);
    } else if (action === 'table') {
      document.execCommand(
        'insertHTML',
        false,
        `<table style="width:100%; border-collapse:collapse; font-size:11px;"><tr><td style="border:1px solid #cbd5e1; padding:3px 6px;">Izquierda</td><td style="border:1px solid #cbd5e1; padding:3px 6px; text-align:right;">Derecha</td></tr></table>`
      );
    } else if (action === 'image') {
      this.imageFileInputRef?.nativeElement.click();
      return;
    }
    const isFirst = this.editingHeaderFooter === 'header' && this.layout.headerFirstPageDifferent;
    this.onHfRichInput(this.editingHeaderFooter, isFirst, hfEl.innerHTML);
  }

  closeHeaderFooterEdit(): void {
    if (!this.editingHeaderFooter) return;
    this.editingHeaderFooter = null;
    this.layoutChange.emit({ ...this.layout });
  }

  onDragOver(event: DragEvent): void {
    if (event.dataTransfer?.types?.includes('Files')) {
      event.preventDefault();
    }
  }

  async onDropFiles(event: DragEvent): Promise<void> {
    const files = Array.from(event.dataTransfer?.files || []).filter(f => f.type.startsWith('image/'));
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const root = this.editorRootRef?.nativeElement;
    if (root) {
      this.selectionService.captureSelectionAtPoint(root, event.clientX, event.clientY);
    }
    for (const f of files) {
      await this.insertImageFile(f);
    }
  }

  async onSurfacePaste(event: ClipboardEvent): Promise<void> {
    // 1. Si el portapapeles trae una imagen (ej. captura de pantalla), procesarla y envolverla en sdc-figure
    const items = Array.from(event.clipboardData?.items || []);
    const imgItem = items.find(it => it.type.startsWith('image/'));
    if (imgItem) {
      const file = imgItem.getAsFile();
      if (file) {
        event.preventDefault();
        await this.insertImageFile(file);
        return;
      }
    }

    // 2. Si el editor está vacío y no está en Modo Documento, notificar texto crudo por si es JSON/Markdown/Código
    if (!this.layout.isDocumentMode) {
      const text = event.clipboardData?.getData('text/plain') || '';
      const isEmpty = !(this.editorRootRef?.nativeElement?.innerText || '').trim();
      if (isEmpty && text.trim().length >= 12) {
        this.rawPasteDetected.emit(text);
      }
    }
  }

  private async handleClipboardAction(mode: 'cut' | 'copy' | 'paste' | 'pastePlain'): Promise<void> {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    const range = this.selectionService.restoreSelection(root);

    if (mode === 'copy' || mode === 'cut') {
      document.execCommand(mode, false);
      if (mode === 'cut') this.commitDomMutation(true);
      return;
    }

    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        if (mode === 'pastePlain') {
          const escaped = text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/\r?\n/g, '<br>');
          this.insertSnippet(escaped);
        } else {
          if (range) document.execCommand('insertText', false, text);
          this.commitDomMutation(true);
        }
      }
    } catch {
      document.execCommand('paste', false);
    }
  }

  performUndo(): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    const snap = this.historyService.undo(
      this.lastEmittedHtml,
      this.layout,
      this.selectionService.getSavedBookmark()
    );
    if (!snap) return;
    this.applySnapshot(snap.html, snap.layout, snap.bookmark);
  }

  performRedo(): void {
    const snap = this.historyService.redo();
    if (!snap) return;
    this.applySnapshot(snap.html, snap.layout, snap.bookmark);
  }

  private applySnapshot(html: string, layout: DocLayoutMeta, bookmark: any): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    this.selectedFigure = null;
    root.innerHTML = html;
    this.lastEmittedHtml = html;
    this.layout = { ...layout };
    this.layoutChange.emit(this.layout);
    this.contentHtmlChange.emit(html);
    this.recalculatePaginationSync();
    this.selectionService.restoreSelection(root, bookmark);
    this.refreshActiveFormat();
  }

  private getTopLevelChild(root: HTMLElement, node: Node): HTMLElement | null {
    let curr: Node | null = node;
    while (curr && curr.parentNode !== root) {
      curr = curr.parentNode;
    }
    return curr && curr.nodeType === Node.ELEMENT_NODE ? (curr as HTMLElement) : null;
  }

  private placeCaretAtStart(el: HTMLElement): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    root.focus({ preventScroll: true });
    const r = document.createRange();
    r.setStart(el, 0);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    this.selectionService.saveSelection(root);
  }

  private placeCaretAtEnd(el: HTMLElement): void {
    const root = this.editorRootRef?.nativeElement;
    if (!root) return;
    root.focus({ preventScroll: true });
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    this.selectionService.saveSelection(root);
  }
}
