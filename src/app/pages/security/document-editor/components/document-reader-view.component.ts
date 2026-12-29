import {
  AfterViewInit,
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
  ViewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { MailFormatService, BodyFormat } from '../../../../core/services/mail-format.service';
import {
  DocLayoutMeta,
  extractDocumentEnvelope,
  getSheetDimensionsPx,
  RenderedSheet,
} from '../models/document-model';
import { DocPaginationService } from '../services/doc-pagination.service';

@Component({
  selector: 'app-document-reader-view',
  standalone: true,
  imports: [CommonModule],
  template: `
    <!-- CASO A: MENSAJE RECIBIDO EN MODO DOCUMENTO (Fidelidad 1:1 en hojas físicas) -->
    <div class="sdc-reader-doc-shell" *ngIf="isDocumentEnvelope; else standardHtmlView">
      <div class="reader-doc-toolbar">
        <span class="reader-doc-badge">
          <i class="fas fa-file-word"></i> Documento Formal · {{ totalPages }} {{ totalPages === 1 ? 'página' : 'páginas' }}
        </span>
        <span class="reader-class-chip" *ngIf="docLayout.classification" [attr.data-level]="docLayout.classification">
          <i class="fas fa-shield-alt"></i> {{ docLayout.classification }}
        </span>
        <div class="reader-spacer"></div>
        <button type="button" class="r-zoom-btn" (click)="adjustZoom(-10)" title="Alejar">−</button>
        <span class="r-zoom-label">{{ readerZoom }}%</span>
        <button type="button" class="r-zoom-btn" (click)="adjustZoom(10)" title="Acercar">+</button>
        <button
          type="button"
          class="r-pdf-btn"
          *ngIf="showExportButton"
          (click)="exportPdf.emit({ html: sanitizedFullHtml, layout: docLayout })"
          title="Exportar o Imprimir en Visor PDF">
          <i class="fas fa-file-pdf"></i> PDF
        </button>
      </div>

      <div class="reader-paper-desk">
        <div
          class="reader-zoom-stage"
          [style.zoom]="readerZoom + '%'"
          [style.width.px]="primaryWidthPx"
          [style.minHeight.px]="totalStackHeightPx">

          <!-- Hojas físicas de fondo con cabecera, marca de agua y pie en cada página -->
          <div class="reader-sheets-backdrop" [style.height.px]="totalStackHeightPx">
            <div
              class="reader-sheet"
              *ngFor="let sheet of sheets"
              [style.top.px]="sheet.topOffsetPx"
              [style.width.px]="sheet.widthPx"
              [style.height.px]="sheet.heightPx">

              <div
                class="r-class-banner top"
                *ngIf="docLayout.classification"
                [attr.data-level]="docLayout.classification">
                CLASIFICACIÓN: {{ docLayout.classification }} · ECOSISTEMA SANDRA
              </div>

              <div
                class="r-header"
                *ngIf="docLayout.headerEnabled"
                [style.paddingLeft.px]="docLayout.marginLeftPx"
                [style.paddingRight.px]="docLayout.marginRightPx"
                [style.top.px]="docLayout.classification ? 22 : 8">
                {{ sheet.isFirstPage && docLayout.headerFirstPageDifferent ? docLayout.headerFirstPageText : docLayout.headerText }}
              </div>

              <div
                class="r-watermark"
                *ngIf="docLayout.watermarkText"
                [class.horizontal]="docLayout.watermarkAngle === 'horizontal'"
                [style.opacity]="docLayout.watermarkOpacity">
                {{ docLayout.watermarkText }}
              </div>

              <div
                class="r-footer"
                *ngIf="docLayout.footerEnabled || docLayout.footerShowPageNumbers"
                [style.paddingLeft.px]="docLayout.marginLeftPx"
                [style.paddingRight.px]="docLayout.marginRightPx"
                [style.bottom.px]="docLayout.classification ? 22 : 8">
                <span>{{ docLayout.footerEnabled ? docLayout.footerText : '' }}</span>
                <span class="r-page-num" *ngIf="docLayout.footerShowPageNumbers">
                  Página {{ sheet.pageNumber }} de {{ totalPages }}
                </span>
              </div>

              <div
                class="r-class-banner bottom"
                *ngIf="docLayout.classification"
                [attr.data-level]="docLayout.classification">
                CLASIFICACIÓN: {{ docLayout.classification }} · PÁG. {{ sheet.pageNumber }}/{{ totalPages }}
              </div>
            </div>
          </div>

          <!-- Cuerpo sanitizado renderizado exactamente sobre la geometría de las hojas -->
          <div
            #readerBodyEl
            class="reader-doc-body"
            [class.cols-2]="docLayout.columns === 2"
            [class.cols-3]="docLayout.columns === 3"
            [style.width.px]="primaryWidthPx"
            [style.minHeight.px]="totalStackHeightPx"
            [style.paddingTop.px]="topInsetPx"
            [style.paddingBottom.px]="bottomInsetPx"
            [style.paddingLeft.px]="docLayout.marginLeftPx"
            [style.paddingRight.px]="docLayout.marginRightPx"
            [style.--sdc-first-indent]="docLayout.firstLineIndentPx + 'px'"
            [innerHTML]="trustedBodyHtml">
          </div>
        </div>
      </div>
    </div>

    <!-- CASO B: MENSAJE HTML ESTÁNDAR / MARKDOWN / JSON / CÓDIGO (Sanitizado Zero-Trust) -->
    <ng-template #standardHtmlView>
      <div class="sdc-reader-standard-html" [innerHTML]="trustedBodyHtml"></div>
    </ng-template>
  `,
  styles: [`
    .sdc-reader-doc-shell {
      border: 1px solid #cbd5e1;
      border-radius: 10px;
      overflow: hidden;
      background: #dde3ec;
      margin: 4px 0;
    }
    .reader-doc-toolbar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      background: #f8fafc;
      border-bottom: 1px solid #cbd5e1;
      font-size: 11.5px;
    }
    .reader-doc-badge {
      font-weight: 700;
      color: #1e293b;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .reader-doc-badge i {
      color: #16a34a;
    }
    .reader-class-chip {
      font-size: 10px;
      font-weight: 800;
      color: #ffffff;
      background: #1e3a8a;
      padding: 2px 8px;
      border-radius: 999px;
    }
    .reader-class-chip[data-level="CONFIDENCIAL"] { background: #b45309; }
    .reader-class-chip[data-level="RESERVADO"],
    .reader-class-chip[data-level="ESTRICTO SECRETO"] { background: #b91c1c; }

    .reader-spacer { flex: 1; }

    .r-zoom-btn {
      width: 22px;
      height: 22px;
      border: 1px solid #cbd5e1;
      border-radius: 5px;
      background: #ffffff;
      color: #334155;
      font-weight: 800;
      cursor: pointer;
    }
    .r-zoom-label {
      font-weight: 700;
      color: #475569;
      min-width: 36px;
      text-align: center;
    }
    .r-pdf-btn {
      height: 24px;
      padding: 0 9px;
      border: 1px solid #16a34a;
      border-radius: 6px;
      background: #16a34a;
      color: #ffffff;
      font-size: 11px;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }

    .reader-paper-desk {
      padding: 20px 18px 28px;
      overflow-x: auto;
    }
    .reader-zoom-stage {
      position: relative;
      margin: 0 auto;
    }
    .reader-sheets-backdrop {
      position: absolute;
      inset: 0;
      pointer-events: none;
      z-index: 1;
    }
    .reader-sheet {
      position: absolute;
      left: 50%;
      transform: translateX(-50%);
      background: #ffffff;
      border: 1px solid #cbd5e1;
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.1);
      overflow: hidden;
    }
    .r-class-banner {
      position: absolute;
      left: 0;
      right: 0;
      height: 18px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 9px;
      font-weight: 900;
      letter-spacing: 1px;
      color: #ffffff;
      background: #1e3a8a;
    }
    .r-class-banner.top { top: 0; }
    .r-class-banner.bottom { bottom: 0; }
    .r-class-banner[data-level="CONFIDENCIAL"] { background: #b45309; }
    .r-class-banner[data-level="RESERVADO"],
    .r-class-banner[data-level="ESTRICTO SECRETO"] { background: #b91c1c; }

    .r-header,
    .r-footer {
      position: absolute;
      left: 0;
      right: 0;
      height: 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
      font-weight: 600;
      color: #64748b;
      box-sizing: border-box;
    }
    .r-header { border-bottom: 1px solid #e2e8f0; }
    .r-footer { border-top: 1px solid #e2e8f0; }
    .r-page-num { font-weight: 700; margin-left: auto; }

    .r-watermark {
      position: absolute;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%) rotate(-35deg);
      font-size: 52px;
      font-weight: 900;
      letter-spacing: 8px;
      color: #334155;
      white-space: nowrap;
      text-transform: uppercase;
    }
    .r-watermark.horizontal {
      transform: translate(-50%, -50%) rotate(0deg);
    }

    .reader-doc-body {
      position: relative;
      z-index: 4;
      margin: 0 auto;
      box-sizing: border-box;
      color: #0f172a;
      font-family: 'Segoe UI', system-ui, Arial, sans-serif;
      font-size: 11pt;
      line-height: 1.55;
    }
    .reader-doc-body.cols-2 {
      column-count: 2;
      column-gap: 28px;
      column-rule: 1px solid #e2e8f0;
    }
    .reader-doc-body.cols-3 {
      column-count: 3;
      column-gap: 22px;
      column-rule: 1px solid #e2e8f0;
    }
    .reader-doc-body ::ng-deep p {
      margin: 0 0 8pt;
      text-indent: var(--sdc-first-indent, 0px);
    }
    .reader-doc-body ::ng-deep td p,
    .reader-doc-body ::ng-deep th p {
      text-indent: 0;
    }
    .reader-doc-body ::ng-deep ol.tree-list {
      counter-reset: treeitem;
      list-style: none;
      padding-left: 1.4em;
    }
    .reader-doc-body ::ng-deep ol.tree-list li {
      counter-increment: treeitem;
    }
    .reader-doc-body ::ng-deep ol.tree-list li::before {
      content: counters(treeitem, ".") ". ";
      font-weight: 700;
    }
  `],
})
export class DocumentReaderViewComponent implements OnChanges, AfterViewInit {
  @Input() rawHtml = '';
  @Input() bodyFormat: BodyFormat = 'html';
  @Input() bodySource = '';
  @Input() explicitDocLayout: Partial<DocLayoutMeta> | null = null;
  @Input() showExportButton = true;

  @Output() exportPdf = new EventEmitter<{ html: string; layout: DocLayoutMeta }>();

  @ViewChild('readerBodyEl') readerBodyRef?: ElementRef<HTMLElement>;

  isDocumentEnvelope = false;
  docLayout!: DocLayoutMeta;
  sanitizedFullHtml = '';
  trustedBodyHtml: SafeHtml = '';

  sheets: RenderedSheet[] = [];
  totalPages = 1;
  totalStackHeightPx = 1056;
  readerZoom = 90;

  constructor(
    private mailFormat: MailFormatService,
    private sanitizer: DomSanitizer,
    private paginationService: DocPaginationService
  ) {}

  get primaryWidthPx(): number {
    return getSheetDimensionsPx(this.docLayout.pageSize, this.docLayout.orientation).width;
  }

  get topInsetPx(): number {
    return this.paginationService.getTopBodyOffsetPx(this.docLayout);
  }

  get bottomInsetPx(): number {
    return this.paginationService.getBottomBodyOffsetPx(this.docLayout);
  }

  ngOnChanges(_changes: SimpleChanges): void {
    this.processIncomingContent();
  }

  ngAfterViewInit(): void {
    if (this.isDocumentEnvelope) {
      setTimeout(() => this.measureReaderSheets(), 20);
    }
  }

  adjustZoom(delta: number): void {
    this.readerZoom = Math.max(50, Math.min(150, this.readerZoom + delta));
  }

  private processIncomingContent(): void {
    if (this.bodyFormat !== 'html' && this.bodySource) {
      this.isDocumentEnvelope = false;
      const flat = this.mailFormat.flattenToHtml(this.bodyFormat, this.bodySource);
      this.sanitizedFullHtml = flat;
      this.trustedBodyHtml = this.sanitizer.bypassSecurityTrustHtml(flat);
      return;
    }

    const safeFull = this.mailFormat.sanitizeDocumentHtml(this.rawHtml || '');
    this.sanitizedFullHtml = safeFull;

    const extracted = extractDocumentEnvelope(safeFull, this.explicitDocLayout);
    this.isDocumentEnvelope = extracted.isDocument && extracted.layout.pageSize !== 'fluid';
    this.docLayout = extracted.layout;

    const bodyToTrust = this.isDocumentEnvelope
      ? this.mailFormat.sanitizeDocumentHtml(extracted.bodyHtml)
      : safeFull;
    this.trustedBodyHtml = this.sanitizer.bypassSecurityTrustHtml(bodyToTrust);

    if (this.isDocumentEnvelope) {
      setTimeout(() => this.measureReaderSheets(), 25);
    }
  }

  private measureReaderSheets(): void {
    const bodyEl = this.readerBodyRef?.nativeElement || null;
    if (!bodyEl) return;
    const metrics = this.paginationService.recalculateAndSyncDom(bodyEl, this.docLayout, true);
    this.sheets = metrics.sheets;
    this.totalPages = metrics.totalPages;
    this.totalStackHeightPx = metrics.totalStackHeightPx;
  }
}
