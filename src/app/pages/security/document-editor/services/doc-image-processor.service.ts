import { Injectable } from '@angular/core';
import { CropPercentages, ImageWrapMode } from '../models/document-model';

export interface ProcessedImageResult {
  imgId: string;
  dataUrl: string;
  width: number;
  height: number;
}

@Injectable({ providedIn: 'root' })
export class DocImageProcessorService {
  private readonly MAX_DIMENSION_PX = 1600;
  private originalSourceCache = new Map<string, { dataUrl: string; width: number; height: number }>();
  private assetDataUrlCache = new Map<string, { dataUrl: string; width: number; height: number }>();

  async processUploadedFile(file: File): Promise<ProcessedImageResult> {
    const rawDataUrl = await this.readFileAsDataUrl(file);
    const img = await this.loadImage(rawDataUrl);

    const natW = Math.max(1, img.naturalWidth || img.width || 400);
    const natH = Math.max(1, img.naturalHeight || img.height || 300);

    let targetW = natW;
    let targetH = natH;
    if (natW > this.MAX_DIMENSION_PX || natH > this.MAX_DIMENSION_PX) {
      const ratio = Math.min(this.MAX_DIMENSION_PX / natW, this.MAX_DIMENSION_PX / natH);
      targetW = Math.max(1, Math.round(natW * ratio));
      targetH = Math.max(1, Math.round(natH * ratio));
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const keepPng = file.type === 'image/png' && this.canvasHasTransparency(ctx, targetW, targetH);
    const mime = keepPng ? 'image/png' : 'image/webp';
    let finalDataUrl = canvas.toDataURL(mime, keepPng ? undefined : 0.87);
    if (!finalDataUrl.startsWith('data:image/')) {
      finalDataUrl = canvas.toDataURL('image/jpeg', 0.88);
    }

    const imgId = 'img-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
    this.originalSourceCache.set(imgId, {
      dataUrl: finalDataUrl,
      width: targetW,
      height: targetH,
    });

    return {
      imgId,
      dataUrl: finalDataUrl,
      width: targetW,
      height: targetH,
    };
  }

  /**
   * Construye el HTML limpio de una figura editable con metadatos de ajuste de texto y dimensiones.
   */
  buildFigureHtml(
    processed: ProcessedImageResult,
    altText: string,
    maxInitialWidthPx = 380,
    wrap: ImageWrapMode = 'top-bottom'
  ): string {
    const scale = processed.width > maxInitialWidthPx ? maxInitialWidthPx / processed.width : 1;
    const dispW = Math.max(48, Math.round(processed.width * scale));
    const dispH = Math.max(36, Math.round(processed.height * scale));
    const safeAlt = (altText || 'Imagen').replace(/"/g, '&quot;').replace(/[<>]/g, '');

    return (
      `<figure class="sdc-figure sdc-wrap-${wrap}" contenteditable="false" ` +
      `data-wrap="${wrap}" data-crop="0,0,0,0" ` +
      `style="${this.computeFigureInlineStyle(wrap, dispW, dispH)}">` +
      `<img src="${processed.dataUrl}" alt="${safeAlt}" ` +
      `data-img-id="${processed.imgId}" data-orig-w="${processed.width}" data-orig-h="${processed.height}" ` +
      `style="width: 100%; height: 100%; object-fit: fill; display: block; border-radius: 3px;" />` +
      `</figure>`
    );
  }

  /**
   * Asegura que un <img> suelto (ej. de plantillas o borradores legacy) esté envuelto en <figure class="sdc-figure">
   * cuando el usuario decide redimensionarlo, recortarlo o moverlo con los 8 handles.
   */
  ensureFigureWrapper(img: HTMLImageElement): HTMLElement {
    const existing = img.closest('figure.sdc-figure') as HTMLElement | null;
    if (existing) {
      this.cacheOriginalIfMissing(img);
      return existing;
    }

    const rect = img.getBoundingClientRect();
    const dispW = Math.max(36, Math.round(rect.width || img.naturalWidth || 200));
    const dispH = Math.max(36, Math.round(rect.height || img.naturalHeight || 150));

    let wrap: ImageWrapMode = 'inline';
    if (img.style.float === 'left') wrap = 'square-left';
    else if (img.style.float === 'right') wrap = 'square-right';
    else if (img.style.display === 'block') wrap = 'top-bottom';

    const fig = document.createElement('figure');
    fig.className = `sdc-figure sdc-wrap-${wrap}`;
    fig.contentEditable = 'false';
    fig.setAttribute('data-wrap', wrap);
    fig.setAttribute('data-crop', '0,0,0,0');
    fig.setAttribute('style', this.computeFigureInlineStyle(wrap, dispW, dispH));

    if (!img.getAttribute('data-img-id')) {
      img.setAttribute('data-img-id', 'img-' + Math.random().toString(36).slice(2, 9));
    }
    if (!img.getAttribute('data-orig-w') && img.naturalWidth) {
      img.setAttribute('data-orig-w', String(img.naturalWidth));
      img.setAttribute('data-orig-h', String(img.naturalHeight));
    }

    img.classList.remove('sdc-img-selected');
    img.setAttribute('style', 'width: 100%; height: 100%; object-fit: fill; display: block;');

    img.parentNode?.insertBefore(fig, img);
    fig.appendChild(img);
    this.cacheOriginalIfMissing(img);
    return fig;
  }

  cacheOriginalIfMissing(img: HTMLImageElement): void {
    const id = img.getAttribute('data-img-id');
    const crop = img.closest('figure.sdc-figure')?.getAttribute('data-crop') || '0,0,0,0';
    if (id && !this.originalSourceCache.has(id) && crop === '0,0,0,0' && img.src) {
      this.originalSourceCache.set(id, {
        dataUrl: img.src,
        width: img.naturalWidth || Number(img.getAttribute('data-orig-w')) || 400,
        height: img.naturalHeight || Number(img.getAttribute('data-orig-h')) || 300,
      });
    }
  }

  getOriginalSource(img: HTMLImageElement): { dataUrl: string; width: number; height: number } {
    const id = img.getAttribute('data-img-id') || '';
    const cached = id ? this.originalSourceCache.get(id) : undefined;
    if (cached) return cached;
    return {
      dataUrl: img.src,
      width: img.naturalWidth || Number(img.getAttribute('data-orig-w')) || 400,
      height: img.naturalHeight || Number(img.getAttribute('data-orig-h')) || 300,
    };
  }

  parseCropAttr(raw: string | null): CropPercentages {
    if (!raw) return { top: 0, right: 0, bottom: 0, left: 0 };
    const parts = raw.split(',').map(n => Number(n));
    if (parts.length !== 4 || parts.some(n => !Number.isFinite(n))) {
      return { top: 0, right: 0, bottom: 0, left: 0 };
    }
    return {
      top: Math.max(0, Math.min(85, parts[0])),
      right: Math.max(0, Math.min(85, parts[1])),
      bottom: Math.max(0, Math.min(85, parts[2])),
      left: Math.max(0, Math.min(85, parts[3])),
    };
  }

  /**
   * Hornea (bakes) el recorte en un canvas de alta nitidez a partir del original en caché,
   * garantizando compatibilidad 100% con correo HTML, sanitizador CSP y exportación PDF.
   */
  async bakeCrop(
    img: HTMLImageElement,
    crop: CropPercentages
  ): Promise<{ dataUrl: string; pixelWidth: number; pixelHeight: number }> {
    const orig = this.getOriginalSource(img);
    const loaded = await this.loadImage(orig.dataUrl);
    const srcW = loaded.naturalWidth || orig.width;
    const srcH = loaded.naturalHeight || orig.height;

    const sx = Math.round((crop.left / 100) * srcW);
    const sy = Math.round((crop.top / 100) * srcH);
    const sw = Math.max(16, Math.round(((100 - crop.left - crop.right) / 100) * srcW));
    const sh = Math.max(16, Math.round(((100 - crop.top - crop.bottom) / 100) * srcH));

    const canvas = document.createElement('canvas');
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(loaded, sx, sy, sw, sh, 0, 0, sw, sh);

    const isPng = orig.dataUrl.startsWith('data:image/png');
    let outUrl = canvas.toDataURL(isPng ? 'image/png' : 'image/webp', isPng ? undefined : 0.89);
    if (!outUrl.startsWith('data:image/')) {
      outUrl = canvas.toDataURL('image/png');
    }

    return {
      dataUrl: outUrl,
      pixelWidth: sw,
      pixelHeight: sh,
    };
  }

  computeFigureInlineStyle(
    wrap: ImageWrapMode,
    widthPx: number,
    heightPx: number,
    leftPx?: number,
    topPx?: number
  ): string {
    const w = Math.max(32, Math.round(widthPx));
    const h = Math.max(24, Math.round(heightPx));

    switch (wrap) {
      case 'inline':
        return `width: ${w}px; height: ${h}px; display: inline-block; vertical-align: bottom; margin: 2px 4px; position: relative; z-index: 2;`;
      case 'square-left':
        return `width: ${w}px; height: ${h}px; float: left; display: block; margin: 4px 16px 10px 0; position: relative; z-index: 3;`;
      case 'square-right':
        return `width: ${w}px; height: ${h}px; float: right; display: block; margin: 4px 0 10px 16px; position: relative; z-index: 3;`;
      case 'top-bottom':
        return `width: ${w}px; height: ${h}px; display: block; clear: both; margin: 12px auto; position: relative; z-index: 2;`;
      case 'behind-text': {
        const lx = Math.round(leftPx ?? 120);
        const ty = Math.round(topPx ?? 80);
        return `width: ${w}px; height: ${h}px; position: absolute; left: ${lx}px; top: ${ty}px; z-index: 1; opacity: 0.92; margin: 0;`;
      }
      case 'front-text': {
        const lx = Math.round(leftPx ?? 120);
        const ty = Math.round(topPx ?? 80);
        return `width: ${w}px; height: ${h}px; position: absolute; left: ${lx}px; top: ${ty}px; z-index: 12; margin: 0;`;
      }
    }
  }

  applyWrapMode(figure: HTMLElement, wrap: ImageWrapMode, editorRoot?: HTMLElement | null): void {
    const rect = figure.getBoundingClientRect();
    const w = parseInt(figure.style.width || '', 10) || Math.round(rect.width) || 240;
    const h = parseInt(figure.style.height || '', 10) || Math.round(rect.height) || 160;

    let leftPx = parseInt(figure.style.left || '', 10);
    let topPx = parseInt(figure.style.top || '', 10);

    if ((wrap === 'behind-text' || wrap === 'front-text') && (!Number.isFinite(leftPx) || !Number.isFinite(topPx))) {
      if (editorRoot) {
        const rootRect = editorRoot.getBoundingClientRect();
        leftPx = Math.max(16, Math.round(rect.left - rootRect.left));
        topPx = Math.max(16, Math.round(rect.top - rootRect.top));
      } else {
        leftPx = 120;
        topPx = 80;
      }
    }

    figure.className = `sdc-figure sdc-wrap-${wrap}`;
    figure.setAttribute('data-wrap', wrap);
    figure.setAttribute('style', this.computeFigureInlineStyle(wrap, w, h, leftPx, topPx));
  }

  /**
   * Genera un sello húmedo institucional en PNG transparente listo para posicionar
   * "Detrás del texto" o sobre bloques de firma.
   */
  generateOfficialStampPng(label: string, subLabel = 'SANDRA SECURE NODE'): ProcessedImageResult {
    const size = 240;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    const color =
      label.includes('APROBADO') || label.includes('VERIFICADO')
        ? '#15803d'
        : label.includes('CONFIDENCIAL') || label.includes('SECRETO') || label.includes('RESERVADO')
          ? '#b91c1c'
          : '#1e3a8a';

    ctx.save();
    ctx.translate(size / 2, size / 2);
    ctx.rotate(-0.18);

    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.82;

    // Doble anillo exterior
    ctx.lineWidth = 4.5;
    ctx.beginPath();
    ctx.arc(0, 0, 102, 0, Math.PI * 2);
    ctx.stroke();

    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(0, 0, 93, 0, Math.PI * 2);
    ctx.stroke();

    // Banda central
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    ctx.fillRect(-108, -24, 216, 48);
    ctx.lineWidth = 2.4;
    ctx.strokeRect(-106, -22, 212, 44);

    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 18px "Segoe UI", Arial, sans-serif';
    ctx.fillText(label.toUpperCase().slice(0, 18), 0, -2);

    ctx.font = '700 10px "Segoe UI", Arial, sans-serif';
    ctx.fillText(subLabel.toUpperCase().slice(0, 26), 0, -52);
    ctx.fillText(new Date().toLocaleDateString(), 0, 54);
    ctx.restore();

    const dataUrl = canvas.toDataURL('image/png');
    const imgId = 'stamp-' + Date.now().toString(36);
    this.originalSourceCache.set(imgId, { dataUrl, width: size, height: size });
    return { imgId, dataUrl, width: size, height: size };
  }

  /**
   * Resuelve cualquier src de imagen (data:image/... o assets/sandra.png) a DataURL + dimensiones reales
   * para el exportador PDF.
   */
  async resolveImageForPdf(src: string): Promise<{
    dataUrl: string;
    width: number;
    height: number;
    format: 'PNG' | 'JPEG';
  } | null> {
    if (!src) return null;

    if (this.assetDataUrlCache.has(src)) {
      const c = this.assetDataUrlCache.get(src)!;
      return {
        ...c,
        format: c.dataUrl.startsWith('data:image/jpeg') ? 'JPEG' : 'PNG',
      };
    }

    try {
      const img = await this.loadImage(src);
      const w = Math.max(1, img.naturalWidth || img.width || 120);
      const h = Math.max(1, img.naturalHeight || img.height || 120);

      // Si es WebP o ruta relativa assets/..., normalizar a PNG en canvas para compatibilidad universal con jsPDF
      if (!src.startsWith('data:image/png') && !src.startsWith('data:image/jpeg')) {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, 0, 0, w, h);
        const pngUrl = canvas.toDataURL('image/png');
        if (!src.startsWith('data:')) {
          this.assetDataUrlCache.set(src, { dataUrl: pngUrl, width: w, height: h });
        }
        return { dataUrl: pngUrl, width: w, height: h, format: 'PNG' };
      }

      return {
        dataUrl: src,
        width: w,
        height: h,
        format: src.startsWith('data:image/jpeg') ? 'JPEG' : 'PNG',
      };
    } catch {
      return null;
    }
  }

  private readFileAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('Error leyendo imagen'));
      reader.readAsDataURL(file);
    });
  }

  private loadImage(src: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`No se pudo cargar imagen: ${src.slice(0, 48)}`));
      img.src = src;
    });
  }

  private canvasHasTransparency(ctx: CanvasRenderingContext2D, w: number, h: number): boolean {
    try {
      const stepX = Math.max(1, Math.floor(w / 40));
      const stepY = Math.max(1, Math.floor(h / 40));
      const data = ctx.getImageData(0, 0, w, h).data;
      for (let y = 0; y < h; y += stepY) {
        for (let x = 0; x < w; x += stepX) {
          const alpha = data[(y * w + x) * 4 + 3];
          if (alpha < 250) return true;
        }
      }
      return false;
    } catch {
      return true;
    }
  }
}
