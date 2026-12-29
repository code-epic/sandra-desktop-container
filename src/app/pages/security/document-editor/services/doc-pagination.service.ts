import { Injectable } from '@angular/core';
import {
  DocLayoutMeta,
  DocOrientation,
  getSheetDimensionsPx,
  RenderedSheet,
} from '../models/document-model';

export interface PaginationMetrics {
  sheets: RenderedSheet[];
  totalPages: number;
  totalStackHeightPx: number;
  sheetGapPx: number;
  wordCount: number;
  charCount: number;
}

@Injectable({ providedIn: 'root' })
export class DocPaginationService {
  readonly NORMAL_GAP_PX = 26;
  readonly COLLAPSED_GAP_PX = 2;
  readonly HEADER_BAND_PX = 38;
  readonly FOOTER_BAND_PX = 36;
  readonly CLASSIFICATION_BAND_PX = 22;

  /**
   * Calcula las hojas físicas reales y sincroniza la altura de los saltos de página/sección
   * dentro del DOM editable para que la primera línea de cada página posterior comience
   * exactamente al inicio del área útil de la hoja k+1 (sin caer sobre brechas, cabeceras ni pies).
   */
  recalculateAndSyncDom(
    editorRoot: HTMLElement | null,
    layout: DocLayoutMeta,
    readOnly = false
  ): PaginationMetrics {
    const plainText = (editorRoot?.innerText || '').replace(/\u200B/g, '');
    const trimmed = plainText.trim();
    const wordCount = trimmed ? trimmed.split(/\s+/).length : 0;
    const charCount = plainText.replace(/\n/g, '').length;

    if (!editorRoot || !layout.isDocumentMode || layout.pageSize === 'fluid') {
      return {
        sheets: [
          {
            pageNumber: 1,
            widthPx: 816,
            heightPx: 1056,
            topOffsetPx: 0,
            orientation: layout.orientation,
            isFirstPage: true,
            sectionIndex: 0,
          },
        ],
        totalPages: 1,
        totalStackHeightPx: editorRoot?.scrollHeight || 600,
        sheetGapPx: 0,
        wordCount,
        charCount,
      };
    }

    const gapPx = layout.collapseWhiteSpace ? this.COLLAPSED_GAP_PX : this.NORMAL_GAP_PX;
    const dims = getSheetDimensionsPx(layout.pageSize, layout.orientation);
    const sheetH = dims.height;
    const pitchPx = sheetH + gapPx;

    const topInset = this.getTopBodyOffsetPx(layout);
    const bottomInset = this.getBottomBodyOffsetPx(layout);

    // 1. Ajustar cada salto de página (.sdc-page-break) o salto de sección (.sdc-section-break)
    // para que empuje exactamente hasta el inicio del área útil de la hoja siguiente.
    const breaks = Array.from(
      editorRoot.querySelectorAll('[data-page-break="true"], .sdc-page-break, .sdc-page-break-gap, [data-section-break="true"]')
    ) as HTMLElement[];

    // Resetear primero a altura mínima para medir posición natural real sin retroalimentación infinita
    for (const br of breaks) {
      br.style.height = '12px';
      br.style.marginTop = '8px';
      br.style.marginBottom = '0px';
    }

    if (!readOnly || breaks.length > 0) {
      for (const br of breaks) {
        const yInEditor = br.offsetTop; // relativo al borde superior del editorRoot (que inicia en top=0 de la hoja 1)
        const currentPageIndex = Math.max(0, Math.floor(yInEditor / pitchPx));
        const nextPageBodyStart = (currentPageIndex + 1) * pitchPx + topInset;
        const requiredHeight = Math.max(28, nextPageBodyStart - yInEditor);
        br.style.height = `${Math.round(requiredHeight)}px`;
      }
    }

    // 2. Evitar que bloques atómicos (párrafos cortos, filas o callouts) queden cortados sobre
    // la zona prohibida (pie de hoja k + brecha + cabecera de hoja k+1) en modo vista normal.
    if (!layout.collapseWhiteSpace) {
      const topLevelBlocks = Array.from(editorRoot.children) as HTMLElement[];
      for (const blk of topLevelBlocks) {
        if (
          blk.hasAttribute('data-page-break') ||
          blk.hasAttribute('data-section-break') ||
          blk.classList.contains('sdc-page-break') ||
          blk.classList.contains('sdc-page-break-gap')
        ) {
          continue;
        }
        // Limpiar empuje automático previo antes de medir
        if (blk.hasAttribute('data-sdc-auto-pushed')) {
          blk.style.marginTop = '';
          blk.removeAttribute('data-sdc-auto-pushed');
        }

        const blkTop = blk.offsetTop;
        const blkH = blk.offsetHeight;
        if (blkH <= 0 || blkH > sheetH * 0.65) continue; // Tablas grandes fluyen naturalmente

        const pageIdx = Math.max(0, Math.floor(blkTop / pitchPx));
        const pageSafeBottom = pageIdx * pitchPx + sheetH - bottomInset;

        if (blkTop < pageSafeBottom && blkTop + blkH > pageSafeBottom) {
          const nextPageBodyStart = (pageIdx + 1) * pitchPx + topInset;
          const pushPx = Math.round(nextPageBodyStart - blkTop);
          if (pushPx > 0 && pushPx < sheetH) {
            blk.style.marginTop = `${pushPx}px`;
            blk.setAttribute('data-sdc-auto-pushed', 'true');
          }
        }
      }
    }

    // 3. Medir altura total real resultante y construir arreglo de hojas físicas
    const contentScrollH = Math.max(1, editorRoot.scrollHeight - bottomInset);
    const computedPagesByHeight = Math.max(1, Math.ceil(contentScrollH / pitchPx));
    const totalPages = Math.max(computedPagesByHeight, breaks.length + 1);

    // Determinar orientación por sección si existen saltos de sección
    const sectionBreaks = Array.from(
      editorRoot.querySelectorAll('[data-section-break="true"]')
    ) as HTMLElement[];

    const sheets: RenderedSheet[] = [];
    let runningTop = 0;

    for (let p = 1; p <= totalPages; p++) {
      let pageOrient: DocOrientation = layout.orientation;
      let secIdx = 0;
      const approxPageStart = (p - 1) * pitchPx;

      for (let s = 0; s < sectionBreaks.length; s++) {
        const sb = sectionBreaks[s];
        if (sb.offsetTop <= approxPageStart + 10) {
          const o = sb.getAttribute('data-orientation') as DocOrientation | null;
          if (o === 'landscape' || o === 'portrait') pageOrient = o;
          secIdx = s + 1;
        }
      }

      const pDims = getSheetDimensionsPx(layout.pageSize, pageOrient);
      sheets.push({
        pageNumber: p,
        widthPx: pDims.width,
        heightPx: pDims.height,
        topOffsetPx: runningTop,
        orientation: pageOrient,
        isFirstPage: p === 1,
        sectionIndex: secIdx,
      });

      runningTop += pDims.height + (p < totalPages ? gapPx : 0);
    }

    const totalStackHeightPx =
      sheets.length > 0
        ? sheets[sheets.length - 1].topOffsetPx + sheets[sheets.length - 1].heightPx
        : sheetH;

    return {
      sheets,
      totalPages,
      totalStackHeightPx,
      sheetGapPx: gapPx,
      wordCount,
      charCount,
    };
  }

  getTopBodyOffsetPx(layout: DocLayoutMeta): number {
    if (layout.collapseWhiteSpace) return 18;
    let top = Math.max(20, layout.marginTopPx);
    if (layout.classification) top += this.CLASSIFICATION_BAND_PX;
    if (layout.headerEnabled) top += 18;
    return top;
  }

  getBottomBodyOffsetPx(layout: DocLayoutMeta): number {
    if (layout.collapseWhiteSpace) return 18;
    let bottom = Math.max(20, layout.marginBottomPx);
    if (layout.classification) bottom += this.CLASSIFICATION_BAND_PX;
    if (layout.footerEnabled) bottom += 18;
    return bottom;
  }

  detectCurrentPageAtCaret(
    editorRoot: HTMLElement | null,
    sheets: RenderedSheet[],
    gapPx: number
  ): number {
    if (!editorRoot || sheets.length <= 1) return 1;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return 1;
    const r = sel.getRangeAt(0);
    if (!editorRoot.contains(r.commonAncestorContainer)) return 1;

    const rootRect = editorRoot.getBoundingClientRect();
    const rects = r.getClientRects();
    let relY = 0;
    if (rects.length > 0) {
      relY = rects[0].top - rootRect.top;
    } else {
      const el = r.startContainer.nodeType === Node.TEXT_NODE
        ? r.startContainer.parentElement
        : (r.startContainer as HTMLElement);
      if (el) relY = el.getBoundingClientRect().top - rootRect.top;
    }

    for (let i = sheets.length - 1; i >= 0; i--) {
      if (relY >= sheets[i].topOffsetPx - gapPx / 2) {
        return sheets[i].pageNumber;
      }
    }
    return 1;
  }
}
