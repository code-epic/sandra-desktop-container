import { Injectable } from '@angular/core';

export type BodyFormat = 'html' | 'md' | 'json' | 'code' | 'mixed';
export interface MailBlock { type: BodyFormat; content: string; lang?: string; }

const ALLOWED_TAGS = new Set(['p','br','b','strong','i','em','u','s','ul','ol','li','blockquote','pre','code','h1','h2','h3','h4','h5','h6','hr','table','thead','tbody','tr','td','th','a','img','span','div','details','summary']);
const ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href','title','class']),
  img: new Set(['src','alt','title','class']),
  td: new Set(['colspan','rowspan','class']),
  th: new Set(['colspan','rowspan','class']),
  code: new Set(['class']),
  pre: new Set(['class']),
  span: new Set(['class']),
  div: new Set(['class']),
  p: new Set(['class']),
  details: new Set(['open','class']),
  summary: new Set(['class']),
};

@Injectable({ providedIn: 'root' })
export class MailFormatService {

  escapeHtml(s: string): string {
    return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  sanitizeHtml(html: string): string {
    if (!html) return '';
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const root = doc.body.firstElementChild as HTMLElement | null;
    if (!root) return '';
    this.walk(root);
    return root.innerHTML;
  }

  /** Saneado para cuerpos legacy que usan estilos inline (plantillas propias). Conserva style filtrado. */
  sanitizeLegacyHtml(html: string): string {
    if (!html) return '';
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const root = doc.body.firstElementChild as HTMLElement | null;
    if (!root) return '';
    const dangerous = new Set(['script','style','iframe','object','embed','form','input','textarea','select','button','link','meta','base','svg','math']);
    const walkLegacy = (node: Element) => {
      for (const el of Array.from(node.children)) {
        const tag = el.tagName.toLowerCase();
        if (dangerous.has(tag)) { el.remove(); continue; }
        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase();
          const val = attr.value || '';
          if (name.startsWith('on')) { el.removeAttribute(attr.name); continue; }
          if ((name === 'href' || name === 'src' || name === 'action' || name === 'xlink:href') &&
              /^\s*(javascript:|data:text\/html|vbscript:)/i.test(val.trim())) {
            el.removeAttribute(attr.name); continue;
          }
          if (name === 'style') {
            const cleaned = val
              .replace(/expression\s*\([^)]*\)/gi, '')
              .replace(/url\s*\(\s*['"]?\s*(javascript|data:text\/html)[^)]*\)/gi, '')
              .replace(/@import[^;]*/gi, '');
            el.setAttribute('style', cleaned);
          }
        }
        walkLegacy(el);
      }
    };
    walkLegacy(root);
    return root.innerHTML;
  }

  private walk(node: Element): void {
    const children = Array.from(node.children);
    for (const el of children) {
      const tag = el.tagName.toLowerCase();
      if (!ALLOWED_TAGS.has(tag)) {
        const parent = el.parentNode;
        if (!parent) continue;
        // keep safe children for non-dangerous wrappers, drop dangerous entirely
        const dangerous = ['script','style','iframe','object','embed','form','input','textarea','select','button','link','meta','base'];
        if (dangerous.includes(tag)) { parent.removeChild(el); continue; }
        while (el.firstChild) parent.insertBefore(el.firstChild, el);
        parent.removeChild(el);
        continue;
      }
      // strip attrs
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
      // table
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i+1])) {
        const parseRow = (r: string) => r.trim().replace(/^\||\|$/g,'').split('|').map(c => c.trim());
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
    // esc already HTML-escaped; work with escaped tokens carefully
    const keywords: Record<string, string[]> = {
      javascript: ['const','let','var','function','return','if','else','for','while','class','import','from','export','async','await','try','catch','new','throw','switch','case','break','default','true','false','null','undefined'],
      typescript: ['const','let','var','function','return','if','else','for','while','class','import','from','export','async','await','try','catch','new','throw','switch','case','break','default','true','false','null','undefined','type','interface','implements','extends','public','private','readonly'],
      go: ['package','import','func','return','if','else','for','range','type','struct','interface','go','defer','select','case','switch','default','var','const','map','chan','nil','true','false','err'],
      rust: ['fn','let','mut','pub','use','mod','struct','enum','impl','trait','return','if','else','for','while','match','loop','async','await','move','self','Self','true','false','Some','None','Ok','Err'],
      python: ['def','return','if','elif','else','for','while','class','import','from','as','try','except','finally','with','lambda','True','False','None','and','or','not','in','is','async','await'],
      sql: ['SELECT','FROM','WHERE','INSERT','UPDATE','DELETE','CREATE','TABLE','ALTER','JOIN','LEFT','RIGHT','INNER','ON','AND','OR','NOT','NULL','VALUES','SET','ORDER','BY','GROUP','LIMIT','INDEX','INTO'],
      bash: ['if','then','else','fi','for','do','done','echo','export','return','exit','case','esac','in','local'],
      json: [],
      yaml: ['true','false','null'],
      html: [],
      xml: [],
    };
    const kw = keywords[lang] || keywords['javascript'] || [];
    let s = esc;
    // strings
    s = s.replace(/(&quot;(?:(?!&quot;).)*&quot;|&#39;(?:(?!&#39;).)*&#39;|`[^`]*`)/g, '<span class="mail-tok-str">$1</span>');
    // comments
    if (lang === 'python' || lang === 'bash' || lang === 'yaml') {
      s = s.replace(/(^|[^:])(#.*)$/gm, '$1<span class="mail-tok-com">$2</span>');
    } else if (lang === 'sql') {
      s = s.replace(/(--.*)$/gm, '<span class="mail-tok-com">$1</span>');
    } else if (lang !== 'json') {
      s = s.replace(/(\/\/.*)$/gm, '<span class="mail-tok-com">$1</span>');
    }
    // numbers
    s = s.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="mail-tok-num">$1</span>');
    // keywords
    for (const k of kw) {
      const re = new RegExp(`\\b(${k})\\b`, lang === 'sql' ? 'g' : 'g');
      s = s.replace(re, '<span class="mail-tok-kw">$1</span>');
    }
    return s;
  }

  renderJson(value: any): string {
    const pretty = typeof value === 'string' ? this.prettyJsonString(value) : JSON.stringify(value, null, 2);
    const escaped = this.escapeHtml(pretty || '');
    return `<details class="mail-json" open><summary class="mail-json-summary">JSON</summary><pre class="mail-code" data-lang="json"><code>${this.highlight(escaped,'json')}</code></pre></details>`;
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
    if (format === 'html') return this.sanitizeLegacyHtml(source);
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
