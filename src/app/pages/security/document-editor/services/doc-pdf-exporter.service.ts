import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import {
  DEFAULT_DOC_LAYOUT,
  DocLayoutMeta,
  DocOrientation,
  extractDocumentEnvelope,
  getSheetDimensionsPx,
} from '../models/document-model';
import { DocImageProcessorService } from './doc-image-processor.service';

export interface PdfExportResult {
  blob: Blob;
  base64: string;
  fileName: string;
  pageCount: number;
}

@Injectable({ providedIn: 'root' })
export class DocPdfExporterService {
  constructor(private imageProcessor: DocImageProcessorService) {}

  /**
   * Genera un PDF de alta fidelidad 1:1 desde el HTML del editor o desde un correo recibido.
   * Soporta secciones mixtas (Vertical/Horizontal), imágenes reales sin deformar (incluyendo assets/sandra.png),
   * recortes, text-wrapping lateral, sellos detrás/delante del texto, callouts, tablas con colspan,
   * cabeceras con primera página diferente, clasificación de seguridad y marcas de agua por página.
   */
  async generatePdf(
    rawHtml: string,
    explicitLayout?: Partial<DocLayoutMeta> | null,
    documentTitle = 'Documento_Sandra'
  ): Promise<PdfExportResult> {
    const { jsPDF } = await import('jspdf');
    const autoTableModule = await import('jspdf-autotable');
    const autoTable = autoTableModule.default;

    const extracted = extractDocumentEnvelope(rawHtml, explicitLayout);
    const layout: DocLayoutMeta = {
      ...DEFAULT_DOC_LAYOUT,
      ...extracted.layout,
      ...(explicitLayout || {}),
    };

    const formatMap: Record<string, 'letter' | 'a4' | 'legal'> = {
      letter: 'letter',
      a4: 'a4',
      legal: 'legal',
      fluid: 'letter',
    };
    const pdfFormat = formatMap[layout.pageSize] || 'letter';
    let currentOrientation: DocOrientation = layout.orientation || 'portrait';

    const doc = new jsPDF({
      orientation: currentOrientation,
      unit: 'mm',
      format: pdfFormat,
    });

    const pxToMm = (px: number) => Math.round(((px * 25.4) / 96) * 100) / 100;
    const marginLeftMm = Math.max(8, Math.min(40, pxToMm(layout.marginLeftPx)));
    const marginRightMm = Math.max(8, Math.min(40, pxToMm(layout.marginRightPx)));
    const marginTopBaseMm = Math.max(10, Math.min(40, pxToMm(layout.marginTopPx)));
    const marginBottomBaseMm = Math.max(10, Math.min(40, pxToMm(layout.marginBottomPx)));

    const getPageMetrics = () => {
      const pageW = doc.internal.pageSize.getWidth();
      const pageH = doc.internal.pageSize.getHeight();
      const topY =
        marginTopBaseMm +
        (layout.classification ? 5 : 0) +
        (layout.headerEnabled ? 6 : 0);
      const bottomLimitY =
        pageH -
        marginBottomBaseMm -
        (layout.classification ? 5 : 0) -
        (layout.footerEnabled || layout.footerShowPageNumbers ? 6 : 0);
      const contentW = Math.max(40, pageW - marginLeftMm - marginRightMm);
      return { pageW, pageH, topY, bottomLimitY, contentW };
    };

    const drawPageWatermark = () => {
      if (!layout.watermarkText?.trim()) return;
      const { pageW, pageH } = getPageMetrics();
      doc.saveGraphicsState();
      // Tono gris azulado proporcional a la opacidad configurada
      const shade = layout.watermarkOpacity > 0.14 ? 196 : 218;
      doc.setTextColor(shade, shade + 4, shade + 10);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(layout.watermarkText.length > 14 ? 36 : 46);
      doc.text(layout.watermarkText.trim().toUpperCase(), pageW / 2, pageH / 2, {
        align: 'center',
        angle: layout.watermarkAngle === 'horizontal' ? 0 : 35,
      });
      doc.restoreGraphicsState();
    };

    type ActiveFloatBox = { side: 'left' | 'right'; widthMm: number; untilY: number };
    let cursorY = getPageMetrics().topY;
    // Estado de imagen flotante activa (square-left / square-right) para reflujo real de texto alrededor
    let activeFloat: ActiveFloatBox | null = null as ActiveFloatBox | null;

    const addNewPdfPage = (orient: DocOrientation = currentOrientation) => {
      currentOrientation = orient;
      doc.addPage(pdfFormat, orient);
      drawPageWatermark();
      activeFloat = null;
      cursorY = getPageMetrics().topY;
    };

    const ensureSpace = (neededMm: number) => {
      const { bottomLimitY } = getPageMetrics();
      if (cursorY + neededMm > bottomLimitY) {
        addNewPdfPage(currentOrientation);
      }
    };

    drawPageWatermark();

    const container = document.createElement('div');
    container.innerHTML = extracted.bodyHtml || '';

    // Pre-dibujar imágenes "behind-text" en su hoja correspondiente antes del texto
    const floatingFrontFigures: HTMLElement[] = [];
    const sheetDimsPx = getSheetDimensionsPx(layout.pageSize, currentOrientation);
    const allFigures = Array.from(container.querySelectorAll('figure.sdc-figure')) as HTMLElement[];

    for (const fig of allFigures) {
      const wrap = fig.getAttribute('data-wrap') || '';
      if (wrap === 'behind-text') {
        await this.drawPositionedFigure(doc, fig, sheetDimsPx, pxToMm);
      } else if (wrap === 'front-text') {
        floatingFrontFigures.push(fig);
      }
    }

    const drawImageElement = async (
      imgEl: HTMLImageElement,
      figureEl?: HTMLElement | null
    ): Promise<void> => {
      const wrap = figureEl?.getAttribute('data-wrap') || '';
      if (wrap === 'behind-text' || wrap === 'front-text') {
        return; // Ya gestionadas en sus capas Z respectivas
      }

      const src = imgEl.getAttribute('src') || imgEl.src || '';
      const resolved = await this.imageProcessor.resolveImageForPdf(src);
      if (!resolved) return;

      const { pageW, contentW } = getPageMetrics();

      // Respetar dimensiones exactas de estiramiento manual (px) o porcentaje
      let targetWMm = 0;
      let targetHMm = 0;

      const explicitFigW = parseFloat(figureEl?.style.width || '');
      const explicitFigH = parseFloat(figureEl?.style.height || '');

      if (Number.isFinite(explicitFigW) && explicitFigW > 0) {
        targetWMm = Math.min(contentW, pxToMm(explicitFigW));
        if (Number.isFinite(explicitFigH) && explicitFigH > 0) {
          targetHMm = pxToMm(explicitFigH); // Preserva estiramiento libre 1:1
        } else {
          targetHMm = targetWMm * (resolved.height / resolved.width);
        }
      } else if (imgEl.style.width?.endsWith('%')) {
        const pct = Math.max(10, Math.min(100, parseFloat(imgEl.style.width) || 60));
        targetWMm = (contentW * pct) / 100;
        targetHMm = targetWMm * (resolved.height / resolved.width);
      } else {
        const rawW = parseFloat(imgEl.style.width || '') || Number(imgEl.getAttribute('width')) || resolved.width;
        const rawH = parseFloat(imgEl.style.height || '') || Number(imgEl.getAttribute('height')) || resolved.height;
        targetWMm = Math.min(contentW, pxToMm(rawW));
        const scale = targetWMm / Math.max(1, pxToMm(rawW));
        targetHMm = pxToMm(rawH) * scale;
      }

      ensureSpace(targetHMm + 3);

      const isLeft = wrap === 'square-left' || imgEl.style.float === 'left';
      const isRight = wrap === 'square-right' || imgEl.style.float === 'right';

      let xMm = (pageW - targetWMm) / 2;
      if (isLeft) xMm = marginLeftMm;
      else if (isRight) xMm = pageW - marginRightMm - targetWMm;

      doc.addImage(resolved.dataUrl, resolved.format, xMm, cursorY, targetWMm, targetHMm);

      if (isLeft || isRight) {
        activeFloat = {
          side: isLeft ? 'left' : 'right',
          widthMm: targetWMm + 4.5,
          untilY: cursorY + targetHMm + 2,
        };
      } else {
        cursorY += targetHMm + 4;
      }
    };

    const renderList = (listEl: HTMLElement, prefix: string, depth: number) => {
      const isOrdered = listEl.tagName === 'OL';
      const isTree = listEl.classList.contains('tree-list');
      let idx = 1;
      for (const child of Array.from(listEl.children)) {
        if (child.tagName !== 'LI') continue;
        const clone = child.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('ol,ul').forEach(n => n.remove());
        const text = (clone.innerText || clone.textContent || '').trim();
        const marker = isOrdered
          ? isTree && prefix
            ? `${prefix}.${idx}`
            : `${idx}`
          : '•';
        const label = isOrdered ? `${marker}. ${text}` : `${marker} ${text}`;

        const { contentW } = getPageMetrics();
        const indent = marginLeftMm + depth * 6;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(10.5);
        doc.setTextColor(15, 23, 42);
        const lines = doc.splitTextToSize(label, Math.max(25, contentW - depth * 6));
        ensureSpace(lines.length * 5.1 + 1.5);
        doc.text(lines, indent, cursorY);
        cursorY += lines.length * 5.1 + 1.4;

        for (const sub of Array.from(child.children)) {
          if (sub.tagName === 'OL' || sub.tagName === 'UL') {
            renderList(sub as HTMLElement, isOrdered ? marker : '', depth + 1);
          }
        }
        idx++;
      }
    };

    const processNode = async (el: Element): Promise<void> => {
      const htmlEl = el as HTMLElement;

      // Salto de sección (con cambio opcional de orientación Vertical / Horizontal)
      if (el.getAttribute('data-section-break') === 'true') {
        const nextOrient = (el.getAttribute('data-orientation') as DocOrientation) || currentOrientation;
        addNewPdfPage(nextOrient);
        return;
      }

      // Salto de página explícito
      if (
        el.getAttribute('data-page-break') === 'true' ||
        el.classList.contains('sdc-page-break') ||
        el.classList.contains('sdc-page-break-gap')
      ) {
        addNewPdfPage(currentOrientation);
        return;
      }

      // Línea divisoria
      if (el.tagName === 'HR') {
        if (activeFloat && cursorY < activeFloat.untilY) cursorY = activeFloat.untilY;
        const { pageW } = getPageMetrics();
        ensureSpace(5);
        doc.setDrawColor(203, 213, 225);
        doc.setLineWidth(0.35);
        doc.line(marginLeftMm, cursorY, pageW - marginRightMm, cursorY);
        cursorY += 4.5;
        return;
      }

      // Figura / Imagen
      if (el.tagName === 'FIGURE' && el.classList.contains('sdc-figure')) {
        const innerImg = el.querySelector('img');
        if (innerImg) await drawImageElement(innerImg, htmlEl);
        const cap = el.querySelector('figcaption');
        if (cap && cap.textContent?.trim()) {
          const { pageW } = getPageMetrics();
          doc.setFont('helvetica', 'italic');
          doc.setFontSize(8.5);
          doc.setTextColor(100, 116, 139);
          doc.text(cap.textContent.trim(), pageW / 2, cursorY, { align: 'center' });
          cursorY += 4.5;
        }
        return;
      }

      if (el.tagName === 'IMG') {
        await drawImageElement(el as HTMLImageElement, null);
        return;
      }

      // Callout moderno
      if (el.classList.contains('sdc-callout') || el.hasAttribute('data-callout')) {
        if (activeFloat && cursorY < activeFloat.untilY) cursorY = activeFloat.untilY;
        const tone = el.getAttribute('data-callout') || 'info';
        const palette: Record<string, { bg: [number, number, number]; bar: [number, number, number] }> = {
          info: { bg: [239, 246, 255], bar: [37, 99, 235] },
          warning: { bg: [255, 251, 235], bar: [217, 119, 6] },
          danger: { bg: [254, 242, 242], bar: [220, 38, 38] },
          success: { bg: [240, 253, 244], bar: [22, 163, 74] },
        };
        const colors = palette[tone] || palette['info'];
        const { contentW } = getPageMetrics();
        const text = (htmlEl.innerText || htmlEl.textContent || '').trim();
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(10);
        const lines = doc.splitTextToSize(text, contentW - 10);
        const boxH = Math.max(12, lines.length * 4.8 + 6);
        ensureSpace(boxH + 3);

        doc.setFillColor(...colors.bg);
        doc.roundedRect(marginLeftMm, cursorY - 3.5, contentW, boxH, 1.5, 1.5, 'F');
        doc.setFillColor(...colors.bar);
        doc.rect(marginLeftMm, cursorY - 3.5, 1.4, boxH, 'F');

        doc.setTextColor(15, 23, 42);
        doc.text(lines, marginLeftMm + 5, cursorY + 1);
        cursorY += boxH + 3.5;
        return;
      }

      // Tablas (incluyendo plantillas institucionales con imágenes de cabecera como assets/sandra.png)
      if (el.tagName === 'TABLE') {
        if (activeFloat && cursorY < activeFloat.untilY) {
          cursorY = activeFloat.untilY;
          activeFloat = null;
        }
        const tableEl = el as HTMLTableElement;
        // Si la primera celda de cabecera tiene un logo (ej. Punto de Cuenta con assets/sandra.png), dibujarlo centrado arriba
        const headerImg = tableEl.rows[0]?.querySelector('img') as HTMLImageElement | null;
        if (headerImg) {
          const resolvedLogo = await this.imageProcessor.resolveImageForPdf(
            headerImg.getAttribute('src') || headerImg.src
          );
          if (resolvedLogo) {
            const { pageW } = getPageMetrics();
            ensureSpace(16);
            doc.addImage(resolvedLogo.dataUrl, resolvedLogo.format, pageW / 2 - 6, cursorY - 1, 12, 12);
            cursorY += 13;
          }
        }

        const isColsTable =
          tableEl.classList.contains('sdc-columns-table') || tableEl.style.tableLayout === 'fixed';
        ensureSpace(16);
        autoTable(doc, {
          html: tableEl,
          startY: cursorY,
          margin: { left: marginLeftMm, right: marginRightMm },
          theme: isColsTable ? 'plain' : 'grid',
          styles: {
            fontSize: 9.5,
            cellPadding: 2.8,
            textColor: [15, 23, 42],
            lineColor: isColsTable ? [203, 213, 225] : [148, 163, 184],
            lineWidth: isColsTable ? 0.1 : 0.25,
            valign: 'middle',
          },
          didParseCell: data => {
            const rawEl = data.cell.raw as HTMLElement | undefined;
            if (!rawEl || !rawEl.style) return;
            const bg = this.parseCssRgb(rawEl.style.backgroundColor || rawEl.style.background);
            if (bg) data.cell.styles.fillColor = bg;
            const fg = this.parseCssRgb(rawEl.style.color);
            if (fg) data.cell.styles.textColor = fg;
            const align = rawEl.style.textAlign;
            if (align === 'center' || align === 'right' || align === 'justify' || align === 'left') {
              data.cell.styles.halign = align;
            }
            const fw = rawEl.style.fontWeight;
            if (
              fw === 'bold' ||
              Number(fw) >= 600 ||
              rawEl.tagName === 'TH' ||
              rawEl.querySelector('strong,b')
            ) {
              data.cell.styles.fontStyle = 'bold';
            }
            const bc = this.parseCssRgb(rawEl.style.borderColor);
            if (bc) data.cell.styles.lineColor = bc;
          },
        });
        cursorY = ((doc as any).lastAutoTable?.finalY || cursorY + 12) + 4.5;
        return;
      }

      // Listas
      if (el.tagName === 'OL' || el.tagName === 'UL') {
        if (activeFloat && cursorY < activeFloat.untilY) cursorY = activeFloat.untilY;
        renderList(htmlEl, '', 0);
        cursorY += 2;
        return;
      }

      // Si el bloque contiene sub-bloques estructurales o figuras/imágenes anidadas, recorrerlos recursivamente
      const hasNestedStructural = el.querySelector(
        'table, figure.sdc-figure, img, ol, ul, [data-page-break="true"], [data-section-break="true"], .sdc-callout'
      );
      if (
        el.classList.contains('sandra-template') ||
        el.classList.contains('sdc-doc-section') ||
        hasNestedStructural
      ) {
        for (const node of Array.from(el.childNodes)) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            await processNode(node as Element);
          } else if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
            this.drawRichParagraph(
              doc,
              node.textContent.trim(),
              htmlEl,
              layout,
              getPageMetrics(),
              marginLeftMm,
              marginRightMm,
              pxToMm,
              activeFloat,
              needed => ensureSpace(needed),
              newY => {
                cursorY = newY;
                if (activeFloat && cursorY >= activeFloat.untilY) activeFloat = null;
              },
              () => cursorY
            );
          }
        }
        return;
      }

      const text = (el.textContent || '').replace(/\u200B/g, '').trim();
      if (!text) {
        cursorY += 2.5;
        return;
      }

      this.drawRichParagraph(
        doc,
        text,
        htmlEl,
        layout,
        getPageMetrics(),
        marginLeftMm,
        marginRightMm,
        pxToMm,
        activeFloat,
        needed => ensureSpace(needed),
        newY => {
          cursorY = newY;
          if (activeFloat && cursorY >= activeFloat.untilY) activeFloat = null;
        },
        () => cursorY
      );
    };

    for (const child of Array.from(container.children)) {
      await processNode(child);
    }
    if (container.children.length === 0 && (container.textContent || '').trim()) {
      const { contentW } = getPageMetrics();
      const lines = doc.splitTextToSize(container.textContent!.trim(), contentW);
      doc.text(lines, marginLeftMm, cursorY);
    }

    // Dibujar figuras "front-text" encima del texto
    for (const fig of floatingFrontFigures) {
      await this.drawPositionedFigure(doc, fig, sheetDimsPx, pxToMm);
    }

    // Cerrar cualquier float pendiente
    if (activeFloat && cursorY < activeFloat.untilY) {
      cursorY = activeFloat.untilY;
    }

    // Pintar Banners de Clasificación, Cabeceras (con primera página diferente) y Pies en TODAS las páginas
    const totalPages = doc.getNumberOfPages();
    for (let p = 1; p <= totalPages; p++) {
      doc.setPage(p);
      const pW = doc.internal.pageSize.getWidth();
      const pH = doc.internal.pageSize.getHeight();

      if (layout.classification) {
        const bannerColor: [number, number, number] =
          layout.classification === 'ESTRICTO SECRETO' || layout.classification === 'RESERVADO'
            ? [185, 28, 28]
            : layout.classification === 'CONFIDENCIAL'
              ? [180, 83, 9]
              : [30, 58, 138];
        doc.setFillColor(...bannerColor);
        doc.rect(0, 0, pW, 5.5, 'F');
        doc.rect(0, pH - 5.5, pW, 5.5, 'F');
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7.5);
        doc.setTextColor(255, 255, 255);
        const bannerLabel = `CLASIFICACIÓN: ${layout.classification} · ECOSISTEMA SANDRA`;
        doc.text(bannerLabel, pW / 2, 3.8, { align: 'center' });
        doc.text(bannerLabel, pW / 2, pH - 1.9, { align: 'center' });
      }

      if (layout.headerEnabled) {
        const rawH =
          p === 1 && layout.headerFirstPageDifferent
            ? layout.headerFirstPageText.trim()
            : layout.headerText.trim();
        if (rawH) {
          const hDiv = document.createElement('div');
          hDiv.innerHTML = rawH;
          const hText = (hDiv.textContent || '').trim();
          const hImg = hDiv.querySelector('img') as HTMLImageElement | null;
          const hY = layout.classification ? 10.5 : 8.5;
          let textX = marginLeftMm;
          if (hImg?.src?.startsWith('data:image/')) {
            const imgType = hImg.src.includes('png') ? 'PNG' : 'JPEG';
            doc.addImage(hImg.src, imgType, marginLeftMm, Math.max(3, hY - 5), 11, 6.5);
            textX += 13;
          }
          if (hText) {
            doc.setFont('helvetica', 'bold');
            doc.setFontSize(8.5);
            doc.setTextColor(71, 85, 105);
            doc.text(hText, textX, hY);
          }
          doc.setDrawColor(203, 213, 225);
          doc.setLineWidth(0.25);
          doc.line(marginLeftMm, hY + 1.8, pW - marginRightMm, hY + 1.8);
        }
      }

      if (layout.footerEnabled || layout.footerShowPageNumbers) {
        const fY = layout.classification ? pH - 8.5 : pH - 7;
        doc.setDrawColor(226, 232, 240);
        doc.setLineWidth(0.2);
        doc.line(marginLeftMm, fY - 3.5, pW - marginRightMm, fY - 3.5);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8.5);
        doc.setTextColor(100, 116, 139);
        if (layout.footerEnabled && layout.footerText.trim()) {
          const fDiv = document.createElement('div');
          fDiv.innerHTML = layout.footerText.trim();
          const fText = (fDiv.textContent || '').trim();
          const fImg = fDiv.querySelector('img') as HTMLImageElement | null;
          let fX = marginLeftMm;
          if (fImg?.src?.startsWith('data:image/')) {
            const imgType = fImg.src.includes('png') ? 'PNG' : 'JPEG';
            doc.addImage(fImg.src, imgType, marginLeftMm, fY - 3, 9, 5);
            fX += 11;
          }
          if (fText) {
            doc.text(fText, fX, fY);
          }
        }
        if (layout.footerShowPageNumbers) {
          doc.text(`Página ${p} de ${totalPages}`, pW - marginRightMm, fY, { align: 'right' });
        }
      }
    }

    const pdfBlob = doc.output('blob');
    const dataUri = doc.output('datauristring');
    const base64 = dataUri.includes(',') ? dataUri.split(',')[1] : '';
    const cleanTitle =
      (documentTitle || 'Documento_Sandra').trim().replace(/[\\/:*?"<>|]+/g, '_').replace(/\.(pdf|sse)$/i, '') ||
      'Documento_Sandra';

    return {
      blob: pdfBlob,
      base64,
      fileName: `${cleanTitle}.pdf`,
      pageCount: totalPages,
    };
  }

  /**
   * Exporta el documento como PDF Blindado (.SSE) con capas OCG Censura/Contenido y sello SDC-Seal
   * invocando el comando Rust save_protected_pdf (src-tauri/src/commands/pdf.rs).
   */
  async saveAsProtectedSse(
    pdfResult: PdfExportResult,
    pin: string,
    authorName: string
  ): Promise<string | null> {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const defaultName = pdfResult.fileName.replace(/\.pdf$/i, '') + '.sse';
    const targetPath = await save({
      defaultPath: defaultName,
      filters: [{ name: 'Sandra Secure Document (.SSE)', extensions: ['sse'] }],
    });
    if (!targetPath) return null;

    await invoke('save_protected_pdf', {
      pdfBase64: pdfResult.base64,
      filePath: targetPath,
      pin: pin || '1234',
      metadata: { name: authorName || 'Sandra User' },
    });

    return targetPath;
  }

  private async drawPositionedFigure(
    doc: any,
    fig: HTMLElement,
    sheetDimsPx: { width: number; height: number },
    pxToMm: (px: number) => number
  ): Promise<void> {
    const img = fig.querySelector('img');
    if (!img) return;
    const resolved = await this.imageProcessor.resolveImageForPdf(img.getAttribute('src') || img.src);
    if (!resolved) return;

    const leftPx = parseFloat(fig.style.left || '80') || 80;
    const topPx = parseFloat(fig.style.top || '80') || 80;
    const widthPx = parseFloat(fig.style.width || '') || resolved.width;
    const heightPx = parseFloat(fig.style.height || '') || resolved.height;

    const pitchPx = sheetDimsPx.height + 26;
    const targetPage = Math.max(1, Math.floor(topPx / pitchPx) + 1);
    const localTopPx = topPx - (targetPage - 1) * pitchPx;

    while (doc.getNumberOfPages() < targetPage) {
      doc.addPage();
    }
    const prevPage = doc.internal.getCurrentPageInfo().pageNumber;
    doc.setPage(targetPage);
    doc.addImage(
      resolved.dataUrl,
      resolved.format,
      Math.max(2, pxToMm(leftPx)),
      Math.max(2, pxToMm(localTopPx)),
      pxToMm(widthPx),
      pxToMm(heightPx)
    );
    doc.setPage(prevPage);
  }

  private drawRichParagraph(
    doc: any,
    text: string,
    htmlEl: HTMLElement,
    layout: DocLayoutMeta,
    metrics: { pageW: number; contentW: number },
    marginLeftMm: number,
    marginRightMm: number,
    pxToMm: (px: number) => number,
    activeFloat: { side: 'left' | 'right'; widthMm: number; untilY: number } | null,
    ensureSpace: (mm: number) => void,
    setCursorY: (y: number) => void,
    getCursorY: () => number
  ): void {
    const headingMatch = htmlEl.tagName?.match(/^H([1-6])$/);
    const headingSizes: Record<string, number> = {
      '1': 17,
      '2': 14.5,
      '3': 12.5,
      '4': 11.5,
      '5': 10.5,
      '6': 10,
    };
    let fontSizePt = headingMatch ? headingSizes[headingMatch[1]] || 12 : 10.5;
    if (htmlEl.style?.fontSize) {
      const parsedFs = parseFloat(htmlEl.style.fontSize);
      if (Number.isFinite(parsedFs) && parsedFs > 0) {
        fontSizePt = htmlEl.style.fontSize.endsWith('px') ? (parsedFs * 72) / 96 : parsedFs;
      }
    }

    const hasBold =
      Boolean(headingMatch) ||
      htmlEl.style?.fontWeight === 'bold' ||
      Number(htmlEl.style?.fontWeight) >= 600 ||
      Boolean(htmlEl.querySelector?.('strong,b') && htmlEl.children.length === 1 && htmlEl.textContent === htmlEl.querySelector('strong,b')?.textContent);
    const hasItalic =
      htmlEl.style?.fontStyle === 'italic' ||
      Boolean(htmlEl.querySelector?.('em,i') && htmlEl.children.length === 1);

    const fontStyle = hasBold && hasItalic ? 'bolditalic' : hasBold ? 'bold' : hasItalic ? 'italic' : 'normal';
    const fg = this.parseCssRgb(htmlEl.style?.color) || [15, 23, 42];
    doc.setFont('helvetica', fontStyle);
    doc.setFontSize(fontSizePt);
    doc.setTextColor(...fg);

    const curY = getCursorY();
    const floatActive = activeFloat && curY < activeFloat.untilY ? activeFloat : null;
    const firstIndentMm = !headingMatch && layout.firstLineIndentPx > 0 ? pxToMm(layout.firstLineIndentPx) : 0;

    const availW = Math.max(
      30,
      metrics.contentW - (floatActive ? floatActive.widthMm : 0) - firstIndentMm
    );
    const leftX =
      marginLeftMm +
      (floatActive?.side === 'left' ? floatActive.widthMm : 0) +
      firstIndentMm;

    const align = htmlEl.style?.textAlign || 'left';
    const lineStepMm = Math.max(4.6, (fontSizePt * 0.3527) * 1.42);
    const lines = doc.splitTextToSize(text, availW);
    ensureSpace(lines.length * lineStepMm + 2);

    const drawY = getCursorY();
    if (align === 'center') {
      doc.text(lines, leftX + availW / 2, drawY, { align: 'center' });
    } else if (align === 'right') {
      doc.text(lines, metrics.pageW - marginRightMm - (floatActive?.side === 'right' ? floatActive.widthMm : 0), drawY, {
        align: 'right',
      });
    } else if (align === 'justify' && lines.length > 1) {
      doc.text(lines, leftX, drawY, { align: 'justify', maxWidth: availW });
    } else {
      doc.text(lines, leftX, drawY);
    }

    setCursorY(drawY + lines.length * lineStepMm + (headingMatch ? 3.2 : 2.1));
  }

  private parseCssRgb(raw?: string | null): [number, number, number] | null {
    if (!raw) return null;
    const s = raw.trim().toLowerCase();
    if (!s || s === 'transparent' || s === 'inherit' || s === 'initial' || s === 'none') return null;
    const rgbMatch = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (rgbMatch) {
      return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
    }
    const hexMatch = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hexMatch) {
      let h = hexMatch[1];
      if (h.length === 3) h = h.split('').map(c => c + c).join('');
      return [
        parseInt(h.slice(0, 2), 16),
        parseInt(h.slice(2, 4), 16),
        parseInt(h.slice(4, 6), 16),
      ];
    }
    return null;
  }
}
