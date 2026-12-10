// Port of DokuWiki's Doku_Renderer_xhtml: turns the instruction list from
// parseToCalls() into the same XHTML DokuWiki produces, so existing styles,
// anchors and links keep working.

import type { Call } from '../markup/handler.ts';
import { linkIsInterwiki, mediaIsExternal } from '../markup/handler.ts';
import { cleanID, getNS, noNS, sectionID, type IdConfig } from '../wiki/ids.ts';

export interface RenderEnv {
  conf: Record<string, any>;
  idConf: IdConfig;
  base: string; // DOKU_BASE, with trailing slash
  pageExists(id: string): boolean;
  mediaExists(id: string): boolean;
  mediaSize(id: string): number;
  firstHeading(id: string): string | null;
  mimetype(file: string): [string, string] | [false, false];
  interwiki: Map<string, string>;
  smileys: Map<string, string>;
  entities: Map<string, string>;
  acronyms: Map<string, string>;
  schemes: string[];
  plugins: Record<string, PluginRenderer>;
  /** media_get_token() for resized images */
  mediaToken(id: string, w: number, h: number): string;
}

export type PluginRenderer = (r: XhtmlRenderer, data: any, state: number, match: string) => void;

export interface TocItem {
  link: string;
  title: string;
  level: number;
}

export interface SectionEdit {
  secid: number;
  target: string;
  name: string;
  hid: string;
  codeblockOffset?: number;
  range: string;
}

export function hsc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

const LANG = {
  doublequoteopening: '“',
  doublequoteclosing: '”',
  singlequoteopening: '‘',
  singlequoteclosing: '’',
  apostrophe: '’',
  download: 'Download Snippet',
};

/** rawurlencode() */
export function rawurlencode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** Conversion::toHtml($s, true) for mailguard=hex */
function toHtmlAll(s: string): string {
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    out += cp < 0x100 ? `&#${cp};` : `&#x${cp.toString(16)};`;
  }
  return out;
}

export function filesizeH(size: number, dec = 1): string {
  const sizes = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (size >= 1024 && i < sizes.length - 1) {
    size /= 1024;
    i++;
  }
  const f = 10 ** dec;
  return Math.round(size * f) / f + ' ' + sizes[i];
}

interface Link {
  url: string;
  name: string;
  title: string;
  class?: string;
  target?: string;
  style?: string;
  rel?: string;
  more?: string;
  pre?: string;
  suf?: string;
}

export class XhtmlRenderer {
  env: RenderEnv;
  id: string;
  doc = '';
  toc: TocItem[] = [];
  headers: string[] = [];
  sectionEdits: SectionEdit[] = [];
  info = { toc: true, cache: true };
  meta: Record<string, any> = {};
  private openEdits: (Omit<SectionEdit, 'range'> & { start: number })[] = [];
  private lastsecid = 0;
  private footnotes: Map<number, string> = new Map();
  private fnid = 0;
  private store = '';
  private lastlevel = 0;
  private node = [0, 0, 0, 0, 0, 0];
  private rowCounter = 0;
  private cellCounter = 0;
  private codeblock = 0;

  constructor(env: RenderEnv, id: string) {
    this.env = env;
    this.id = id;
  }

  render(calls: Call[]): string {
    for (const [name, args] of calls) this.call(name, args);
    return this.doc;
  }

  call(name: string, args: any[]) {
    const fn = (this as any)[name];
    if (typeof fn === 'function' && !name.startsWith('_') && !PRIVATE.has(name)) fn.apply(this, args ?? []);
  }

  nest(instructions: Call[]) {
    for (const [name, args] of instructions) this.call(name, args);
  }

  nest_close() {}

  plugin(name: string, data: any, state = 0, match = '') {
    const p = this.env.plugins[name];
    if (p) p(this, data, state, match);
  }

  startSectionEdit(start: number, data: { target: string; name: string; hid: string; codeblockOffset?: number }): string {
    const secid = ++this.lastsecid;
    this.openEdits.push({ ...data, secid, start });
    return 'sectionedit' + secid;
  }

  finishSectionEdit(end: number | null = null, hid: string | null = null) {
    const data = this.openEdits.pop();
    if (!data) return;
    if (end !== null && end <= data.start) return;
    if (hid !== null) data.hid += hid;
    const { start, ...rest } = data;
    const edit: SectionEdit = { ...rest, range: `${start}-${end ?? ''}` };
    this.sectionEdits.push(edit);
    this.doc += `<!-- EDIT${edit.secid} -->`;
  }

  document_start() {
    this.toc = [];
  }

  document_end() {
    while (this.openEdits.length) {
      if (this.openEdits[this.openEdits.length - 1].start <= 1) this.openEdits.pop();
      else this.finishSectionEdit();
    }
    if (this.footnotes.size) {
      this.doc += '<div class="footnotes">\n';
      for (const [id, fn] of this.footnotes) {
        if (fn.startsWith('@@FNT')) continue;
        this.doc += `<div class="fn"><sup><a href="#fnt__${id}" id="fn__${id}" class="fn_bot">${id})</a></sup> \n`;
        for (const [ref, other] of this.footnotes) {
          if (other === `@@FNT${id}`) this.doc += `, <sup><a href="#fnt__${ref}" id="fn__${ref}" class="fn_bot">${ref})</a></sup> \n`;
        }
        this.doc += `<div class="content">${fn}</div></div>\n`;
      }
      this.doc += '</div>\n';
    }
    this.doc = this.doc.replace(/<p>\s*<\/p>/g, '');
  }

  get tocVisible(): boolean {
    const min = Number(this.env.conf.tocminheads ?? 3);
    return this.info.toc && min > 0 && this.toc.length >= min;
  }

  toc_additem(id: string, text: string, level: number) {
    const top = Number(this.env.conf.toptoclevel ?? 1);
    const max = Number(this.env.conf.maxtoclevel ?? 3);
    if (level >= top && level <= max) this.toc.push({ link: '#' + id, title: text, level: level - top + 1 });
  }

  headerToLink(title: string, create = false): string {
    return sectionID(title, this.env.idConf, create ? this.headers : undefined);
  }

  header(text: string, level: number, pos: number) {
    if (text.trim() === '') return;
    const hid = this.headerToLink(text, true);
    this.toc_additem(hid, text, level);
    this.node[level - 1]++;
    if (level < this.lastlevel) {
      for (let i = 0; i < this.lastlevel - level; i++) this.node[this.lastlevel - i - 1] = 0;
    }
    this.lastlevel = level;
    const maxsec = Number(this.env.conf.maxseclevel ?? 3);
    const top = this.openEdits[this.openEdits.length - 1];
    if (level <= maxsec && top && top.target === 'section') this.finishSectionEdit(pos - 1);
    let h = `\n<h${level}`;
    if (level <= maxsec) {
      h += ` class="${this.startSectionEdit(pos, { target: 'section', name: text, hid, codeblockOffset: this.codeblock })}"`;
    }
    h += ` id="${hid}">${hsc(text)}</h${level}>\n`;
    this.doc += h;
  }

  section_open(level: number) {
    this.doc += `<div class="level${level}">\n`;
  }
  section_close() {
    this.doc += '\n</div>\n';
  }
  cdata(text: string) {
    this.doc += hsc(text);
  }
  p_open() {
    this.doc += '\n<p>\n';
  }
  p_close() {
    this.doc += '\n</p>\n';
  }
  linebreak() {
    this.doc += '<br/>\n';
  }
  hr() {
    this.doc += '<hr />\n';
  }
  strong_open() {
    this.doc += '<strong>';
  }
  strong_close() {
    this.doc += '</strong>';
  }
  emphasis_open() {
    this.doc += '<em>';
  }
  emphasis_close() {
    this.doc += '</em>';
  }
  underline_open() {
    this.doc += '<em class="u">';
  }
  underline_close() {
    this.doc += '</em>';
  }
  monospace_open() {
    this.doc += '<code>';
  }
  monospace_close() {
    this.doc += '</code>';
  }
  subscript_open() {
    this.doc += '<sub>';
  }
  subscript_close() {
    this.doc += '</sub>';
  }
  superscript_open() {
    this.doc += '<sup>';
  }
  superscript_close() {
    this.doc += '</sup>';
  }
  deleted_open() {
    this.doc += '<del>';
  }
  deleted_close() {
    this.doc += '</del>';
  }

  footnote_open() {
    this.store = this.doc;
    this.doc = '';
  }
  footnote_close() {
    const id = ++this.fnid;
    const fn = this.doc;
    this.doc = this.store;
    this.store = '';
    let seen: number | null = null;
    for (const [k, v] of this.footnotes) {
      if (v === fn) {
        seen = k;
        break;
      }
    }
    this.footnotes.set(id, seen === null ? fn : `@@FNT${seen}`);
    this.doc += `<sup><a href="#fn__${id}" id="fnt__${id}" class="fn_top">${id})</a></sup>`;
  }

  listu_open(classes: string | string[] | null = null) {
    this.doc += `<ul${classAttr(classes)}>\n`;
  }
  listu_close() {
    this.doc += '</ul>\n';
  }
  listo_open(classes: string | string[] | null = null) {
    this.doc += `<ol${classAttr(classes)}>\n`;
  }
  listo_open_start(start = 1) {
    start = Math.trunc(Number(start));
    if (start === 1) this.listo_open();
    else this.doc += `<ol start="${start}">\n`;
  }
  listo_close() {
    this.doc += '</ol>\n';
  }
  listitem_open(level: number, node = false) {
    this.doc += `<li class="level${level}${node ? ' node' : ''}">`;
  }
  listitem_close() {
    this.doc += '</li>\n';
  }
  listcontent_open() {
    this.doc += '<div class="li">';
  }
  listcontent_close() {
    this.doc += '</div>\n';
  }
  unformatted(text: string) {
    this.doc += hsc(text);
  }
  quote_open() {
    this.doc += '<blockquote><div class="no">\n';
  }
  quote_close() {
    this.doc += '</div></blockquote>\n';
  }
  preformatted(text: string) {
    this.doc += '<pre class="code">' + hsc(text).replace(/^[\n\r]+|[\n\r]+$/g, '') + '</pre>\n';
  }
  file(text: string, language: string | null = null, filename: string | null = null, options: any = null) {
    this.highlight('file', text, language, filename, options);
  }
  code(text: string, language: string | null = null, filename: string | null = null, options: any = null) {
    this.highlight('code', text, language, filename, options);
  }

  private highlight(type: string, text: string, language: string | null, filename: string | null, _options: any) {
    const lang = (language ?? '').replace(/[^a-zA-Z0-9_\-]/g, '');
    if (filename) {
      const [ext] = this.env.mimetype(filename);
      const cls = 'mediafile mf_' + String(ext || '').replace(/[^_\-a-z0-9]+/gi, '_');
      const href = this.exportlink(this.id, 'code', 'codeblock=' + this.codeblock);
      this.doc += `<dl class="${type}">\n<dt><a href="${href}" title="${LANG.download}" class="${cls}">${hsc(filename)}</a></dt>\n<dd>`;
    }
    if (text.startsWith('\n')) text = text.slice(1);
    if (text.endsWith('\n')) text = text.slice(0, -1);
    if (!lang) {
      this.doc += `<pre class="${type}">${hsc(text)}</pre>\n`;
    } else {
      const cls = type === 'code' ? 'code' : `code ${type}`;
      this.doc += `<pre class="${cls} ${lang}">${hsc(text)}</pre>\n`;
    }
    if (filename) this.doc += '</dd></dl>\n';
    this.codeblock++;
  }

  acronym(a: string) {
    const t = this.env.acronyms.get(a);
    this.doc += t !== undefined ? `<abbr title="${hsc(t)}">${hsc(a)}</abbr>` : hsc(a);
  }
  smiley(s: string) {
    const f = this.env.smileys.get(s);
    this.doc += f !== undefined ? `<img src="${this.env.base}lib/images/smileys/${f}" class="icon smiley" alt="${hsc(s)}" />` : hsc(s);
  }
  entity(e: string) {
    const v = this.env.entities.get(e);
    this.doc += v !== undefined ? v : hsc(e);
  }
  multiplyentity(x: string, y: string) {
    this.doc += `${x}&times;${y}`;
  }
  singlequoteopening() {
    this.doc += LANG.singlequoteopening;
  }
  singlequoteclosing() {
    this.doc += LANG.singlequoteclosing;
  }
  apostrophe() {
    this.doc += LANG.apostrophe;
  }
  doublequoteopening() {
    this.doc += LANG.doublequoteopening;
  }
  doublequoteclosing() {
    this.doc += LANG.doublequoteclosing;
  }

  camelcaselink(link: string) {
    this.internallink(link, link);
  }

  locallink(hash: string, name: any = null) {
    const n = this.linkTitle(name, hash).html;
    this.doc += `<a href="#${this.headerToLink(hash)}" title="${hsc(this.id)} ↵" class="wikilink1">${n}</a>`;
  }

  /** PageResolver::resolveId() */
  resolvePage(id: string): string {
    let hash = '';
    if (id.includes('#')) {
      const i = id.indexOf('#');
      hash = cleanID(id.slice(i + 1), this.env.idConf);
      id = id.slice(0, i);
    }
    if (id !== '') {
      id = this.resolveRel(id);
      if (id !== '' && id.endsWith(':')) {
        const start = this.env.conf.start || 'start';
        if (this.env.pageExists(id + start)) id = id + start;
        else if (this.env.pageExists(id + noNS(cleanID(id, this.env.idConf)))) id = id + noNS(cleanID(id, this.env.idConf));
        else if (this.env.pageExists(id.slice(0, -1))) id = id.slice(0, -1);
        else id = id + start;
      }
      if (Number(this.env.conf.autoplural) && !this.env.pageExists(id)) {
        const tr = id.endsWith('s') ? id.slice(0, -1) : id + 's';
        if (this.env.pageExists(tr)) id = tr;
      }
    } else {
      id = this.id;
    }
    id = cleanID(id, this.env.idConf);
    return hash !== '' ? `${id}#${hash}` : id;
  }

  resolveMedia(id: string): string {
    return cleanID(this.resolveRel(id), this.env.idConf);
  }

  private resolveRel(id: string): string {
    if (this.env.idConf.useslash) id = id.replace(/\//g, ':');
    id = id.replace(/;/g, ':');
    const ctxNS = String(getNS(this.id) || '');
    if (id !== '') {
      if (id[0] === '~') id = this.id + ':' + id.slice(1);
      if (id[0] === '.') {
        id = id.replace(/^((\.+:)*)(\.+)(?=[^:.])/, '$1$3:');
        id = ctxNS + ':' + id;
      }
      if (this.id !== '' && !id.includes(':')) id = ctxNS + ':' + id;
    }
    id = id.replace(/\.+$/, '');
    if (id === '') return '';
    const trail = id.endsWith(':') ? ':' : '';
    const out: string[] = [];
    for (const d of id.split(':')) {
      if (d === '.' || d === '') continue;
      if (d === '..') out.pop();
      else out.push(d);
    }
    return out.join(':') + trail;
  }

  simpleTitle(name: string): string {
    name = name.replace(/^~+/, '');
    const i = name.indexOf('#');
    if (i >= 0 && name.slice(i + 1)) return name.slice(i + 1);
    if (i >= 0) name = name.slice(0, i);
    name = this.env.idConf.useslash ? name.replace(/[;/]/g, ':') : name.replace(/;/g, ':');
    let p = noNS(name);
    const start = this.env.conf.start || 'start';
    if (p === start || p === '') {
      const ns = getNS(name);
      const cur = ns === false ? '' : noNS(ns);
      p = cur === '' ? start : cur;
    }
    return p;
  }

  internallink(id: string, name: any = null, search: string | string[] | null = null, returnonly = false, linktype = 'content'): string | void {
    let params = '';
    const q = id.indexOf('?');
    if (q >= 0) {
      params = id.slice(q + 1);
      id = id.slice(0, q);
    }
    if (id === '') id = this.id;
    const def = this.simpleTitle(id);
    id = this.resolvePage(id);
    let [pid, hash] = splitOnce(id, '#');
    const exists = this.env.pageExists(pid);
    const t = this.linkTitle(name, def, pid, linktype);
    const link: Link = { url: '', name: t.html, title: pid, more: `data-wiki-id="${pid}"`, target: this.env.conf.target?.wiki ?? '' };
    if (!t.isImage) {
      link.class = exists ? 'wikilink1' : 'wikilink2';
      if (!exists) link.rel = 'nofollow';
    } else link.class = 'media';
    if (hash) hash = this.headerToLink(hash);
    link.url = this.wl(pid, params);
    if (search) {
      link.url += Number(this.env.conf.userewrite) ? '?' : '&amp;';
      link.url += Array.isArray(search) ? 's[]=' + search.map(rawurlencode).join('&amp;s[]=') : 's=' + rawurlencode(search);
    }
    if (hash) link.url += '#' + hash;
    const html = formatLink(link);
    if (returnonly) return html;
    this.doc += html;
  }

  externallink(url: string, name: any = null, returnonly = false): string | void {
    const t = this.linkTitle(name, url);
    const scheme = url.split('://')[0].toLowerCase();
    if (!this.env.schemes.includes(scheme)) url = '';
    if (!url) {
      if (returnonly) return t.html;
      this.doc += t.html;
      return;
    }
    let rel = '';
    if (Number(this.env.conf.relnofollow ?? 1)) rel += ' ugc nofollow';
    if (this.env.conf.target?.extern) rel += ' noopener';
    const html = formatLink({ url, name: t.html, title: hsc(url), class: t.isImage ? 'media' : 'urlextern', rel, target: this.env.conf.target?.extern ?? '' });
    if (returnonly) return html;
    this.doc += html;
  }

  interwikilink(_match: string, name: any, wikiName: string, wikiUri: string, returnonly = false): string | void {
    const t = this.linkTitle(name, wikiUri);
    const r = this.resolveInterWiki(wikiName, wikiUri);
    const link: Link = { url: r.url, name: t.html, title: '', rel: '', target: this.env.conf.target?.interwiki ?? '' };
    link.class = t.isImage ? 'media' : 'interwiki iw_' + r.shortcut.replace(/[^_\-a-z0-9]+/gi, '_');
    if (r.url.startsWith(this.env.base)) link.target = this.env.conf.target?.wiki ?? '';
    if (r.exists !== null && !t.isImage) {
      if (r.exists) link.class += ' wikilink1';
      else {
        link.class += ' wikilink2';
        link.rel += ' nofollow';
      }
    }
    if (this.env.conf.target?.interwiki) link.rel += ' noopener';
    link.title = hsc(r.url);
    const html = r.url === '' ? t.html : formatLink(link);
    if (returnonly) return html;
    this.doc += html;
  }

  resolveInterWiki(shortcut: string, reference: string): { url: string; shortcut: string; exists: boolean | null } {
    let url = '';
    let exists: boolean | null = null;
    if (this.env.interwiki.has(shortcut)) url = this.env.interwiki.get(shortcut)!;
    else if (this.env.interwiki.has('default')) {
      shortcut = 'default';
      url = this.env.interwiki.get('default')!;
    } else shortcut = '';
    let hash = '';
    const h = reference.lastIndexOf('#');
    if (h >= 0) {
      hash = reference.slice(h + 1);
      reference = reference.slice(0, h);
    }
    if (/\{(URL|NAME|SCHEME|HOST|PORT|PATH|QUERY)\}/.test(url)) {
      url = url.replaceAll('{URL}', rawurlencode(reference));
      url = url.replaceAll('{NAME}', url[0] === ':' ? reference : reference.replace(/[[\\\]^`{|}#%]/g, (c) => rawurlencode(c)));
      let p: URL | null = null;
      try {
        p = new URL(reference);
      } catch {}
      url = url
        .replaceAll('{SCHEME}', p ? p.protocol.slice(0, -1) : '')
        .replaceAll('{HOST}', p?.hostname ?? '')
        .replaceAll('{PORT}', p?.port || '80')
        .replaceAll('{PATH}', p ? p.pathname : reference.split('?')[0])
        .replaceAll('{QUERY}', p ? p.search.slice(1) : (reference.split('?')[1] ?? ''));
    } else if (url !== '') {
      url += rawurlencode(reference);
    }
    if (url && url[0] === ':') {
      const [id, params] = splitOnce(url, '?');
      url = this.wl(cleanID(id, this.env.idConf), params);
      exists = this.env.pageExists(cleanID(id, this.env.idConf));
    }
    if (hash) url += '#' + rawurlencode(hash);
    return { url, shortcut, exists };
  }

  windowssharelink(url: string, name: any = null) {
    const t = this.linkTitle(name, url);
    this.doc += formatLink({ url: 'file:///' + url.replace(/\\/g, '/'), name: t.html, title: hsc(url), class: t.isImage ? 'media' : 'windows', target: this.env.conf.target?.windows ?? '' });
  }

  emaillink(address: string, name: any = null) {
    const t = this.linkTitle(name, '');
    const [addr, query] = splitOnce(address, '?');
    const guard = this.env.conf.mailguard ?? 'hex';
    let obf = addr;
    if (guard === 'visible') obf = addr.replace(/@/g, ' [at] ').replace(/\./g, ' [dot] ').replace(/-/g, ' [dash] ');
    else if (guard === 'hex') obf = toHtmlAll(addr);
    let display = guard === 'hex' ? obf : hsc(obf);
    let href = guard === 'visible' ? hsc(rawurlencode(obf)) : guard === 'hex' ? obf : hsc(obf);
    if (query !== '') {
      display += '?' + hsc(query);
      href += '?' + hsc(query);
    }
    this.doc += formatLink({ url: 'mailto:' + href, name: t.html || display, title: display, class: t.isImage ? 'media' : 'mail' });
  }

  internalmedia(src: string, title: string | null = null, align: string | null = null, width: number | null = null, height: number | null = null, cache: string | null = null, linking: string | null = null, returnonly = false): string | void {
    let hash = '';
    if (src.includes('#')) [src, hash] = splitOnce(src, '#');
    src = this.resolveMedia(src);
    const exists = this.env.mediaExists(src);
    const render = linking !== 'linkonly';
    const link = this.mediaLinkConf(src, title, align, width, height, cache, render);
    const [ext, mime] = this.env.mimetype(src);
    let noLink = false;
    if (mime && mime.startsWith('image') && render) {
      link.url = this.ml(src, { cache }, linking === 'direct');
    } else if (mime && isAV(mime) && render) {
      noLink = true;
    } else {
      link.class += ' mediafile mf_' + String(ext || '').replace(/[^_\-a-z0-9]+/gi, '_');
      link.url = this.ml(src, { cache }, true);
      if (exists) link.title += ` (${filesizeH(this.env.mediaSize(src))})`;
    }
    if (hash) link.url += '#' + hash;
    if (!exists) link.class += ' wikilink2';
    const html = linking === 'nolink' || noLink ? link.name : formatLink(link);
    if (returnonly) return html;
    this.doc += html;
  }

  externalmedia(src: string, title: string | null = null, align: string | null = null, width: number | null = null, height: number | null = null, cache: string | null = null, linking: string | null = null, returnonly = false): string | void {
    if (linkIsInterwiki(src)) {
      const [shortcut, reference] = splitOnce(src, '>');
      src = this.resolveInterWiki(shortcut, reference).url;
      if (src === '' && !title) title = reference;
    }
    let hash: string;
    [src, hash] = splitOnce(src, '#');
    let noLink = src === '';
    const render = linking !== 'linkonly';
    const link = this.mediaLinkConf(src, title, align, width, height, cache, render);
    link.url = this.ml(src, { cache }, true);
    const [ext, mime] = this.env.mimetype(src);
    if (mime && mime.startsWith('image') && render) {
      // linked
    } else if (mime && isAV(mime) && render) {
      noLink = true;
    } else {
      link.class += ' mediafile mf_' + String(ext || '').replace(/[^_\-a-z0-9]+/gi, '_');
    }
    if (hash) link.url += '#' + hash;
    const html = linking === 'nolink' || noLink ? link.name : formatLink(link);
    if (returnonly) return html;
    this.doc += html;
  }

  rss(url: string) {
    this.doc += '<ul class="rss"><li><div class="li">';
    this.externallink(url);
    this.doc += '</div></li></ul>';
  }

  table_open(_maxcols: number | null = null, _numrows: number | null = null, pos: number | null = null, classes: string | string[] | null = null) {
    this.rowCounter = 0;
    let cls = 'table';
    if (classes) cls += ' ' + (Array.isArray(classes) ? classes.join(' ') : classes);
    if (pos !== null) {
      const hid = this.headerToLink(cls, true);
      cls += ' ' + this.startSectionEdit(pos, { target: 'table', name: '', hid });
    }
    this.doc += `<div class="${cls}"><table class="inline">\n`;
  }
  table_close(pos: number | null = null) {
    this.doc += '</table></div>\n';
    if (pos !== null) this.finishSectionEdit(pos);
  }
  tablethead_open() {
    this.doc += '\t<thead>\n';
  }
  tablethead_close() {
    this.doc += '\t</thead>\n';
  }
  tabletbody_open() {
    this.doc += '\t<tbody>\n';
  }
  tabletbody_close() {
    this.doc += '\t</tbody>\n';
  }
  tabletfoot_open() {
    this.doc += '\t<tfoot>\n';
  }
  tabletfoot_close() {
    this.doc += '\t</tfoot>\n';
  }
  tablerow_open(classes: string | string[] | null = null) {
    this.cellCounter = 0;
    let cls = 'row' + this.rowCounter++;
    if (classes) cls += ' ' + (Array.isArray(classes) ? classes.join(' ') : classes);
    this.doc += `\t<tr class="${cls}">\n\t\t`;
  }
  tablerow_close() {
    this.doc += '\n\t</tr>\n';
  }
  private cellOpen(tag: string, colspan: number, align: string | null, rowspan: number, classes: string | string[] | null) {
    let cls = 'col' + this.cellCounter++;
    if (align !== null && align !== undefined) cls += ` ${align}align`;
    if (classes) cls += ' ' + (Array.isArray(classes) ? classes.join(' ') : classes);
    this.doc += `<${tag} class="${cls}"`;
    if (colspan > 1) {
      this.cellCounter += colspan - 1;
      this.doc += ` colspan="${colspan}"`;
    }
    if (rowspan > 1) this.doc += ` rowspan="${rowspan}"`;
    this.doc += '>';
  }
  tableheader_open(colspan = 1, align: string | null = null, rowspan = 1, classes: string | string[] | null = null) {
    this.cellOpen('th', colspan, align, rowspan, classes);
  }
  tableheader_close() {
    this.doc += '</th>';
  }
  tablecell_open(colspan = 1, align: string | null = null, rowspan = 1, classes: string | string[] | null = null) {
    this.cellOpen('td', colspan, align, rowspan, classes);
  }
  tablecell_close() {
    this.doc += '</td>';
  }

  notoc() {
    this.info.toc = false;
  }
  nocache() {
    this.info.cache = false;
  }

  /** wl() for userewrite 0/1/2 */
  wl(id: string, params = '', extra = ''): string {
    const c = this.env.conf;
    params = params.replace(/,/g, '&amp;');
    if (extra) params = params ? `${params}&amp;${extra.replace(/&/g, '&amp;')}` : extra.replace(/&/g, '&amp;');
    if (id === '') id = c.start || 'start';
    const fid = this.idfilter(id);
    const rw = Number(c.userewrite ?? 0);
    if (rw === 2) return `${this.env.base}doku.php/${fid}${params ? '?' + params : ''}`;
    if (rw === 1) return `${this.env.base}${fid}${params ? '?' + params : ''}`;
    return `${this.env.base}doku.php?id=${fid}${params ? '&amp;' + params : ''}`;
  }

  exportlink(id: string, format: string, params = ''): string {
    const fid = this.idfilter(id);
    const f = rawurlencode(format);
    params = params.replace(/,/g, '&amp;');
    const rw = Number(this.env.conf.userewrite ?? 0);
    if (rw === 2) return `${this.env.base}doku.php/${fid}?do=export_${f}${params ? '&amp;' + params : ''}`;
    if (rw === 1) return `${this.env.base}_export/${f}/${fid}${params ? '?' + params : ''}`;
    return `${this.env.base}doku.php?do=export_${f}&amp;id=${fid}${params ? '&amp;' + params : ''}`;
  }

  idfilter(id: string): string {
    if (this.env.idConf.useslash && Number(this.env.conf.userewrite)) id = id.replace(/:/g, '/');
    return rawurlencode(id).replace(/%3A/g, ':').replace(/%3B/g, ';').replace(/%2F/g, '/');
  }

  /** ml() */
  ml(id: string, more: { w?: number | null; h?: number | null; cache?: string | null } = {}, direct = true): string {
    const external = mediaIsExternal(id);
    if (!external) id = cleanID(id, this.env.idConf);
    const q: string[] = [];
    if (!direct) q.push('id=' + rawurlencode(this.id));
    if (more.cache && more.cache !== 'cache') q.push('cache=' + rawurlencode(more.cache));
    if (more.w) q.push('w=' + more.w);
    if (more.h) q.push('h=' + more.h);
    if (external || more.w || more.h) q.push('tok=' + this.env.mediaToken(id, Number(more.w) || 0, Number(more.h) || 0));
    const qs = q.join('&amp;');
    if (external) return `${this.env.base}lib/exe/fetch.php?${qs ? qs + '&amp;' : ''}media=${rawurlencode(id)}`;
    const fid = this.idfilter(id);
    const rw = Number(this.env.conf.userewrite ?? 0);
    const script = direct ? (rw === 1 ? '_media' : 'lib/exe/fetch.php') : rw === 1 ? '_detail' : 'lib/exe/detail.php';
    if (rw) return `${this.env.base}${script}/${fid}${qs ? '?' + qs : ''}`;
    return qs ? `${this.env.base}${script}?${qs}&amp;media=${fid}` : `${this.env.base}${script}?media=${fid}`;
  }

  private mediaLinkConf(src: string, title: string | null, align: string | null, width: number | null, height: number | null, cache: string | null, render: boolean): Link & { class: string } {
    const t = this.env.conf.target?.media ?? '';
    return { class: 'media', target: t, rel: t ? 'noopener' : '', title: hsc(src), name: this.media(src, title, align, width, height, cache, render), url: '' };
  }

  media(src: string, title: string | null = null, align: string | null = null, width: number | null = null, height: number | null = null, cache: string | null = null, render = true): string {
    const [, mime] = this.env.mimetype(src);
    const base = () => hsc(noNS(src).split('/').pop() ?? '');
    if (mime && mime.startsWith('image')) {
      const t = title !== null ? hsc(title) : null;
      if (!render) return t === null || t === '' ? base() : t;
      let r = `<img src="${this.ml(src, { w: width, h: height, cache })}" class="media${align ?? ''}" loading="lazy"`;
      r += t ? ` title="${t}" alt="${t}"` : ' alt=""';
      if (width !== null) r += ` width="${hsc(String(width))}"`;
      if (height !== null) r += ` height="${hsc(String(height))}"`;
      return r + ' />';
    }
    if (mime && isAV(mime)) {
      if (!render) return hsc(title || noNS(src).split('/').pop() || '');
      const url = this.ml(src, {}, true);
      const attrs = `class="media${align ?? ''}"${title ? ` title="${hsc(title)}"` : ''}`;
      if (mime.startsWith('video')) {
        return `<video ${attrs} width="${Number(width) || 320}" height="${Number(height) || 240}" controls="controls">\n<source src="${url}" type="${mime}" />\n</video>\n`;
      }
      return `<audio ${attrs} controls="controls">\n<source src="${url}" type="${mime}" />\n</audio>\n`;
    }
    return title ? hsc(title) : base();
  }

  linkTitle(title: any, def: string, id: string | null = null, linktype = 'content'): { html: string; isImage: boolean } {
    if (title && typeof title === 'object') {
      const img = title;
      let src = String(img.src).split('#')[0];
      if (img.type === 'internalmedia') src = this.resolveMedia(src);
      return { html: this.media(src, img.title, img.align, img.width, img.height, img.cache), isImage: true };
    }
    if (title === null || title === undefined || String(title).trim() === '') {
      if (id && useHeading(this.env.conf, linktype)) {
        const h = this.env.firstHeading(id);
        if (h && h.trim() !== '') return { html: hsc(h), isImage: false };
      }
      return { html: hsc(def), isImage: false };
    }
    return { html: hsc(String(title)), isImage: false };
  }
}

const PRIVATE = new Set(['render', 'call', 'startSectionEdit', 'finishSectionEdit', 'headerToLink', 'resolvePage', 'resolveMedia', 'simpleTitle', 'resolveInterWiki', 'wl', 'exportlink', 'idfilter', 'ml', 'media', 'linkTitle', 'toc_additem']);

function useHeading(conf: Record<string, any>, linktype: string): boolean {
  const v = conf.useheading;
  if (v === 'navigation' || v === 'content') return v === linktype || false;
  return Boolean(Number(v));
}

function isAV(mime: string): boolean {
  return ['video/webm', 'video/ogg', 'video/mp4', 'audio/ogg', 'audio/mpeg', 'audio/wav'].includes(mime);
}

function classAttr(classes: string | string[] | null): string {
  if (classes === null || classes === undefined) return '';
  return ` class="${Array.isArray(classes) ? classes.join(' ') : classes}"`;
}

function splitOnce(s: string, sep: string): [string, string] {
  const i = s.indexOf(sep);
  return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i + sep.length)];
}

function formatLink(link: Link): string {
  let url = link.url;
  if (!url.startsWith('mailto:')) url = url.replace(/&/g, '&amp;').replace(/&amp;amp;/g, '&amp;');
  url = url.replace(/>/g, '%3E').replace(/</g, '%3C').replace(/"/g, '%22');
  const title = link.title.replace(/&amp;amp;/g, '&amp;').replace(/>/g, '&gt;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  let r = (link.pre ?? '') + `<a href="${url}"`;
  if (link.class) r += ` class="${link.class}"`;
  if (link.target) r += ` target="${link.target}"`;
  if (title) r += ` title="${title}"`;
  if (link.style) r += ` style="${link.style}"`;
  if (link.rel) r += ` rel="${link.rel.trim()}"`;
  if (link.more) r += ' ' + link.more;
  return r + `>${link.name}</a>` + (link.suf ?? '');
}
