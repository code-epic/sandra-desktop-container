import { Injectable } from '@angular/core';
import { ActiveFormatState } from '../models/document-model';

export interface RangeBookmark {
  startPath: number[];
  startOffset: number;
  endPath: number[];
  endOffset: number;
}

@Injectable({ providedIn: 'root' })
export class DocSelectionService {
  private savedRange: Range | null = null;
  private savedBookmark: RangeBookmark | null = null;

  saveSelection(editorRoot: HTMLElement | null): Range | null {
    if (!editorRoot) return null;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return this.savedRange;
    const range = sel.getRangeAt(0);
    if (!editorRoot.contains(range.commonAncestorContainer)) {
      return this.savedRange;
    }
    this.savedRange = range.cloneRange();
    this.savedBookmark = this.createBookmark(editorRoot, range);
    return this.savedRange;
  }

  getSavedRange(): Range | null {
    return this.savedRange;
  }

  getSavedBookmark(): RangeBookmark | null {
    return this.savedBookmark;
  }

  hasNonCollapsedSelection(editorRoot: HTMLElement | null): boolean {
    if (!editorRoot) return false;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const r = sel.getRangeAt(0);
      if (editorRoot.contains(r.commonAncestorContainer)) {
        return !r.collapsed && r.toString().trim().length > 0;
      }
    }
    return Boolean(this.savedRange && !this.savedRange.collapsed && this.savedRange.toString().trim().length > 0);
  }

  restoreSelection(editorRoot: HTMLElement | null, explicitBookmark?: RangeBookmark | null): Range | null {
    if (!editorRoot) return null;
    editorRoot.focus({ preventScroll: true });
    const sel = window.getSelection();
    if (!sel) return null;

    if (explicitBookmark) {
      const fromBm = this.resolveBookmark(editorRoot, explicitBookmark);
      if (fromBm) {
        sel.removeAllRanges();
        sel.addRange(fromBm);
        this.savedRange = fromBm.cloneRange();
        return fromBm;
      }
    }

    if (this.savedRange && editorRoot.contains(this.savedRange.commonAncestorContainer)) {
      try {
        sel.removeAllRanges();
        sel.addRange(this.savedRange);
        return this.savedRange;
      } catch {
        /* fallback a bookmark */
      }
    }

    if (this.savedBookmark) {
      const fromBm = this.resolveBookmark(editorRoot, this.savedBookmark);
      if (fromBm) {
        sel.removeAllRanges();
        sel.addRange(fromBm);
        this.savedRange = fromBm.cloneRange();
        return fromBm;
      }
    }

    // Fallback: colocar cursor al final del documento
    const fallback = document.createRange();
    fallback.selectNodeContents(editorRoot);
    fallback.collapse(false);
    sel.removeAllRanges();
    sel.addRange(fallback);
    this.savedRange = fallback.cloneRange();
    return fallback;
  }

  /**
   * Mueve o preserva la selección según las coordenadas de un clic derecho.
   * Si hay texto seleccionado y el clic cae dentro de la selección, la preserva intacta.
   * Si el clic cae fuera, posiciona el caret exactamente bajo (clientX, clientY).
   */
  captureSelectionAtPoint(editorRoot: HTMLElement, clientX: number, clientY: number): Range | null {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const current = sel.getRangeAt(0);
      if (!current.collapsed && editorRoot.contains(current.commonAncestorContainer)) {
        const rects = Array.from(current.getClientRects());
        const insideSelection = rects.some(
          r => clientX >= r.left - 6 && clientX <= r.right + 6 && clientY >= r.top - 6 && clientY <= r.bottom + 6
        );
        if (insideSelection) {
          this.savedRange = current.cloneRange();
          this.savedBookmark = this.createBookmark(editorRoot, current);
          return this.savedRange;
        }
      }
    }

    const pointRange = this.caretRangeFromPointCompat(clientX, clientY);
    if (pointRange && editorRoot.contains(pointRange.commonAncestorContainer)) {
      sel?.removeAllRanges();
      sel?.addRange(pointRange);
      this.savedRange = pointRange.cloneRange();
      this.savedBookmark = this.createBookmark(editorRoot, pointRange);
      return this.savedRange;
    }

    return this.saveSelection(editorRoot);
  }

  caretRangeFromPointCompat(clientX: number, clientY: number): Range | null {
    const docAny = document as any;
    if (typeof docAny.caretRangeFromPoint === 'function') {
      return docAny.caretRangeFromPoint(clientX, clientY);
    }
    if (typeof docAny.caretPositionFromPoint === 'function') {
      const pos = docAny.caretPositionFromPoint(clientX, clientY);
      if (pos && pos.offsetNode) {
        const r = document.createRange();
        r.setStart(pos.offsetNode, pos.offset);
        r.collapse(true);
        return r;
      }
    }
    return null;
  }

  createBookmark(root: Node, range: Range): RangeBookmark | null {
    const startPath = this.getNodePath(root, range.startContainer);
    const endPath = this.getNodePath(root, range.endContainer);
    if (!startPath || !endPath) return null;
    return {
      startPath,
      startOffset: range.startOffset,
      endPath,
      endOffset: range.endOffset,
    };
  }

  resolveBookmark(root: Node, bm: RangeBookmark): Range | null {
    try {
      const startNode = this.getNodeByPath(root, bm.startPath);
      const endNode = this.getNodeByPath(root, bm.endPath);
      if (!startNode || !endNode) return null;
      const r = document.createRange();
      const maxStart = startNode.nodeType === Node.TEXT_NODE
        ? (startNode.textContent?.length ?? 0)
        : startNode.childNodes.length;
      const maxEnd = endNode.nodeType === Node.TEXT_NODE
        ? (endNode.textContent?.length ?? 0)
        : endNode.childNodes.length;
      r.setStart(startNode, Math.min(Math.max(0, bm.startOffset), maxStart));
      r.setEnd(endNode, Math.min(Math.max(0, bm.endOffset), maxEnd));
      return r;
    } catch {
      return null;
    }
  }

  private getNodePath(root: Node, target: Node): number[] | null {
    const path: number[] = [];
    let curr: Node | null = target;
    while (curr && curr !== root) {
      const parent: Node | null = curr.parentNode;
      if (!parent) return null;
      const idx = Array.prototype.indexOf.call(parent.childNodes, curr);
      if (idx < 0) return null;
      path.unshift(idx);
      curr = parent;
    }
    return curr === root ? path : null;
  }

  private getNodeByPath(root: Node, path: number[]): Node | null {
    let curr: Node | null = root;
    for (const idx of path) {
      if (!curr || idx < 0 || idx >= curr.childNodes.length) return null;
      curr = curr.childNodes[idx];
    }
    return curr;
  }

  /**
   * Aplica un estilo CSS inline limpio (ej. fontSize: '14pt', backgroundColor: '#fef08a')
   * preservando exactamente la selección activa.
   */
  applyInlineStyle(editorRoot: HTMLElement, styles: Partial<CSSStyleDeclaration>): void {
    const range = this.restoreSelection(editorRoot);
    if (!range) return;

    if (range.collapsed) {
      const block = this.getClosestBlock(editorRoot, range.startContainer);
      if (block && block !== editorRoot) {
        Object.assign(block.style, styles);
      }
      return;
    }

    // Si toda la selección ya es un único span, actualizar su estilo directamente
    const singleEl = this.getSingleSelectedElement(range);
    if (singleEl && singleEl.tagName === 'SPAN') {
      Object.assign(singleEl.style, styles);
      this.selectElementContents(editorRoot, singleEl);
      return;
    }

    const span = document.createElement('span');
    Object.assign(span.style, styles);
    try {
      const contents = range.extractContents();
      // Limpiar propiedades idénticas en spans descendientes para evitar conflictos
      for (const key of Object.keys(styles)) {
        const cssProp = key.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`);
        contents.querySelectorAll?.('span').forEach(inner => {
          inner.style.removeProperty(cssProp);
        });
      }
      span.appendChild(contents);
      range.insertNode(span);
      this.selectElementContents(editorRoot, span);
    } catch {
      /* ignore cross-boundary extraction edge case */
    }
  }

  applyBlockStyle(editorRoot: HTMLElement, styles: Partial<CSSStyleDeclaration>): void {
    const range = this.restoreSelection(editorRoot);
    if (!range) return;
    const blocks = this.getSelectedBlocks(editorRoot, range);
    if (blocks.length === 0) {
      const p = document.createElement('p');
      Object.assign(p.style, styles);
      while (editorRoot.firstChild) p.appendChild(editorRoot.firstChild);
      if (!p.innerHTML.trim()) p.innerHTML = '<br>';
      editorRoot.appendChild(p);
      return;
    }
    for (const b of blocks) {
      Object.assign(b.style, styles);
    }
    this.saveSelection(editorRoot);
  }

  setBlockTag(editorRoot: HTMLElement, tagName: 'P' | 'H1' | 'H2' | 'H3' | 'H4' | 'BLOCKQUOTE'): void {
    const range = this.restoreSelection(editorRoot);
    if (!range) return;
    document.execCommand('formatBlock', false, `<${tagName.toLowerCase()}>`);
    this.saveSelection(editorRoot);
  }

  insertHtmlAtSelection(editorRoot: HTMLElement, html: string): HTMLElement | null {
    const range = this.restoreSelection(editorRoot);
    if (!range) return null;

    range.deleteContents();
    const temp = document.createElement('div');
    temp.innerHTML = html;
    const frag = document.createDocumentFragment();
    let lastInserted: Node | null = null;
    let firstElement: HTMLElement | null = null;

    while (temp.firstChild) {
      const node = temp.firstChild;
      if (!firstElement && node.nodeType === Node.ELEMENT_NODE) {
        firstElement = node as HTMLElement;
      }
      lastInserted = frag.appendChild(node);
    }

    range.insertNode(frag);

    if (lastInserted) {
      const afterRange = document.createRange();
      if (lastInserted.nodeName === 'P' && (lastInserted as HTMLElement).innerText.trim() === '') {
        afterRange.setStart(lastInserted, 0);
      } else {
        afterRange.setStartAfter(lastInserted);
      }
      afterRange.collapse(true);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(afterRange);
      this.savedRange = afterRange.cloneRange();
      this.savedBookmark = this.createBookmark(editorRoot, afterRange);
    }

    return firstElement;
  }

  selectElementContents(editorRoot: HTMLElement, el: HTMLElement): void {
    const r = document.createRange();
    r.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    this.savedRange = r.cloneRange();
    this.savedBookmark = this.createBookmark(editorRoot, r);
  }

  inspectActiveFormat(
    editorRoot: HTMLElement | null,
    selectedFigure: HTMLElement | null
  ): ActiveFormatState {
    const base: ActiveFormatState = {
      bold: false,
      italic: false,
      underline: false,
      strike: false,
      align: 'left',
      fontFamily: 'Segoe UI',
      fontSizePt: 11,
      blockTag: 'P',
      lineHeight: '1.5',
      inList: null,
      inTable: false,
      tableCell: null,
      selectedImage: selectedFigure?.querySelector('img') || null,
      selectedFigure,
    };

    if (!editorRoot) return base;

    try {
      base.bold = document.queryCommandState('bold');
      base.italic = document.queryCommandState('italic');
      base.underline = document.queryCommandState('underline');
      base.strike = document.queryCommandState('strikeThrough');
    } catch { /* ignore */ }

    const sel = window.getSelection();
    const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : this.savedRange;
    if (!range || !editorRoot.contains(range.commonAncestorContainer)) return base;

    const anchorEl = (
      range.startContainer.nodeType === Node.TEXT_NODE
        ? range.startContainer.parentElement
        : (range.startContainer as HTMLElement)
    ) || editorRoot;

    const computed = window.getComputedStyle(anchorEl);
    const pxSize = parseFloat(computed.fontSize || '14.67');
    if (Number.isFinite(pxSize) && pxSize > 0) {
      base.fontSizePt = Math.round((pxSize * 72) / 96);
    }
    const rawFamily = (computed.fontFamily || 'Segoe UI').split(',')[0].replace(/['"]/g, '').trim();
    base.fontFamily = rawFamily || 'Segoe UI';

    const align = computed.textAlign;
    if (align === 'center' || align === 'right' || align === 'justify') {
      base.align = align;
    } else {
      base.align = 'left';
    }

    const block = this.getClosestBlock(editorRoot, anchorEl);
    if (block && block !== editorRoot) {
      base.blockTag = block.tagName.toUpperCase();
      if (block.style.lineHeight) {
        base.lineHeight = block.style.lineHeight;
      }
    }

    const listEl = anchorEl.closest('ol,ul');
    if (listEl && editorRoot.contains(listEl)) {
      if (listEl.tagName === 'UL') base.inList = 'ul';
      else if (listEl.classList.contains('tree-list')) base.inList = 'tree';
      else base.inList = 'ol';
    }

    const cell = anchorEl.closest('td,th') as HTMLTableCellElement | null;
    if (cell && editorRoot.contains(cell)) {
      base.inTable = true;
      base.tableCell = cell;
    }

    return base;
  }

  getClosestBlock(editorRoot: HTMLElement, node: Node | null): HTMLElement | null {
    const blockTags = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'TD', 'TH', 'ASIDE']);
    let curr: HTMLElement | null =
      node?.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement | null);
    while (curr && curr !== editorRoot) {
      if (blockTags.has(curr.tagName)) return curr;
      curr = curr.parentElement;
    }
    return null;
  }

  private getSelectedBlocks(editorRoot: HTMLElement, range: Range): HTMLElement[] {
    const single = this.getClosestBlock(editorRoot, range.startContainer);
    if (range.collapsed) {
      return single ? [single] : [];
    }
    const candidates = Array.from(
      editorRoot.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, blockquote, td, th')
    ) as HTMLElement[];
    const matched = candidates.filter(el => {
      try {
        return range.intersectsNode(el);
      } catch {
        return false;
      }
    });
    if (matched.length > 0) return matched;
    return single ? [single] : [];
  }

  private getSingleSelectedElement(range: Range): HTMLElement | null {
    if (
      range.startContainer === range.endContainer &&
      range.startContainer.nodeType === Node.ELEMENT_NODE &&
      range.endOffset - range.startOffset === 1
    ) {
      return range.startContainer.childNodes[range.startOffset] as HTMLElement;
    }
    if (
      range.startContainer === range.endContainer &&
      range.startContainer.nodeType === Node.TEXT_NODE &&
      range.startOffset === 0 &&
      range.endOffset === (range.startContainer.textContent?.length ?? 0)
    ) {
      const parent = range.startContainer.parentElement;
      if (parent && parent.childNodes.length === 1) return parent;
    }
    return null;
  }
}
