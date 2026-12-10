// Port of DokuWiki's Handler, the per-mode handle() methods and the call
// rewriters (Nest, Lists, Table, Preformatted, Block). Produces the same
// instruction list as p_get_instructions() for the dw syntax flavor.

import { ENTER, EXIT, MATCHED, SPECIAL, UNMATCHED } from './lexer.ts';
import { buildLexer, EMAIL_PATTERN, type ModeSetup, type SyntaxConfig } from './modes.ts';
import { compilePattern } from './lexer.ts';

export type Call = [string, any[], number];

// PHP trim() default character list
const PHP_WS = ' \t\n\r\0\x0B';

export function phpTrim(s: string, chars = PHP_WS): string {
  return phpRtrim(phpLtrim(s, chars), chars);
}
export function phpLtrim(s: string, chars = PHP_WS): string {
  let i = 0;
  while (i < s.length && chars.includes(s[i])) i++;
  return s.slice(i);
}
export function phpRtrim(s: string, chars = PHP_WS): string {
  let i = s.length;
  while (i > 0 && chars.includes(s[i - 1])) i--;
  return s.slice(0, i);
}

/** PHP sexplode: explode with a fixed number of parts, padding with def. */
export function sexplode(sep: string, s: string, limit: number, def: any = null): any[] {
  const parts: any[] = [];
  let rest = s;
  while (parts.length < limit - 1) {
    const i = rest.indexOf(sep);
    if (i < 0) break;
    parts.push(rest.slice(0, i));
    rest = rest.slice(i + sep.length);
  }
  parts.push(rest);
  while (parts.length < limit) parts.push(def);
  return parts;
}

interface CallWriter {
  writeCall(call: Call): void;
  writeCalls(calls: Call[]): void;
  finalise(): void;
}

class BaseWriter implements CallWriter {
  h: Handler;
  constructor(h: Handler) {
    this.h = h;
  }
  writeCall(call: Call) {
    this.h.calls.push(call);
  }
  writeCalls(calls: Call[]) {
    for (const c of calls) this.h.calls.push(c);
  }
  finalise() {}
}

abstract class Rewriter implements CallWriter {
  calls: Call[] = [];
  callWriter: CallWriter;
  constructor(cw: CallWriter) {
    this.callWriter = cw;
  }
  writeCall(call: Call) {
    this.calls.push(call);
  }
  writeCalls(calls: Call[]) {
    for (const c of calls) this.calls.push(c);
  }
  abstract closingCall(): string;
  abstract process(): CallWriter;
  finalise() {
    const last = this.calls[this.calls.length - 1];
    this.writeCall([this.closingCall(), [], last[2]]);
    this.process();
    this.callWriter.finalise();
  }
}

class Nest extends Rewriter {
  close: string;
  constructor(cw: CallWriter, close = 'nest_close') {
    super(cw);
    this.close = close;
  }
  closingCall() {
    return this.close;
  }
  process(): CallWriter {
    const unmerged = this.calls;
    this.calls = [];
    for (const call of unmerged) {
      const n = this.calls.length;
      if (n && call[0] === 'cdata' && this.calls[n - 1][0] === 'cdata') {
        this.calls[n - 1] = ['cdata', [this.calls[n - 1][1][0] + call[1][0]], this.calls[n - 1][2]];
      } else if (call[0] === 'eol') {
        // ignored inside nests
      } else {
        this.calls.push(call);
      }
    }
    const first = this.calls[0];
    this.callWriter.writeCall(['nest', [this.calls], first ? first[2] : 0]);
    return this.callWriter;
  }
}

class PreformattedRewriter extends Rewriter {
  pos = 0;
  text = '';
  closingCall() {
    return 'preformatted_end';
  }
  process(): CallWriter {
    for (const call of this.calls) {
      switch (call[0]) {
        case 'preformatted_start':
          this.pos = call[2];
          break;
        case 'preformatted_newline':
          this.text += '\n';
          break;
        case 'preformatted_content':
          this.text += call[1][0];
          break;
        case 'preformatted_end':
          if (phpTrim(this.text)) {
            this.callWriter.writeCall(['preformatted', [phpTrim(this.text, '\n')], this.pos]);
          }
          this.callWriter.writeCall(['eol', [], this.pos]);
          this.callWriter.writeCall(['eol', [], this.pos]);
          break;
      }
    }
    return this.callWriter;
  }
}

class ListsRewriter extends Rewriter {
  listCalls: Call[] = [];
  listStack: [string, number, number][] = [];
  initialDepth = 0;
  closingCall() {
    return 'list_close';
  }
  interpret(match: string) {
    const type = match.endsWith('*') ? 'u' : 'o';
    const depth = (match.replace(/\t/g, '  ').match(/  /g) ?? []).length + 1;
    return { depth, type, start: 1 };
  }
  process(): CallWriter {
    for (const call of this.calls) {
      if (call[0] === 'list_open') this.open(call);
      else if (call[0] === 'list_item') this.item(call);
      else if (call[0] === 'list_close') this.close(call);
      else this.listCalls.push(call);
    }
    this.callWriter.writeCalls(this.listCalls);
    return this.callWriter;
  }
  open(call: Call) {
    const { depth, type, start } = this.interpret(call[1][0]);
    this.initialDepth = depth;
    this.openList(type, start, depth, call[2]);
  }
  item(call: Call) {
    let { depth, type, start } = this.interpret(call[1][0]);
    let top = this.listStack[this.listStack.length - 1];
    const pos = call[2];
    if (depth < this.initialDepth) depth = this.initialDepth;
    if (depth === top[1]) {
      this.closeItem(pos);
      if (type === top[0]) this.openItem(depth, pos);
      else {
        this.closeList(pos);
        this.openList(type, start, depth, pos);
      }
    } else if (depth > top[1]) {
      this.listCalls.push(['listcontent_close', [], pos]);
      const key = this.listStack.length - 1;
      const c = this.listCalls[this.listStack[key][2]];
      c[1] = [c[1][0], 1];
      this.openList(type, start, depth, pos);
    } else {
      this.closeItem(pos);
      this.closeList(pos);
      while ((top = this.listStack[this.listStack.length - 1]) && top[1] > depth) {
        this.listCalls.push(['listitem_close', [], pos]);
        this.closeList(pos);
      }
      depth = top[1];
      this.listCalls.push(['listitem_close', [], pos]);
      if (top[0] === type) this.openItem(depth, pos);
      else {
        this.closeList(pos);
        this.openList(type, start, depth, pos);
      }
    }
  }
  close(call: Call) {
    let first = true;
    while (this.listStack.length) {
      if (first) {
        this.listCalls.push(['listcontent_close', [], call[2]]);
        first = false;
      }
      this.listCalls.push(['listitem_close', [], call[2]]);
      this.closeList(call[2]);
    }
  }
  openList(type: string, start: number, depth: number, pos: number) {
    if (type === 'o' && start !== 1) this.listCalls.push(['listo_open_start', [start], pos]);
    else this.listCalls.push([`list${type}_open`, [], pos]);
    this.listCalls.push(['listitem_open', [Math.max(1, depth - this.initialDepth + 1)], pos]);
    this.listCalls.push(['listcontent_open', [], pos]);
    this.listStack.push([type, depth, this.listCalls.length - 2]);
  }
  openItem(depth: number, pos: number) {
    this.listCalls.push(['listitem_open', [Math.max(1, depth - this.initialDepth + 1)], pos]);
    this.listCalls.push(['listcontent_open', [], pos]);
    this.listStack[this.listStack.length - 1][2] = this.listCalls.length - 2;
  }
  closeItem(pos: number) {
    this.listCalls.push(['listcontent_close', [], pos]);
    this.listCalls.push(['listitem_close', [], pos]);
  }
  closeList(pos: number) {
    const top = this.listStack.pop()!;
    this.listCalls.push([`list${top[0]}_close`, [], pos]);
  }
}

class TableRewriter extends Rewriter {
  tableCalls: Call[] = [];
  maxCols = 0;
  maxRows = 1;
  currentCols = 0;
  firstCell = false;
  lastCellType = 'tablecell';
  inTableHead = true;
  currentRow: Record<string, number> = { tableheader: 0, tablecell: 0 };
  countTableHeadRows = 0;
  closingCall() {
    return 'table_end';
  }
  process(): CallWriter {
    for (const call of this.calls) {
      switch (call[0]) {
        case 'table_start':
          this.tableCalls.push(['table_open', call[1], call[2]]);
          this.tableCalls.push(['tablerow_open', [], call[2]]);
          this.firstCell = true;
          break;
        case 'table_row':
          this.rowClose(call);
          this.rowOpen(['tablerow_open', call[1], call[2]]);
          break;
        case 'tableheader':
        case 'tablecell':
          this.cell(call);
          break;
        case 'table_end':
          this.rowClose(call);
          this.tableCalls.push(['table_close', call[1], call[2]]);
          this.finalize();
          break;
        default:
          this.tableCalls.push(call);
      }
    }
    this.callWriter.writeCalls(this.tableCalls);
    return this.callWriter;
  }
  rowOpen(call: Call) {
    this.tableCalls.push(call);
    this.currentCols = 0;
    this.firstCell = true;
    this.lastCellType = 'tablecell';
    this.maxRows++;
    if (this.inTableHead) this.currentRow = { tablecell: 0, tableheader: 0 };
  }
  rowClose(call: Call) {
    if (this.inTableHead && (this.inTableHead = this.isHeadRow())) this.countTableHeadRows++;
    let discard: Call | undefined;
    while ((discard = this.tableCalls.pop())) {
      if (discard[0] === 'tablecell_open' || discard[0] === 'tableheader_open') break;
      if (this.currentRow[discard[0]]) this.currentRow[discard[0]]--;
    }
    this.tableCalls.push(['tablerow_close', [], call[2]]);
    if (this.currentCols > this.maxCols) this.maxCols = this.currentCols;
  }
  isHeadRow() {
    const td = this.currentRow.tablecell;
    const th = this.currentRow.tableheader;
    if (!th || td > 2) return false;
    if (2 * td > th) return false;
    return true;
  }
  cell(call: Call) {
    if (this.inTableHead) this.currentRow[call[0]]++;
    if (!this.firstCell) {
      const last = this.tableCalls[this.tableCalls.length - 1];
      if (last[0] === 'tablecell_open' || last[0] === 'tableheader_open') {
        this.tableCalls.push(['colspan', [], call[2]]);
      }
      this.tableCalls.push([`${this.lastCellType}_close`, [], call[2]]);
      this.tableCalls.push([`${call[0]}_open`, [1, null, 1], call[2]]);
      this.lastCellType = call[0];
    } else {
      this.tableCalls.push([`${call[0]}_open`, [1, null, 1], call[2]]);
      this.lastCellType = call[0];
      this.firstCell = false;
    }
    this.currentCols++;
  }
  finalize() {
    const tc = this.tableCalls;
    if (tc[0][0] === 'table_open') {
      const args = [...tc[0][1]];
      args.push(this.maxCols - 1);
      args.push(this.maxRows);
      args.push(args.shift());
      tc[0] = ['table_open', args, tc[0][2]];
    }
    let lastRow = 0;
    let lastCell = 0;
    const cellKey: Record<number, Record<number, number>> = {};
    const toDelete = new Set<number>();
    if (this.inTableHead) {
      this.inTableHead = false;
      this.countTableHeadRows = 0;
    }
    let key = -1;
    while (++key < tc.length) {
      const call = tc[key];
      switch (call[0]) {
        case 'table_open':
          if (this.countTableHeadRows) tc.splice(key + 1, 0, ['tablethead_open', [], call[2]]);
          break;
        case 'tablerow_open':
          lastRow++;
          lastCell = 0;
          break;
        case 'tablecell_open':
        case 'tableheader_open':
          lastCell++;
          (cellKey[lastRow] ??= {})[lastCell] = key;
          break;
        case 'table_align': {
          const prev = ['tablecell_open', 'tableheader_open'].includes(tc[key - 1][0]);
          const next = ['tablecell_close', 'tableheader_close'].includes(tc[key + 1][0]);
          if (prev && next) tc[key - 1][1][1] = 'left';
          else if (prev) tc[key - 1][1][1] = 'right';
          else if (next) {
            const ck = tc[cellKey[lastRow][lastCell]];
            ck[1][1] = ck[1][1] === 'right' ? 'center' : 'left';
          }
          tc[key] = ['cdata', tc[key][1], tc[key][2]];
          break;
        }
        case 'colspan': {
          tc[key - 1][1][0] = false;
          for (let i = key - 2; i >= cellKey[lastRow][1]; i--) {
            if (tc[i][0] === 'tablecell_open' || tc[i][0] === 'tableheader_open') {
              if (tc[i][1][0] !== false) {
                tc[i][1][0]++;
                break;
              }
            }
          }
          toDelete.add(key - 1);
          toDelete.add(key);
          toDelete.add(key + 1);
          break;
        }
        case 'rowspan': {
          if (tc[key - 1][0] === 'cdata') {
            tc[key] = ['cdata', tc[key][1], tc[key][2]];
          } else {
            let spanning: number | null = null;
            if (!this.countTableHeadRows || lastRow - 1 !== this.countTableHeadRows) {
              for (let i = lastRow - 1; i > 0; i--) {
                const c = tc[cellKey[i]?.[lastCell]];
                if (c && (c[0] === 'tablecell_open' || c[0] === 'tableheader_open')) {
                  if (c[1][2] >= lastRow - i) {
                    spanning = i;
                    break;
                  }
                }
              }
            }
            if (spanning === null) {
              tc[key] = ['cdata', [''], tc[key][2]];
              break;
            }
            tc[cellKey[spanning][lastCell]][1][2]++;
            tc[key - 1][1][2] = false;
            toDelete.add(key - 1);
            toDelete.add(key);
            toDelete.add(key + 1);
          }
          break;
        }
        case 'tablerow_close': {
          const more: Call[] = [];
          while (++lastCell < this.maxCols) {
            more.push(['tablecell_open', [1, null, 1], call[2]]);
            more.push(['cdata', [''], call[2]]);
            more.push(['tablecell_close', [], call[2]]);
          }
          if (more.length) {
            tc.splice(key, 0, ...more);
            key += more.length;
          }
          if (this.countTableHeadRows === lastRow) tc.splice(key + 1, 0, ['tablethead_close', [], call[2]]);
          break;
        }
      }
    }
    for (let k = 0; k < tc.length; k++) {
      if (tc[k][0] === 'cdata') {
        const ck = k;
        k++;
        while (k < tc.length && tc[k][0] === 'cdata') {
          tc[ck] = ['cdata', [tc[ck][1][0] + tc[k][1][0]], tc[ck][2]];
          toDelete.add(k);
          k++;
        }
      }
    }
    this.tableCalls = tc.filter((_, i) => !toDelete.has(i));
  }
}

const BLOCK_OPEN = new Set([
  'header', 'listu_open', 'listo_open', 'listo_open_start', 'listitem_open', 'listcontent_open', 'table_open',
  'tablerow_open', 'tablecell_open', 'tableheader_open', 'tablethead_open', 'tabletbody_open', 'tabletfoot_open',
  'quote_open', 'code', 'file', 'hr', 'preformatted', 'rss', 'footnote_open',
]);
const BLOCK_CLOSE = new Set([
  'header', 'listu_close', 'listo_close', 'listitem_close', 'listcontent_close', 'table_close', 'tablerow_close',
  'tablecell_close', 'tableheader_close', 'tablethead_close', 'tabletbody_close', 'tabletfoot_close', 'quote_close',
  'code', 'file', 'hr', 'preformatted', 'rss', 'footnote_close',
]);

class Block {
  calls: Call[] = [];
  skipEol = false;
  inParagraph = false;
  trimNextCdataLeft = false;
  blockOpen: Set<string>;
  blockClose: Set<string>;
  stackOpen = new Set(['section_open']);
  stackClose = new Set(['section_close']);

  constructor(plugins: ModeSetup['plugins']) {
    this.blockOpen = new Set(BLOCK_OPEN);
    this.blockClose = new Set(BLOCK_CLOSE);
    for (const [n, p] of plugins) {
      if (p.ptype === 'block') {
        this.blockOpen.add(`plugin_${n}`);
        this.blockClose.add(`plugin_${n}`);
      } else if (p.ptype === 'stack') {
        this.stackOpen.add(`plugin_${n}`);
        this.stackClose.add(`plugin_${n}`);
      }
    }
  }

  openParagraph(pos: number) {
    if (this.inParagraph) return;
    this.calls.push(['p_open', [], pos]);
    this.inParagraph = true;
    this.skipEol = true;
    this.trimNextCdataLeft = true;
  }

  closeParagraph(pos: number) {
    if (!this.inParagraph) return;
    let content = '';
    const n = this.calls.length;
    let i = n - 1;
    for (; i >= 0; i--) {
      const c = this.calls[i];
      if (c[0] === 'p_open') break;
      if (c[0] === 'cdata') content += c[1][0];
      else {
        content = 'found markup';
        break;
      }
    }
    if (phpTrim(content) === '') {
      this.calls.length = i;
    } else {
      const last = this.calls.length - 1;
      if (this.calls[last][0] === 'cdata') {
        this.calls[last] = ['cdata', [phpRtrim(this.calls[last][1][0], '\n')], this.calls[last][2]];
      }
      this.calls.push(['p_close', [], pos]);
    }
    this.inParagraph = false;
    this.skipEol = true;
    this.trimNextCdataLeft = false;
  }

  addCall(call: Call) {
    if (call[0] === 'cdata' && this.trimNextCdataLeft) {
      call = ['cdata', [phpLtrim(call[1][0], ' \t')], call[2]];
    }
    this.trimNextCdataLeft = false;
    const last = this.calls.length - 1;
    if (call[0] === 'cdata' && last >= 0 && this.calls[last][0] === 'cdata') {
      this.calls[last] = ['cdata', [this.calls[last][1][0] + call[1][0]], this.calls[last][2]];
    } else {
      this.calls.push(call);
    }
  }

  process(calls: Call[]): Call[] {
    this.openParagraph(0);
    for (let key = 0; key < calls.length; key++) {
      const call = calls[key];
      let cname = call[0];
      let plugin = false;
      let pOpen = false;
      let pClose = false;
      if (cname === 'plugin') {
        cname = `plugin_${call[1][0]}`;
        plugin = true;
        pOpen = call[1][2] === ENTER || call[1][2] === SPECIAL;
        pClose = call[1][2] === EXIT || call[1][2] === SPECIAL;
      }
      if ((this.stackClose.has(cname) && (!plugin || pClose)) || (this.stackOpen.has(cname) && (!plugin || pOpen))) {
        this.closeParagraph(call[2]);
        this.calls.push(call);
        this.openParagraph(call[2]);
        continue;
      }
      if (this.blockClose.has(cname) && (!plugin || pClose)) {
        this.closeParagraph(call[2]);
        this.calls.push(call);
        this.openParagraph(call[2]);
        continue;
      }
      if (this.blockOpen.has(cname) && (!plugin || pOpen)) {
        this.closeParagraph(call[2]);
        this.calls.push(call);
        continue;
      }
      if (cname === 'eol') {
        if (!this.skipEol) {
          if (calls[key + 1] && calls[key + 1][0] === 'eol') {
            this.closeParagraph(call[2]);
            this.openParagraph(call[2]);
          } else {
            const last = this.calls.length - 1;
            if (this.calls[last][0] === 'cdata') {
              this.calls[last] = ['cdata', [phpRtrim(this.calls[last][1][0], ' \t')], this.calls[last][2]];
            }
            this.addCall(['cdata', ['\n'], call[2]]);
            this.trimNextCdataLeft = true;
          }
        }
        continue;
      }
      this.addCall(call);
      this.skipEol = false;
    }
    const end = this.calls[this.calls.length - 1];
    this.closeParagraph(end[2]);
    return this.calls;
  }
}

// --- helpers used by mode handlers ---

export function linkIsInterwiki(link: string): boolean {
  return /^[a-zA-Z0-9.]+>/.test(link);
}

export function mediaIsExternal(id: string): boolean {
  return /^(?:https?|ftp):\/\//i.test(id);
}

const EMAIL_RE = new RegExp(compilePattern(EMAIL_PATTERN));

export function classifyLink(url: string, label: any): [string, any[]] {
  if (linkIsInterwiki(url)) {
    const iw = sexplode('>', url, 2, '');
    return ['interwikilink', [url, label, iw[0].toLowerCase(), iw[1]]];
  }
  if (/^\\\\[^\\]+?\\/.test(url)) return ['windowssharelink', [url, label]];
  if (/^([a-z0-9\-.+]+?):\/\//i.test(url)) return ['externallink', [url, label]];
  if (EMAIL_RE.test(url)) return ['emaillink', [url, label]];
  if (/^#[^\n]/.test(url)) return ['locallink', [url.slice(1), label]];
  return ['internallink', [url, label]];
}

export interface MediaParams {
  type: 'internalmedia' | 'externalmedia';
  src: string;
  title: string | null;
  align: string | null;
  width: string | null;
  height: string | null;
  cache: string;
  linking: string;
}

export function parseMediaParameters(src: string) {
  const pos = src.lastIndexOf('?');
  let out = src;
  let param = '';
  if (pos >= 0) {
    out = src.slice(0, pos);
    param = src.slice(pos + 1);
  }
  let w: string | null = null;
  let h: string | null = null;
  const size = /(\d+)(x(\d+))?/i.exec(param);
  if (size) {
    w = !size[1] || size[1] === '0' ? null : size[1];
    h = !size[3] || size[3] === '0' ? null : size[3];
  }
  let linking = 'details';
  if (/nolink/i.test(param)) linking = 'nolink';
  else if (/direct/i.test(param)) linking = 'direct';
  else if (/linkonly/i.test(param)) linking = 'linkonly';
  const cm = /(nocache|recache)/i.exec(param);
  const am = /(left|right|center)/i.exec(param);
  return { src: out, width: w, height: h, cache: cm ? cm[1] : 'cache', linking, align: am ? am[1].toLowerCase() : null };
}

export function parseMedia(match: string): MediaParams {
  const inner = match.replace(/^\{\{/, '').replace(/\}\}$/, '');
  const link = sexplode('|', inner, 2);
  const ralign = /^ /.test(link[0]);
  // PHP's $ also matches before a final newline
  const lalign = / \n?$/.test(link[0]);
  let align: string | null = null;
  if (lalign && ralign) align = 'center';
  else if (ralign) align = 'right';
  else if (lalign) align = 'left';
  const p = parseMediaParameters(phpTrim(link[0]));
  if (p.align !== null) align = p.align;
  const type = mediaIsExternal(p.src) || linkIsInterwiki(p.src) ? 'externalmedia' : 'internalmedia';
  return { type, src: p.src, title: link[1], align, width: p.width, height: p.height, cache: p.cache, linking: p.linking };
}

export function parseCodeAttributes(attr: string): [string | null, string | null, Record<string, any> | null] {
  let options: Record<string, any> | null = null;
  const om = /\[[^\n]*\]/.exec(attr);
  if (om) {
    attr = attr.split(om[0]).join('');
    options = parseHighlightOptions(om[0]);
  }
  const t = phpTrim(attr);
  const parts = t === '' ? [] : splitWs(t, 2);
  let language: string | null = parts[0] ?? null;
  const filename = parts[1] ?? null;
  if (language === 'html') language = 'html4strict';
  if (language === '-') language = null;
  return [language, filename, options];
}

function splitWs(s: string, limit: number): string[] {
  const m = /[ \t\n\r\f\v]+/.exec(s);
  if (!m || limit < 2) return [s];
  return [s.slice(0, m.index), s.slice(m.index + m[0].length)].filter((x) => x !== '');
}

/** PHP (bool) cast */
const phpBool = (v: any) => !(v === false || v === 0 || v === '' || v === '0' || v === null);

function parseHighlightOptions(options: string): Record<string, any> | null {
  const result: Record<string, any> = {};
  const re = /(\w+(?:="[^"]*"))|(\w+(?:=[^ \t\n\r\f\v]*))|(\w+[^= \t\n\r\f\v\]])(?:[ \t\n\r\f\v]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(options))) {
    const eq = m[0].indexOf('=');
    if (eq < 0) result[phpTrim(m[0])] = 1;
    else {
      const k = m[0].slice(0, eq);
      const v = phpTrim(m[0].slice(eq + 1), '"');
      result[k] = v !== '' ? v : 1;
    }
  }
  const allowed = ['enable_line_numbers', 'start_line_numbers_at', 'highlight_lines_extra', 'enable_keyword_links'];
  for (const k of Object.keys(result)) if (!allowed.includes(k)) delete result[k];
  if ('enable_line_numbers' in result) {
    if (result.enable_line_numbers === 'false') result.enable_line_numbers = false;
    result.enable_line_numbers = phpBool(result.enable_line_numbers);
  }
  if ('highlight_lines_extra' in result) {
    const nums = String(result.highlight_lines_extra)
      .split(',')
      .map((x) => parseInt(x, 10) || 0)
      .filter((x) => x);
    result.highlight_lines_extra = [...new Set(nums)];
  }
  if ('start_line_numbers_at' in result) result.start_line_numbers_at = parseInt(result.start_line_numbers_at, 10) || 0;
  if ('enable_keyword_links' in result) {
    if (result.enable_keyword_links === 'false') result.enable_keyword_links = false;
    result.enable_keyword_links = phpBool(result.enable_keyword_links);
  }
  return Object.keys(result).length ? result : null;
}

function parseRss(match: string): [string, Record<string, any>] {
  const inner = match.replace(/^\{\{rss>/, '').replace(/\}\}$/, '');
  const [link, params] = sexplode(' ', inner, 2, '');
  const p: Record<string, any> = {};
  const max = /\b(\d+)\b/.exec(params);
  p.max = max ? max[1] : 8;
  p.reverse = /rev/.test(params) ? 1 : 0;
  p.author = /\b(by|author)/.test(params) ? 1 : 0;
  p.date = /\b(date)/.test(params) ? 1 : 0;
  p.details = /\b(desc|detail)/.test(params) ? 1 : 0;
  p.nosort = /\b(nosort)\b/.test(params) ? 1 : 0;
  const ref = /\b(\d+)([dhm])\b/.exec(params);
  if (ref) {
    const period: Record<string, number> = { d: 86400, h: 3600, m: 60 };
    p.refresh = Math.max(600, parseInt(ref[1], 10) * period[ref[2]]);
  } else p.refresh = 14400;
  return [link, p];
}

// --- the handler ---

export interface PluginHandler {
  /** Return the data stored in the plugin call, or false to drop the call. */
  handle(match: string, state: number, pos: number): any;
}

export class Handler {
  calls: Call[] = [];
  status: Record<string, any> = { section: false, doublequote: 0, footnote: false };
  writer: CallWriter;
  modeName = '';
  setup: ModeSetup;
  config: SyntaxConfig;
  pluginHandlers: Map<string, PluginHandler>;

  constructor(setup: ModeSetup, config: SyntaxConfig, pluginHandlers = new Map<string, PluginHandler>()) {
    this.setup = setup;
    this.config = config;
    this.pluginHandlers = pluginHandlers;
    this.writer = new BaseWriter(this);
  }

  add(name: string, args: any[], pos: number) {
    this.writer.writeCall([name, args, pos]);
  }

  token(mode: string, match: string, state: number, pos: number, original: string) {
    this.modeName = original || mode;
    if (mode.startsWith('plugin_')) {
      const name = mode.slice(7);
      const ph = this.pluginHandlers.get(name);
      const data = ph ? ph.handle(match, state, pos) : [match];
      if (data !== false) this.writer.writeCall(['plugin', [name, data, state, match], pos]);
      return;
    }
    switch (mode) {
      case 'base':
        if (state === UNMATCHED) this.add('cdata', [match], pos);
        return;
      case 'header': {
        let title = phpTrim(match);
        let eq = 0;
        while (title[eq] === '=') eq++;
        let level = 7 - eq;
        if (level < 1) level = 1;
        title = phpTrim(phpTrim(title, '='));
        if (this.status.section) this.add('section_close', [], pos);
        this.add('header', [title, level, pos], pos);
        this.add('section_open', [level], pos);
        this.status.section = true;
        return;
      }
      case 'strong':
      case 'emphasis':
      case 'underline':
      case 'monospace':
      case 'subscript':
      case 'superscript':
      case 'deleted':
        if (state === ENTER) this.add(`${mode}_open`, [], pos);
        else if (state === EXIT) this.add(`${mode}_close`, [], pos);
        else if (state === UNMATCHED) this.add('cdata', [match], pos);
        return;
      case 'footnote':
        if (state === ENTER) {
          if (this.status.footnote) {
            this.add('cdata', [match], pos);
            return;
          }
          this.status.footnote = true;
          this.writer = new Nest(this.writer, 'footnote_close');
          this.add('footnote_open', [], pos);
        } else if (state === EXIT) {
          if (!this.status.footnote) {
            this.add('cdata', [match], pos);
            return;
          }
          this.status.footnote = false;
          this.add('footnote_close', [], pos);
          this.writer = (this.writer as Rewriter).process();
        } else if (state === UNMATCHED) this.add('cdata', [match], pos);
        return;
      case 'listblock':
        if (state === ENTER) {
          this.writer = new ListsRewriter(this.writer);
          this.add('list_open', [match], pos);
        } else if (state === EXIT) {
          this.add('list_close', [], pos);
          this.writer = (this.writer as Rewriter).process();
        } else if (state === MATCHED) this.add('list_item', [match], pos);
        else if (state === UNMATCHED) this.add('cdata', [match], pos);
        return;
      case 'table':
        if (state === ENTER) {
          this.writer = new TableRewriter(this.writer);
          this.add('table_start', [pos + 1], pos);
          if (phpTrim(match) === '^') this.add('tableheader', [], pos);
          else this.add('tablecell', [], pos);
        } else if (state === EXIT) {
          this.add('table_end', [pos], pos);
          this.writer = (this.writer as Rewriter).process();
        } else if (state === UNMATCHED) {
          if (phpTrim(match) !== '') this.add('cdata', [match], pos);
        } else if (state === MATCHED) {
          if (match === ' ') this.add('cdata', [match], pos);
          else if (match.includes(':::')) this.add('rowspan', [match], pos);
          else if (/\t+/.test(match)) this.add('table_align', [match], pos);
          else if (/ {2,}/.test(match)) this.add('table_align', [match], pos);
          else if (match === '\n|') {
            this.add('table_row', [], pos);
            this.add('tablecell', [], pos);
          } else if (match === '\n^') {
            this.add('table_row', [], pos);
            this.add('tableheader', [], pos);
          } else if (match === '|') this.add('tablecell', [], pos);
          else if (match === '^') this.add('tableheader', [], pos);
        }
        return;
      case 'preformatted':
        if (state === ENTER) {
          this.writer = new PreformattedRewriter(this.writer);
          this.add('preformatted_start', [], pos);
        } else if (state === EXIT) {
          this.add('preformatted_end', [], pos);
          this.writer = (this.writer as Rewriter).process();
        } else if (state === MATCHED) this.add('preformatted_newline', [], pos);
        else if (state === UNMATCHED) this.add('preformatted_content', [match], pos);
        return;
      case 'unformatted':
        if (state === UNMATCHED) this.add('unformatted', [match], pos);
        return;
      case 'code':
      case 'file': {
        if (state !== UNMATCHED) return;
        const [attr, content] = sexplode('>', match, 2, '');
        const [language, filename, options] = parseCodeAttributes(attr);
        const param: any[] = [content, language, filename];
        if (options !== null) param.push(options);
        this.add(mode, param, pos);
        return;
      }
      case 'gfm_quote':
        this.quote(match, pos);
        return;
      case 'linebreak':
        this.add('linebreak', [], pos);
        return;
      case 'gfm_hr':
        this.add('hr', [], pos);
        return;
      case 'notoc':
      case 'nocache':
        this.add(mode, [], pos);
        return;
      case 'smiley':
      case 'acronym':
      case 'entity':
      case 'camelcaselink':
      case 'windowssharelink':
      case 'filelink':
        this.add(mode, mode === 'windowssharelink' || mode === 'filelink' ? [match, null] : [match], pos);
        return;
      case 'multiplyentity': {
        const nums = match.match(/\d+/g)!;
        this.add('multiplyentity', [nums[0], nums[1]], pos);
        return;
      }
      case 'quotes': {
        let call = this.modeName;
        if (call === 'doublequoteclosing' && this.status.doublequote <= 0) call = 'doublequoteopening';
        if (call === 'doublequoteopening') this.status.doublequote++;
        else if (call === 'doublequoteclosing') this.status.doublequote = Math.max(0, this.status.doublequote - 1);
        this.add(call, [], pos);
        return;
      }
      case 'internallink': {
        const inner = match.replace(/^\[\[/, '').replace(/\]\]$/, '');
        const link = sexplode('|', inner, 2);
        if (link[1] !== null && /^\{\{[^}]+\}\}\n?$/.test(link[1])) link[1] = parseMedia(link[1]);
        link[0] = phpTrim(link[0]);
        const [call, args] = classifyLink(link[0], link[1]);
        this.add(call, args, pos);
        return;
      }
      case 'rss':
        this.add('rss', parseRss(match), pos);
        return;
      case 'media': {
        const p = parseMedia(match);
        this.add(p.type, [p.src, p.title, p.align, p.width, p.height, p.cache, p.linking], pos);
        return;
      }
      case 'externallink': {
        let url = match;
        let title: string | null = null;
        if (url.startsWith('ftp') && !url.startsWith('ftp://')) {
          title = url;
          url = `ftp://${url}`;
        }
        if (url.startsWith('www')) {
          title = url;
          url = `http://${url}`;
        }
        this.add('externallink', [url, title], pos);
        return;
      }
      case 'emaillink':
        this.add('emaillink', [match.replace(/^</, '').replace(/>$/, ''), null], pos);
        return;
      case 'eol':
        this.add('eol', [], pos);
        return;
    }
  }

  private quote(match: string, pos: number) {
    const stripped = phpLtrim(match, '\n');
    let cursor = match.length - stripped.length;
    const parsed = stripped.split('\n').map((line) => {
      const p = quoteLine(line, pos + cursor);
      cursor += line.length + 1;
      return p;
    });
    let depth = 0;
    let buffer: string[] = [];
    let segStart = pos;
    for (const p of parsed) {
      if (p.depth !== depth) {
        if (buffer.length) {
          this.quoteBody(segStart, buffer.join('\n'));
          buffer = [];
        }
        while (depth < p.depth) {
          this.add('quote_open', [], pos);
          depth++;
        }
        while (depth > p.depth) {
          this.add('quote_close', [], pos);
          depth--;
        }
      }
      if (!buffer.length) segStart = p.offset;
      buffer.push(p.content);
    }
    if (buffer.length) this.quoteBody(segStart, buffer.join('\n'));
    while (depth > 0) {
      this.add('quote_close', [], pos + match.length);
      depth--;
    }
  }

  private quoteBody(segStart: number, body: string) {
    let calls = parseToCalls(body, this.config, ['header', 'gfm_header', 'gfm_quote'], this.pluginHandlers);
    if (calls.length && calls[0][0] === 'document_start') calls.shift();
    if (calls.length && calls[calls.length - 1][0] === 'document_end') calls.pop();
    calls = flattenQuote(calls);
    if (!calls.length) return;
    const outer = this.writer;
    const nest = new Nest(outer);
    this.writer = nest;
    for (const c of calls) this.add(c[0], c[1], segStart + c[2]);
    this.writer = nest.process();
  }

  finalize() {
    this.writer.finalise();
    if (this.status.section) {
      const last = this.calls[this.calls.length - 1];
      this.calls.push(['section_close', [], last[2]]);
    }
    this.calls = new Block(this.setup.plugins).process(this.calls);
    this.calls.unshift(['document_start', [], 0]);
    const last = this.calls[this.calls.length - 1];
    this.calls.push(['document_end', [], last[2]]);
  }
}

export function quoteLine(line: string, lineStart: number) {
  let depth = 0;
  let i = 0;
  while (i < line.length && line[i] === '>') {
    depth++;
    i++;
    if (i < line.length && line[i] === ' ') i++;
  }
  return { depth, content: line.slice(i), offset: lineStart + i, prefix: line.slice(0, i) };
}

function flattenQuote(calls: Call[]): Call[] {
  const stage: Call[] = calls.map((c) => (c[0] === 'p_open' || c[0] === 'p_close' ? ['linebreak', [], c[2]] : c));
  while (stage.length && stage[0][0] === 'linebreak') stage.shift();
  while (stage.length && stage[stage.length - 1][0] === 'linebreak') stage.pop();
  const out: Call[] = [];
  for (const c of stage) {
    if (c[0] === 'cdata' && c[1][0].includes('\n')) {
      c[1][0].split('\n').forEach((part: string, i: number) => {
        if (i > 0) out.push(['linebreak', [], c[2]]);
        if (part !== '') out.push(['cdata', [part], c[2]]);
      });
    } else out.push(c);
  }
  return out;
}

const setupCache = new Map<string, ModeSetup>();

export function getSetup(config: SyntaxConfig, exclude: string[] = []): ModeSetup {
  // The cache key relies on configs being long-lived objects per wiki.
  let perConfig = (config as any).__setups as Map<string, ModeSetup> | undefined;
  if (!perConfig) {
    perConfig = new Map();
    Object.defineProperty(config, '__setups', { value: perConfig, enumerable: false });
  }
  const key = exclude.join(',');
  let s = perConfig.get(key);
  if (!s) {
    s = buildLexer(config, exclude);
    perConfig.set(key, s);
  }
  void setupCache;
  return s;
}

/** Parse wiki text to DokuWiki instructions. */
export function parseToCalls(
  text: string,
  config: SyntaxConfig,
  exclude: string[] = [],
  pluginHandlers = new Map<string, PluginHandler>(),
): Call[] {
  const setup = getSetup(config, exclude);
  const handler = new Handler(setup, config, pluginHandlers);
  const doc = '\n' + text.replace(/\r\n/g, '\n') + '\n';
  setup.lexer.parse(doc, (mode, match, state, pos, original) => handler.token(mode, match, state, pos, original));
  handler.finalize();
  return handler.calls;
}
