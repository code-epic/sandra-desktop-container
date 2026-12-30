export type DocPageSize = 'letter' | 'a4' | 'legal' | 'fluid';
export type DocOrientation = 'portrait' | 'landscape';
export type DocMarginPreset = 'normal' | 'narrow' | 'wide' | 'custom';
export type ImageWrapMode =
  | 'inline'
  | 'square-left'
  | 'square-right'
  | 'top-bottom'
  | 'behind-text'
  | 'front-text';
export type WatermarkAngle = 'diagonal' | 'horizontal';
export type SecurityClassification =
  | ''
  | 'USO OFICIAL'
  | 'CONFIDENCIAL'
  | 'RESERVADO'
  | 'ESTRICTO SECRETO';
export type RibbonTab = 'home' | 'insert' | 'layout' | 'security' | 'image' | 'table';
export type CalloutTone = 'info' | 'warning' | 'danger' | 'success';
export type TableStylePreset = 'institutional' | 'grid' | 'zebra' | 'minimal';

export interface DocLayoutMeta {
  isDocumentMode: boolean;
  pageSize: DocPageSize;
  orientation: DocOrientation;
  marginPreset: DocMarginPreset;
  marginLeftPx: number;
  marginRightPx: number;
  marginTopPx: number;
  marginBottomPx: number;
  firstLineIndentPx: number;
  columns: 1 | 2 | 3;
  headerEnabled: boolean;
  headerText: string;
  headerFirstPageDifferent: boolean;
  headerFirstPageText: string;
  footerEnabled: boolean;
  footerText: string;
  footerShowPageNumbers: boolean;
  watermarkText: string;
  watermarkAngle: WatermarkAngle;
  watermarkOpacity: number;
  classification: SecurityClassification;
  showRuler: boolean;
  showFormattingMarks: boolean;
  collapseWhiteSpace: boolean;
  zoomPct: number;
}

export interface RenderedSheet {
  pageNumber: number;
  widthPx: number;
  heightPx: number;
  topOffsetPx: number;
  orientation: DocOrientation;
  isFirstPage: boolean;
  sectionIndex: number;
}

export interface ActiveFormatState {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  align: 'left' | 'center' | 'right' | 'justify';
  fontFamily: string;
  fontSizePt: number;
  blockTag: string;
  lineHeight: string;
  inList: 'ul' | 'ol' | 'tree' | null;
  inTable: boolean;
  tableCell: HTMLTableCellElement | null;
  selectedImage: HTMLImageElement | null;
  selectedFigure: HTMLElement | null;
}

export interface CropPercentages {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ContextMenuState {
  visible: boolean;
  x: number;
  y: number;
  kind: 'selection' | 'caret' | 'table' | 'image' | 'header-footer' | 'page-break';
  targetCell: HTMLTableCellElement | null;
  targetFigure: HTMLElement | null;
  targetImage: HTMLImageElement | null;
  targetBreak: HTMLElement | null;
  headerFooterZone: 'header' | 'footer' | null;
}

export const DEFAULT_DOC_LAYOUT: DocLayoutMeta = {
  isDocumentMode: false,
  pageSize: 'letter',
  orientation: 'portrait',
  marginPreset: 'normal',
  marginLeftPx: 56,
  marginRightPx: 56,
  marginTopPx: 48,
  marginBottomPx: 48,
  firstLineIndentPx: 0,
  columns: 1,
  headerEnabled: false,
  headerText: 'INSTITUCIÓN / DOCUMENTO OFICIAL',
  headerFirstPageDifferent: false,
  headerFirstPageText: 'PORTADA / DESPACHO OFICIAL',
  footerEnabled: false,
  footerText: 'Documento controlado · Sandra',
  footerShowPageNumbers: true,
  watermarkText: '',
  watermarkAngle: 'diagonal',
  watermarkOpacity: 0.11,
  classification: '',
  showRuler: true,
  showFormattingMarks: false,
  collapseWhiteSpace: false,
  zoomPct: 100,
};

/** Dimensiones físicas en píxeles a 96 DPI ampliadas para aprovechamiento cómodo del escritorio. */
export const PAGE_DIMENSIONS_PX: Record<Exclude<DocPageSize, 'fluid'>, { width: number; height: number }> = {
  letter: { width: 860, height: 1113 }, // 8.5" x 11" proporcionado
  a4: { width: 840, height: 1188 },     // 210mm x 297mm proporcionado
  legal: { width: 860, height: 1416 },  // 8.5" x 14" proporcionado
};

export function getSheetDimensionsPx(
  size: DocPageSize,
  orientation: DocOrientation
): { width: number; height: number } {
  const base = size === 'fluid' ? PAGE_DIMENSIONS_PX.letter : PAGE_DIMENSIONS_PX[size];
  return orientation === 'landscape'
    ? { width: base.height, height: base.width }
    : { width: base.width, height: base.height };
}

/**
 * Empaqueta el cuerpo HTML redactado en Modo Documento dentro de una envoltura semántica
 * autodescriptiva (.sdc-doc-envelope) para que destinatarios y exportador PDF conserven 1:1
 * el tamaño de hoja, orientación, márgenes, cabecera, pie, clasificación y marca de agua.
 */
export function wrapCanonicalDocumentHtml(innerBodyHtml: string, layout: DocLayoutMeta): string {
  if (!layout.isDocumentMode) {
    return innerBodyHtml;
  }

  const escAttr = (v: string) =>
    (v || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

  const unwrapped = extractDocumentEnvelope(innerBodyHtml).bodyHtml;

  const attrs = [
    `class="sdc-doc-envelope sdc-page-${layout.pageSize} sdc-orient-${layout.orientation}"`,
    `data-sdc-doc="v1"`,
    `data-page-size="${layout.pageSize}"`,
    `data-orientation="${layout.orientation}"`,
    `data-margin-px="${Math.round(layout.marginLeftPx)}"`,
    `data-sdc-margin-right="${Math.round(layout.marginRightPx)}"`,
    `data-margin-top-px="${Math.round(layout.marginTopPx)}"`,
    `data-margin-bottom-px="${Math.round(layout.marginBottomPx)}"`,
    `data-first-indent-px="${Math.round(layout.firstLineIndentPx)}"`,
    `data-cols="${layout.columns}"`,
  ];

  if (layout.watermarkText) {
    attrs.push(`data-watermark="${escAttr(layout.watermarkText)}"`);
    attrs.push(`data-watermark-angle="${layout.watermarkAngle}"`);
    attrs.push(`data-watermark-opacity="${layout.watermarkOpacity}"`);
  }
  if (layout.classification) {
    attrs.push(`data-classification="${escAttr(layout.classification)}"`);
  }
  if (layout.headerEnabled && layout.headerFirstPageDifferent) {
    attrs.push(`data-header-first-diff="true"`);
    attrs.push(`data-header-first="${escAttr(layout.headerFirstPageText)}"`);
  }

  const headerBlock = layout.headerEnabled && layout.headerText.trim()
    ? `<header class="sdc-doc-running-header">${escAttr(layout.headerText.trim())}</header>`
    : '';
  const footerBlock = layout.footerEnabled
    ? `<footer class="sdc-doc-running-footer" data-sdc-page-nums="${layout.footerShowPageNumbers ? 'true' : 'false'}">${escAttr(layout.footerText.trim())}</footer>`
    : '';

  return `<div ${attrs.join(' ')}>${headerBlock}<section class="sdc-doc-section" data-orientation="${layout.orientation}" data-cols="${layout.columns}">${unwrapped}</section>${footerBlock}</div>`;
}

/**
 * Extrae metadatos de documento y HTML interior limpio a partir de un cuerpo recibido o borrador.
 */
export function extractDocumentEnvelope(
  rawHtml: string,
  explicitLayout?: Partial<DocLayoutMeta> | null
): { isDocument: boolean; layout: DocLayoutMeta; bodyHtml: string } {
  const mergedBase: DocLayoutMeta = {
    ...DEFAULT_DOC_LAYOUT,
    ...(explicitLayout || {}),
  };

  if (!rawHtml || !rawHtml.trim()) {
    return {
      isDocument: Boolean(explicitLayout?.isDocumentMode),
      layout: mergedBase,
      bodyHtml: '',
    };
  }

  if (typeof DOMParser === 'undefined') {
    return { isDocument: Boolean(explicitLayout?.isDocumentMode), layout: mergedBase, bodyHtml: rawHtml };
  }

  const doc = new DOMParser().parseFromString(`<div>${rawHtml}</div>`, 'text/html');
  const container = doc.body.firstElementChild as HTMLElement | null;
  const env = container?.querySelector(':scope > .sdc-doc-envelope, :scope > [data-sdc-doc="v1"]') as HTMLElement | null;

  if (!env) {
    return {
      isDocument: Boolean(explicitLayout?.isDocumentMode),
      layout: mergedBase,
      bodyHtml: rawHtml,
    };
  }

  const pageSizeAttr = (env.getAttribute('data-page-size') || 'letter') as DocPageSize;
  const orientAttr = (env.getAttribute('data-orientation') || 'portrait') as DocOrientation;
  const marginLeft = Number(env.getAttribute('data-margin-px')) || mergedBase.marginLeftPx;
  const marginRight = Number(env.getAttribute('data-sdc-margin-right')) || marginLeft;
  const marginTop = Number(env.getAttribute('data-margin-top-px')) || mergedBase.marginTopPx;
  const marginBottom = Number(env.getAttribute('data-margin-bottom-px')) || mergedBase.marginBottomPx;
  const firstIndent = Number(env.getAttribute('data-first-indent-px')) || 0;
  const colsRaw = Number(env.getAttribute('data-cols')) || 1;
  const cols = (colsRaw === 2 || colsRaw === 3 ? colsRaw : 1) as 1 | 2 | 3;

  const headerEl = env.querySelector(':scope > header.sdc-doc-running-header');
  const footerEl = env.querySelector(':scope > footer.sdc-doc-running-footer');
  const sectionEl = env.querySelector(':scope > section.sdc-doc-section');

  const layout: DocLayoutMeta = {
    ...mergedBase,
    isDocumentMode: true,
    pageSize: ['letter', 'a4', 'legal', 'fluid'].includes(pageSizeAttr) ? pageSizeAttr : 'letter',
    orientation: orientAttr === 'landscape' ? 'landscape' : 'portrait',
    marginLeftPx: marginLeft,
    marginRightPx: marginRight,
    marginTopPx: marginTop,
    marginBottomPx: marginBottom,
    firstLineIndentPx: firstIndent,
    columns: cols,
    watermarkText: env.getAttribute('data-watermark') || mergedBase.watermarkText || '',
    watermarkAngle: (env.getAttribute('data-watermark-angle') as WatermarkAngle) || mergedBase.watermarkAngle || 'diagonal',
    watermarkOpacity: Number(env.getAttribute('data-watermark-opacity')) || mergedBase.watermarkOpacity || 0.11,
    classification: (env.getAttribute('data-classification') as SecurityClassification) || mergedBase.classification || '',
    headerEnabled: Boolean(headerEl) || Boolean(explicitLayout?.headerEnabled),
    headerText: headerEl?.textContent || mergedBase.headerText,
    headerFirstPageDifferent: env.getAttribute('data-header-first-diff') === 'true' || Boolean(explicitLayout?.headerFirstPageDifferent),
    headerFirstPageText: env.getAttribute('data-header-first') || mergedBase.headerFirstPageText,
    footerEnabled: Boolean(footerEl) || Boolean(explicitLayout?.footerEnabled),
    footerText: footerEl?.textContent || mergedBase.footerText,
    footerShowPageNumbers: footerEl ? footerEl.getAttribute('data-sdc-page-nums') !== 'false' : mergedBase.footerShowPageNumbers,
  };

  let bodyHtml = '';
  if (sectionEl) {
    bodyHtml = sectionEl.innerHTML;
  } else {
    const clone = env.cloneNode(true) as HTMLElement;
    clone.querySelectorAll(':scope > header.sdc-doc-running-header, :scope > footer.sdc-doc-running-footer').forEach(n => n.remove());
    bodyHtml = clone.innerHTML;
  }

  return { isDocument: true, layout, bodyHtml };
}
