import { Injectable } from '@angular/core';

export type BodyFormat = 'html' | 'md' | 'json' | 'code' | 'mixed';
export interface MailBlock { type: BodyFormat; content: string; lang?: string; }

const ALLOWED_TAGS = new Set([
  'p', 'br', 'b', 'strong', 'i', 'em', 'u', 's', 'mark', 'sub', 'sup', 'small',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'colgroup', 'col',
  'a', 'img', 'figure', 'figcaption',
  'span', 'div', 'section', 'header', 'footer', 'aside',
  'details', 'summary'
]);

const ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'title', 'class']),
  img: new Set(['src', 'alt', 'title', 'class', 'width', 'height']),
  td: new Set(['colspan', 'rowspan', 'class']),
  th: new Set(['colspan', 'rowspan', 'class']),
  col: new Set(['span', 'width', 'class']),
  colgroup: new Set(['span', 'class']),
  code: new Set(['class']),
  pre: new Set(['class', 'data-lang']),
  span: new Set(['class']),
  div: new Set(['class']),
  p: new Set(['class']),
  figure: new Set(['class']),
  figcaption: new Set(['class']),
  section: new Set(['class']),
  header: new Set(['class']),
  footer: new Set(['class']),
  aside: new Set(['class']),
  table: new Set(['class']),
  ol: new Set(['class', 'start', 'type']),
  ul: new Set(['class']),
  details: new Set(['open', 'class']),
  summary: new Set(['class']),
};

/** Lista blanca de propiedades CSS seguras para documentos Word-grade (previene UI spoofing y exfiltración). */
const SAFE_CSS_PROPS = new Set([
  'width', 'max-width', 'min-width', 'height', 'max-height', 'min-height',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-width', 'border-style', 'border-color', 'border-radius',
  'border-collapse', 'border-spacing', 'table-layout',
  'background', 'background-color', 'color', 'opacity',
  'font', 'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant',
  'text-align', 'text-decoration', 'text-indent', 'text-transform',
  'letter-spacing', 'line-height', 'vertical-align', 'white-space', 'word-break', 'overflow-wrap',
  'float', 'clear', 'display', 'flex', 'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'gap',
  'column-count', 'column-gap', 'column-rule', 'column-span',
  'list-style', 'list-style-type',
  'object-fit', 'object-position', 'box-sizing', 'overflow',
  'page-break-after', 'page-break-before', 'page-break-inside',
  'break-after', 'break-before', 'break-inside',
  'position', 'top', 'left', 'right', 'bottom', 'z-index', 'box-shadow'
]);

/** Atributos data-* seguros del motor de documento Sandra. */
const SAFE_DATA_ATTR_RE = /^data-(sdc-[a-z0-9-]+|page-break|section-break|page-size|margin-px|margin-top-px|margin-bottom-px|first-indent-px|watermark|watermark-angle|watermark-opacity|classification|header-first-diff|header-first|orientation|cols|wrap|crop|orig-w|orig-h|img-id|callout|lang)$/i;

@Injectable({ providedIn: 'root' })
export class MailFormatService {

  escapeHtml(s: string): string {
    return (s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  sanitizeHtml(html: string): string {
    if (!html) return '';
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const root = doc.body.firstElementChild as HTMLElement | null;
    if (!root) return '';
    this.walk(root);
    return root.innerHTML;
  }

  /**
   * Sanitizador Word-grade Zero-Trust para documentos enriquecidos, plantillas e hilos.
   * Conserva estructura de páginas, secciones, tablas, callouts e imágenes recortadas/flotantes,
   * bloqueando scripts, position:fixed/sticky, z-index abusivos y URLs remotas no autorizadas.
   */
  sanitizeDocumentHtml(html: string): string {
    if (!html) return '';
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const root = doc.body.firstElementChild as HTMLElement | null;
    if (!root) return '';

    const dangerousTags = new Set([
      'script', 'style', 'iframe', 'object', 'embed', 'form', 'input',
      'textarea', 'select', 'button', 'link', 'meta', 'base', 'svg', 'math', 'applet'
    ]);

    const walkDoc = (node: Element) => {
      for (const el of Array.from(node.children)) {
        const tag = el.tagName.toLowerCase();
        if (dangerousTags.has(tag)) {
          el.remove();
          continue;
        }
        if (!ALLOWED_TAGS.has(tag) && tag !== 'font') {
          const parent = el.parentNode;
          if (parent) {
            while (el.firstChild) parent.insertBefore(el.firstChild, el);
            parent.removeChild(el);
          }
          continue;
        }

        // Eliminar artefactos temporales de edición si quedaran
        if (el.hasAttribute('data-sdc-ui-only')) {
          el.remove();
          continue;
        }

        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase();
          const val = (attr.value || '').trim();

          if (name.startsWith('on') || name === 'contenteditable' || name === 'spellcheck' || name === 'draggable') {
            el.removeAttribute(attr.name);
            continue;
          }

          if (name === 'href') {
            if (!/^(https?:|mailto:|cid:|#)/i.test(val)) {
              el.removeAttribute(attr.name);
            } else {
              el.setAttribute('rel', 'noopener noreferrer');
              if (!val.startsWith('#')) el.setAttribute('target', '_blank');
            }
            continue;
          }

          if (name === 'src') {
            const safeSrc = /^(data:image\/(png|jpeg|jpg|gif|webp);base64,|cid:|assets\/[a-z0-9_./-]+\.(png|jpg|jpeg|webp|gif|svg)$)/i.test(val);
            if (!safeSrc) {
              el.removeAttribute(attr.name);
            }
            continue;
          }

          if (name === 'style') {
            const cleanedStyle = this.filterSafeCss(val);
            if (cleanedStyle) {
              el.setAttribute('style', cleanedStyle);
            } else {
              el.removeAttribute('style');
            }
            continue;
          }

          if (name === 'class') {
            const safeClasses = val
              .split(/\s+/)
              .filter(c => /^[a-z0-9_-]{1,64}$/i.test(c) && c !== 'sdc-img-selected')
              .join(' ');
            if (safeClasses) el.setAttribute('class', safeClasses);
            else el.removeAttribute('class');
            continue;
          }

          if (name.startsWith('data-')) {
            if (!SAFE_DATA_ATTR_RE.test(name)) {
              el.removeAttribute(attr.name);
            }
            continue;
          }

          const tagAllowed = ALLOWED_ATTRS[tag];
          const fontAllowed = tag === 'font' && (name === 'size' || name === 'face' || name === 'color');
          if (!fontAllowed && (!tagAllowed || !tagAllowed.has(name))) {
            el.removeAttribute(attr.name);
          }
        }

        walkDoc(el);
      }
    };

    walkDoc(root);
    return root.innerHTML;
  }

  /** Saneado para cuerpos legacy que usan estilos inline (plantillas propias). Delega en sanitizeDocumentHtml. */
  sanitizeLegacyHtml(html: string): string {
    return this.sanitizeDocumentHtml(html);
  }

  private filterSafeCss(rawStyle: string): string {
    if (!rawStyle) return '';
    const declarations = rawStyle.split(';');
    const safeDecls: string[] = [];

    for (const decl of declarations) {
      const colonIdx = decl.indexOf(':');
      if (colonIdx <= 0) continue;
      const prop = decl.slice(0, colonIdx).trim().toLowerCase();
      let value = decl.slice(colonIdx + 1).trim();
      if (!prop || !value) continue;

      // Permitir custom property controlada de paginación o propiedades en whitelist
      if (!SAFE_CSS_PROPS.has(prop)) continue;

      // Bloquear vectores de ataque en valores CSS
      if (/expression\s*\(|javascript:|vbscript:|data:text\/html|@import|url\s*\(/i.test(value)) {
        continue;
      }

      if (prop === 'position') {
        const vLower = value.toLowerCase();
        if (vLower !== 'relative' && vLower !== 'absolute' && vLower !== 'static') {
          continue;
        }
      }

      if (prop === 'display') {
        const vLower = value.toLowerCase();
        const allowedDisplay = new Set([
          'block', 'inline', 'inline-block', 'flex', 'inline-flex',
          'table', 'table-row', 'table-cell', 'list-item', 'none'
        ]);
        if (!allowedDisplay.has(vLower)) continue;
      }

      if (prop === 'z-index') {
        const z = parseInt(value, 10);
        if (!Number.isFinite(z)) continue;
        value = String(Math.max(-1, Math.min(20, z)));
      }

      safeDecls.push(`${prop}: ${value}`);
    }

    return safeDecls.join('; ');
  }

  private walk(node: Element): void {
    const children = Array.from(node.children);
    for (const el of children) {
      const tag = el.tagName.toLowerCase();
      if (!ALLOWED_TAGS.has(tag)) {
        const parent = el.parentNode;
        if (!parent) continue;
        const dangerous = ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'select', 'button', 'link', 'meta', 'base'];
        if (dangerous.includes(tag)) { parent.removeChild(el); continue; }
        while (el.firstChild) parent.insertBefore(el.firstChild, el);
        parent.removeChild(el);
        continue;
      }
      const allowed = ALLOWED_ATTRS[tag] || new Set();
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value;
        if (name.startsWith('on') || name === 'style') { el.removeAttribute(attr.name); continue; }
        if (!allowed.has(name)) { el.removeAttribute(attr.name); continue; }
        if (name === 'href') {
          const ok = /^(https?:|mailto:|cid:)/i.test(val.trim());
          if (!ok) el.removeAttribute(attr.name);
          else { el.setAttribute('rel', 'noopener noreferrer'); el.setAttribute('target', '_blank'); }
        }
        if (name === 'src') {
          const ok = /^(data:image\/(png|jpeg|jpg|gif|webp);base64,|cid:)/i.test(val.trim());
          if (!ok) el.removeAttribute(attr.name);
        }
        if (name === 'class') {
          const safe = val.split(/\s+/).filter(c => /^mail-[a-z0-9_-]+$/i.test(c)).join(' ');
          if (safe) el.setAttribute('class', safe); else el.removeAttribute('class');
        }
      }
      this.walk(el);
    }
  }

  renderMarkdown(md: string): string {
    const src = (md || '').replace(/\r\n/g, '\n');
    const lines = src.split('\n');
    let out = '';
    let i = 0;
    let inCode = false; let codeLang = ''; let codeBuf: string[] = [];
    let listMode: '' | 'ul' | 'ol' = '';

    const flushList = () => { if (listMode) { out += `</${listMode}>`; listMode = ''; } };
    const inline = (t: string): string => {
      let s = this.escapeHtml(t);
      s = s.replace(/`([^`]+)`/g, (_m, g1) => `<code>${g1}</code>`);
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      s = s.replace(/~~([^~]+)~~/g, '<s>$1</s>');
      s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, txt, url) => {
        const safe = /^(https?:|mailto:)/i.test(url.trim()) ? this.escapeHtml(url.trim()) : '#';
        return `<a href="${safe}" rel="noopener noreferrer" target="_blank">${txt}</a>`;
      });
      return s;
    };

    while (i < lines.length) {
      const line = lines[i];
      if (line.trim().startsWith('```')) {
        if (!inCode) { flushList(); inCode = true; codeLang = line.trim().slice(3).trim().toLowerCase(); codeBuf = []; }
        else {
          out += this.renderCodeBlock(codeBuf.join('\n'), codeLang);
          inCode = false; codeLang = ''; codeBuf = [];
        }
        i++; continue;
      }
      if (inCode) { codeBuf.push(line); i++; continue; }

      const hm = line.match(/^(#{1,6})\s+(.*)$/);
      if (hm) { flushList(); const lvl = hm[1].length; out += `<h${lvl}>${inline(hm[2])}</h${lvl}>`; i++; continue; }
      if (/^\s*([-*_]){3,}\s*$/.test(line)) { flushList(); out += '<hr/>'; i++; continue; }
      const bq = line.match(/^>\s?(.*)$/);
      if (bq) { flushList(); out += `<blockquote>${inline(bq[1])}</blockquote>`; i++; continue; }
      const ul = line.match(/^\s*[-*+]\s+(.*)$/);
      if (ul) { if (listMode !== 'ul') { flushList(); out += '<ul>'; listMode = 'ul'; } out += `<li>${inline(ul[1])}</li>`; i++; continue; }
      const ol = line.match(/^\s*\d+\.\s+(.*)$/);
      if (ol) { if (listMode !== 'ol') { flushList(); out += '<ol>'; listMode = 'ol'; } out += `<li>${inline(ol[1])}</li>`; i++; continue; }
      if (line.trim() === '') { flushList(); i++; continue; }
      flushList();
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1])) {
        const parseRow = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
        const headers = parseRow(line); i += 2;
        out += '<table><thead><tr>' + headers.map(h => `<th>${inline(h)}</th>`).join('') + '</tr></thead><tbody>';
        while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
          const cells = parseRow(lines[i]);
          out += '<tr>' + cells.map(c => `<td>${inline(c)}</td>`).join('') + '</tr>'; i++;
        }
        out += '</tbody></table>'; continue;
      }
      out += `<p>${inline(line)}</p>`; i++;
    }
    if (inCode) out += this.renderCodeBlock(codeBuf.join('\n'), codeLang);
    flushList();
    return this.sanitizeHtml(out);
  }

  renderCodeBlock(code: string, lang: string): string {
    const esc = this.escapeHtml(code);
    const highlighted = this.highlight(esc, (lang || '').toLowerCase());
    const l = this.escapeHtml(lang || 'texto');
    return `<pre class="mail-code" data-lang="${l}"><code class="mail-code-lang-${l}">${highlighted}</code></pre>`;
  }

  private highlight(esc: string, lang: string): string {
    const keywords: Record<string, string[]> = {
      javascript: ['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'class', 'import', 'from', 'export', 'async', 'await', 'try', 'catch', 'new', 'throw', 'switch', 'case', 'break', 'default', 'true', 'false', 'null', 'undefined'],
      typescript: ['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'class', 'import', 'from', 'export', 'async', 'await', 'try', 'catch', 'new', 'throw', 'switch', 'case', 'break', 'default', 'true', 'false', 'null', 'undefined', 'type', 'interface', 'implements', 'extends', 'public', 'private', 'readonly'],
      go: ['package', 'import', 'func', 'return', 'if', 'else', 'for', 'range', 'type', 'struct', 'interface', 'go', 'defer', 'select', 'case', 'switch', 'default', 'var', 'const', 'map', 'chan', 'nil', 'true', 'false', 'err'],
      rust: ['fn', 'let', 'mut', 'pub', 'use', 'mod', 'struct', 'enum', 'impl', 'trait', 'return', 'if', 'else', 'for', 'while', 'match', 'loop', 'async', 'await', 'move', 'self', 'Self', 'true', 'false', 'Some', 'None', 'Ok', 'Err'],
      python: ['def', 'return', 'if', 'elif', 'else', 'for', 'while', 'class', 'import', 'from', 'as', 'try', 'except', 'finally', 'with', 'lambda', 'True', 'False', 'None', 'and', 'or', 'not', 'in', 'is', 'async', 'await'],
      sql: ['SELECT', 'FROM', 'WHERE', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'TABLE', 'ALTER', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'AND', 'OR', 'NOT', 'NULL', 'VALUES', 'SET', 'ORDER', 'BY', 'GROUP', 'LIMIT', 'INDEX', 'INTO'],
      bash: ['if', 'then', 'else', 'fi', 'for', 'do', 'done', 'echo', 'export', 'return', 'exit', 'case', 'esac', 'in', 'local'],
      json: [],
      yaml: ['true', 'false', 'null'],
      html: [],
      xml: [],
    };
    const kw = keywords[lang] || keywords['javascript'] || [];
    let s = esc;
    s = s.replace(/(&quot;(?:(?!&quot;).)*&quot;|&#39;(?:(?!&#39;).)*&#39;|`[^`]*`)/g, '<span class="mail-tok-str">$1</span>');
    if (lang === 'python' || lang === 'bash' || lang === 'yaml') {
      s = s.replace(/(^|[^:])(#.*)$/gm, '$1<span class="mail-tok-com">$2</span>');
    } else if (lang === 'sql') {
      s = s.replace(/(--.*)$/gm, '<span class="mail-tok-com">$1</span>');
    } else if (lang !== 'json') {
      s = s.replace(/(\/\/.*)$/gm, '<span class="mail-tok-com">$1</span>');
    }
    s = s.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="mail-tok-num">$1</span>');
    for (const k of kw) {
      const re = new RegExp(`\\b(${k})\\b`, 'g');
      s = s.replace(re, '<span class="mail-tok-kw">$1</span>');
    }
    return s;
  }

  renderJson(value: any): string {
    const pretty = typeof value === 'string' ? this.prettyJsonString(value) : JSON.stringify(value, null, 2);
    const escaped = this.escapeHtml(pretty || '');
    return `<details class="mail-json" open><summary class="mail-json-summary">JSON</summary><pre class="mail-code" data-lang="json"><code>${this.highlight(escaped, 'json')}</code></pre></details>`;
  }

  prettyJsonString(s: string): string {
    try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; }
  }

  validateJson(s: string): { ok: boolean; error?: string; value?: any } {
    try { return { ok: true, value: JSON.parse(s) }; } catch (e: any) { return { ok: false, error: e?.message || 'JSON inválido' }; }
  }

  detectClipboardFormat(text: string): 'json' | 'md' | 'code' | 'html' | 'plain' {
    const t = (text || '').trim();
    if (!t) return 'plain';
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      try { JSON.parse(t); return 'json'; } catch { /* fallthrough */ }
    }
    if (/<[a-z][\s\S]*>/i.test(t) && /<\/[a-z]+>/i.test(t)) return 'html';
    if (/^#{1,6}\s/m.test(t) || /```/.test(t) || /^\s*[-*+]\s+/m.test(t) || /\[[^\]]+\]\([^)]+\)/.test(t)) return 'md';
    if (/[;{}()=>]/.test(t) && /\n/.test(t)) return 'code';
    return 'plain';
  }

  flattenToHtml(format: BodyFormat, source: string, blocks?: MailBlock[]): string {
    if (format === 'html') return this.sanitizeDocumentHtml(source);
    if (format === 'md') return this.renderMarkdown(source);
    if (format === 'json') {
      const v = this.validateJson(source);
      const pretty = v.ok ? JSON.stringify(v.value, null, 2) : source;
      return `<pre class="mail-code" data-lang="json"><code>${this.highlight(this.escapeHtml(pretty), 'json')}</code></pre>`;
    }
    if (format === 'code') return this.renderCodeBlock(source, 'text');
    if (format === 'mixed' && blocks?.length) {
      return blocks.map(b => this.flattenToHtml(b.type, b.content, undefined)).join('<hr class="mail-block-sep"/>');
    }
    return this.sanitizeHtml(this.escapeHtml(source).replace(/\n/g, '<br/>'));
  }
}
