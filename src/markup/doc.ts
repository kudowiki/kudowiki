// Lossless document model: DokuWiki markup -> ProseMirror-compatible JSON.
//
// The lexer tiles the whole input with tokens, so every character of the
// source ends up in exactly one place of the tree: in text, in a node's raw
// attributes (separators, indents, delimiters, cell padding) or in an opaque
// raw node for constructs the editor does not model. serialize.ts turns the
// tree back into markup; for an unmodified tree that is byte-identical.
//
// Structure decisions mirror DokuWiki's Block/List/Table rewriters so the
// editor shows the same paragraphs, lists and tables DokuWiki renders.

import { ENTER, EXIT, MATCHED, SPECIAL, UNMATCHED } from './lexer.ts';
import { getSetup, parseCodeAttributes, parseMedia, quoteLine, phpTrim, type PluginHandler } from './handler.ts';
import type { SyntaxConfig } from './modes.ts';

export interface PMMark {
  type: string;
  attrs?: Record<string, any>;
}

export interface PMNode {
  type: string;
  attrs?: Record<string, any>;
  content?: PMNode[];
  text?: string;
  marks?: PMMark[];
}

interface Tok {
  kind: 'tok';
  mode: string;
  orig: string;
  state: number;
  text: string;
  pos: number;
}

interface Group {
  kind: 'group';
  mode: string;
  orig: string;
  open: Tok;
  children: Item[];
  close: Tok | null;
}

type Item = Tok | Group;

export const FORMATTING: Record<string, [string, string]> = {
  strong: ['**', '**'],
  emphasis: ['//', '//'],
  underline: ['__', '__'],
  monospace: ["''", "''"],
  subscript: ['<sub>', '</sub>'],
  superscript: ['<sup>', '</sup>'],
  deleted: ['<del>', '</del>'],
};

const BLOCK_GROUPS = new Set(['listblock', 'table', 'preformatted', 'code', 'file']);
const BLOCK_SPECIALS = new Set(['header', 'gfm_hr', 'gfm_quote', 'rss']);
const TEXT_SPECIALS = new Set([
  'smiley', 'acronym', 'entity', 'multiplyentity', 'quotes', 'camelcaselink', 'externallink', 'emaillink',
  'windowssharelink', 'filelink',
]);

function raw(item: Item): string {
  if (item.kind === 'tok') return item.text;
  let s = item.open.text;
  for (const c of item.children) s += raw(c);
  if (item.close) s += item.close.text;
  return s;
}

function rawOf(items: Item[]): string {
  let s = '';
  for (const i of items) s += raw(i);
  return s;
}

/** Tokenize and nest tokens into groups (one per ENTER/EXIT pair). */
function tokenTree(text: string, config: SyntaxConfig, exclude: string[] = []): Item[] {
  const setup = getSetup(config, exclude);
  const root: Group = { kind: 'group', mode: 'base', orig: 'base', open: null as any, children: [], close: null };
  const stack: Group[] = [root];
  const res = setup.lexer.parse(text, (mode, match, state, pos, orig) => {
    const tok: Tok = { kind: 'tok', mode, orig, state, text: match, pos };
    const top = stack[stack.length - 1];
    if (state === ENTER) {
      const g: Group = { kind: 'group', mode, orig, open: tok, children: [], close: null };
      top.children.push(g);
      stack.push(g);
    } else if (state === EXIT) {
      top.close = tok;
      stack.pop();
    } else {
      top.children.push(tok);
    }
  });
  if (!res.ok) {
    // DokuWiki stops lexing here; the rest of the page is not rendered.
    root.children.push({ kind: 'tok', mode: 'base', orig: 'base', state: -1, text: text.slice(res.offset), pos: res.offset });
  }
  // Unclosed groups (lexer stopped early) keep their tokens; raw() still covers them.
  return root.children;
}

function isBlockItem(item: Item, config: SyntaxConfig): boolean {
  if (item.kind === 'group') return BLOCK_GROUPS.has(item.mode);
  if (item.state === -1) return true;
  if (item.state !== SPECIAL) return false;
  if (BLOCK_SPECIALS.has(item.mode)) return true;
  if (item.mode.startsWith('plugin_')) {
    const p = config.plugins.find((x) => `plugin_${x.name}` === item.mode);
    return p ? p.ptype !== 'normal' : false;
  }
  return false;
}

/** Whether DokuWiki emits an instruction for this item (Block counts calls). */
function producesCall(item: Item): boolean {
  if (item.kind === 'tok') return item.text !== '';
  if (item.mode === 'unformatted' || item.mode === 'code' || item.mode === 'file') {
    return item.children.some((c) => c.kind === 'tok' && c.state === UNMATCHED && c.text !== '');
  }
  return true;
}

function isEol(item: Item | undefined): boolean {
  return !!item && item.kind === 'tok' && item.mode === 'eol';
}

class Builder {
  config: SyntaxConfig;
  nextId = 1;

  constructor(config: SyntaxConfig) {
    this.config = config;
  }

  // ---------- blocks ----------

  /** Build top-level blocks. Returns blocks and the trailing separator. */
  blocks(items: Item[]): { blocks: PMNode[]; trail: string } {
    const out: PMNode[] = [];
    let sep = '';
    let para: Item[] = [];
    let paraSep = '';
    const isWsText = (it: Item) => it.kind === 'tok' && it.state === UNMATCHED && phpTrim(it.text) === '';

    const flushPara = () => {
      if (!para.length) return;
      // Soft breaks at the end move to the separator (DokuWiki trims them).
      let end = para.length;
      while (end > 0 && isEol(para[end - 1])) end--;
      const tail = rawOf(para.slice(end));
      const body = para.slice(0, end);
      para = [];
      const meaningful = body.some((it) => producesCall(it) && !isWsText(it) && !isEol(it));
      if (!meaningful) {
        // DokuWiki drops paragraphs without content; keep their source in the separator.
        sep = paraSep + rawOf(body) + tail;
        return;
      }
      let lead = '';
      const first = body[0];
      if (first.kind === 'tok' && first.state === UNMATCHED) {
        lead = /^[ \t]*/.exec(first.text)![0];
        if (lead) body[0] = { ...first, text: first.text.slice(lead.length), pos: first.pos + lead.length };
      }
      out.push({ type: 'paragraph', attrs: { sep: paraSep + lead }, content: this.inline(body, []) });
      sep = tail;
    };

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (isBlockItem(it, this.config)) {
        flushPara();
        const res = this.block(it, sep);
        for (const b of res.blocks) out.push(b);
        sep = res.after;
        continue;
      }
      if (isEol(it)) {
        if (!para.length) {
          sep += raw(it);
          continue;
        }
        // paragraph break if the next call-producing item is also an eol
        let j = i + 1;
        while (j < items.length && !producesCall(items[j])) j++;
        if (isEol(items[j])) {
          flushPara();
          sep += raw(it);
          continue;
        }
        para.push(it);
        continue;
      }
      if (!para.length) {
        // inert items and whitespace before a paragraph belong to the separator
        if (!producesCall(it) || isWsText(it)) {
          sep += raw(it);
          continue;
        }
        paraSep = sep;
        sep = '';
      }
      para.push(it);
    }
    flushPara();
    return { blocks: out, trail: sep };
  }

  /** Build a block from a block-level item. sep is the source before it. */
  block(it: Item, sep: string): { blocks: PMNode[]; after: string } {
    if (it.kind === 'tok') {
      if (it.state === -1) return { blocks: [rawBlock(sep, it.text, 'unparsed')], after: '' };
      switch (it.mode) {
        case 'header':
          return { blocks: [heading(sep, it.text)], after: '' };
        case 'gfm_hr': {
          // token is \n----
          return { blocks: [{ type: 'horizontal_rule', attrs: { sep: sep + '\n', raw: it.text.slice(1) } }], after: '' };
        }
        case 'gfm_quote':
          return this.quote(it.text, sep);
        case 'rss':
          return { blocks: [rawBlock(sep, it.text, 'rss')], after: '' };
        default:
          // block plugin
          return { blocks: [rawBlock(sep, it.text, it.mode)], after: '' };
      }
    }
    switch (it.mode) {
      case 'code':
      case 'file':
        return this.code(it, sep);
      case 'preformatted':
        return this.preformatted(it, sep);
      case 'listblock':
        return this.list(it, sep);
      case 'table':
        return this.table(it, sep);
    }
    return { blocks: [rawBlock(sep, raw(it), it.mode)], after: '' };
  }

  code(g: Group, sep: string): { blocks: PMNode[]; after: string } {
    const body = g.children.length === 1 && g.children[0].kind === 'tok' ? g.children[0].text : null;
    const gt = body === null ? -1 : body.indexOf('>');
    if (!g.close || body === null || gt < 0) return { blocks: [rawBlock(sep, raw(g), g.mode)], after: '' };
    const attrRaw = body.slice(0, gt);
    const content = body.slice(gt + 1);
    const [lang, file] = parseCodeAttributes(attrRaw);
    return {
      blocks: [{
        type: 'code_block',
        attrs: { sep, tag: g.mode, attrRaw, lang, file },
        content: content ? [{ type: 'text', text: content }] : [],
      }],
      after: '',
    };
  }

  preformatted(g: Group, sep: string): { blocks: PMNode[]; after: string } {
    // open: \n + prefix; MATCHED: \n + prefix; UNMATCHED: line content
    const prefixes = [g.open.text.slice(1)];
    const lines = [''];
    for (const c of g.children) {
      if (c.kind !== 'tok') return { blocks: [rawBlock(sep, raw(g), 'preformatted')], after: '' };
      if (c.state === MATCHED) {
        prefixes.push(c.text.slice(1));
        lines.push('');
      } else lines[lines.length - 1] += c.text;
    }
    const after = g.close ? g.close.text : '';
    const text = lines.join('\n');
    if (phpTrim(text) === '') {
      // DokuWiki renders nothing for whitespace-only preformatted text
      return { blocks: [], after: sep + raw(g) };
    }
    return {
      blocks: [{
        type: 'preformatted',
        attrs: { sep: sep + '\n', prefixes },
        content: text ? [{ type: 'text', text }] : [],
      }],
      after,
    };
  }

  list(g: Group, sep: string): { blocks: PMNode[]; after: string } {
    // open: [ \t]*\n + indent + bullet; MATCHED: \n + indent + bullet; EXIT: \n
    const fail = () => ({ blocks: [rawBlock(sep, raw(g), 'listblock')], after: '' });
    if (!g.close) return fail();
    const nl = g.open.text.indexOf('\n');
    const listSep = sep + g.open.text.slice(0, nl + 1);
    const markers = [g.open.text.slice(nl + 1)];
    const contents: Item[][] = [[]];
    for (const c of g.children) {
      if (c.kind === 'tok' && c.state === MATCHED) {
        markers.push(c.text.slice(1));
        contents.push([]);
      } else contents[contents.length - 1].push(c);
    }
    const items: PMNode[] = [];
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      const body = contents[i];
      if (body.some((x) => isBlockItem(x, this.config))) return fail();
      let pre = '';
      const first = body[0];
      if (first && first.kind === 'tok' && first.state === UNMATCHED) {
        pre = /^[ \t]*/.exec(first.text)![0];
        if (pre) {
          const rest = first.text.slice(pre.length);
          if (rest) body[0] = { ...first, text: rest };
          else body.shift();
        }
      }
      items.push({
        type: 'list_item',
        attrs: { indent: m.slice(0, -1), bullet: m.slice(-1), pre },
        content: this.inline(body, []),
      });
    }
    return { blocks: [{ type: 'list', attrs: { sep: listSep }, content: items }], after: g.close.text };
  }

  table(g: Group, sep: string): { blocks: PMNode[]; after: string } {
    const fail = () => ({ blocks: [rawBlock(sep, raw(g), 'table')], after: '' });
    if (!g.close) return fail();
    const t = this.tableModel(g, sep);
    return t ? { blocks: [t], after: g.close.text } : fail();
  }

  /** Parse a table group into rows/cells. Returns null when it cannot be modelled. */
  tableModel(g: Group, sep: string): PMNode | null {
    const nl = g.open.text.indexOf('\n');
    const tableSep = sep + g.open.text.slice(0, nl + 1);
    interface RawCell { delim: string; items: Item[] }
    interface RawRow { delim: string; cells: RawCell[]; tail: Item[]; end: string }
    const rows: { start: string; segs: { delim: string; items: Item[] }[] }[] = [];
    let cur = { start: g.open.text.slice(nl + 1), segs: [{ delim: g.open.text.slice(nl + 1), items: [] as Item[] }] };
    rows.push(cur);
    for (const c of g.children) {
      if (c.kind === 'tok' && c.state === MATCHED && (c.text === '\n|' || c.text === '\n^')) {
        cur = { start: c.text.slice(1), segs: [{ delim: c.text.slice(1), items: [] }] };
        rows.push(cur);
      } else if (c.kind === 'tok' && c.state === MATCHED && (c.text === '|' || c.text === '^')) {
        cur.segs.push({ delim: c.text, items: [] });
      } else {
        if (isBlockItem(c, this.config)) return null;
        cur.segs[cur.segs.length - 1].items.push(c);
      }
    }
    // Each segment is opened by its delimiter; the last segment is the row tail
    // (DokuWiki discards it), its delimiter ends the row.
    const parsed: RawRow[] = rows.map((r) => {
      const last = r.segs[r.segs.length - 1];
      return { delim: r.start, cells: r.segs.slice(0, -1), tail: last.items, end: last.delim };
    });
    if (parsed.some((r) => r.cells.length === 0)) return null;
    // Rows whose tail has content: that content is invisible in DokuWiki; keep it raw.
    const pmRows: PMNode[] = [];
    // grid of cell refs for rowspan resolution: rows x raw cell index
    const grid: (PMNode | 'rowspan' | 'merged' | null)[][] = [];
    for (let r = 0; r < parsed.length; r++) {
      const row = parsed[r];
      const cells: PMNode[] = [];
      const gridRow: (PMNode | 'rowspan' | 'merged' | null)[] = [];
      let lastCell: PMNode | null = null;
      for (let ci = 0; ci < row.cells.length; ci++) {
        const rc = row.cells[ci];
        if (rc.items.length === 0 && lastCell) {
          // empty cell: colspan of the previous real cell
          lastCell.attrs!.colspan++;
          lastCell.attrs!.cdelims += rc.delim;
          gridRow.push('merged');
          continue;
        }
        if (rc.items.length === 0) return null;
        const items = [...rc.items];
        const first = items[0];
        if (first.kind === 'tok' && first.state === MATCHED && first.text.includes(':::') && items.length === 1) {
          // rowspan placeholder: find the spanning cell above in the same raw column
          let found: PMNode | null = null;
          for (let up = r - 1; up >= 0; up--) {
            const g2 = grid[up]?.[ci];
            if (g2 === 'rowspan') continue;
            if (g2 && g2 !== 'merged') found = g2;
            break;
          }
          if (!found || found.attrs!.colspan !== 1) return null;
          found.attrs!.rowspan++;
          found.attrs!.spanRaw.push({ delim: rc.delim, raw: first.text });
          gridRow.push('rowspan');
          lastCell = null;
          continue;
        }
        let pre = '';
        let post = '';
        if (first.kind === 'tok' && first.state === MATCHED && /^[\t ]+$/.test(first.text)) {
          pre = first.text;
          items.shift();
        }
        const lastIt = items[items.length - 1];
        if (lastIt && lastIt.kind === 'tok' && lastIt.state === MATCHED && /^[\t ]+$/.test(lastIt.text)) {
          post = lastIt.text;
          items.pop();
        }
        if (items.some((x) => x.kind === 'tok' && x.state === MATCHED && x.text.includes(':::'))) return null;
        const cell: PMNode = {
          type: rc.delim === '^' ? 'table_header' : 'table_cell',
          attrs: {
            colspan: 1,
            rowspan: 1,
            colwidth: null,
            align: cellAlign(pre, post, items.length === 0),
            pre,
            post,
            cdelims: '',
            spanRaw: [] as { delim: string; raw: string }[],
          },
          content: this.inline(items, []),
        };
        cells.push(cell);
        gridRow.push(cell);
        lastCell = cell;
      }
      grid.push(gridRow);
      pmRows.push({ type: 'table_row', attrs: { tail: rawOf(row.tail), end: row.end }, content: cells });
    }
    // Rows that consist only of rowspan placeholders cannot be represented.
    if (pmRows.some((r) => !r.content!.length)) return null;
    // DokuWiki only lets ::: span into a row if the column above was a cell in
    // the same raw position; header-row edge cases are left to the raw fallback
    // by checking our grid against simple rectangular expectations.
    if (!rectangular(pmRows)) return null;
    return { type: 'table', attrs: { sep: tableSep }, content: pmRows };
  }

  quote(text: string, sep: string): { blocks: PMNode[]; after: string } {
    let lead = '';
    let body = text;
    if (body.startsWith('\n')) {
      lead = '\n';
      body = body.slice(1);
    }
    const lines = body.split('\n').map((l) => quoteLine(l, 0));
    const segs: PMNode[] = [];
    let i = 0;
    while (i < lines.length) {
      const depth = lines[i].depth;
      const run: typeof lines = [];
      while (i < lines.length && lines[i].depth === depth) run.push(lines[i++]);
      const content = run.map((l) => l.content).join('\n');
      const inline = this.quoteBody(content);
      if (inline === null) return { blocks: [rawBlock(sep, text, 'quote')], after: '' };
      segs.push({ type: 'quote_seg', attrs: { depth, prefixes: run.map((l) => l.prefix) }, content: inline });
    }
    return { blocks: [{ type: 'blockquote', attrs: { sep: sep + lead }, content: segs }], after: '' };
  }

  /** Inline content of a quote segment, parsed like DokuWiki's quote sub-parser. */
  quoteBody(body: string): PMNode[] | null {
    if (body === '') return [];
    const items = tokenTree('\n' + body + '\n', this.config, ['header', 'gfm_header', 'gfm_quote']);
    // strip the padding newlines DokuWiki adds around the body
    const flat = stripPadding(items);
    if (!flat) return null;
    if (flat.some((x) => isBlockItem(x, this.config))) return null;
    return this.inline(flat, []);
  }

  // ---------- inline ----------

  inline(items: Item[], marks: PMMark[]): PMNode[] {
    const out: PMNode[] = [];
    const push = (n: PMNode) => {
      if (marks.length) n.marks = n.marks ? [...marks, ...n.marks] : marks;
      out.push(n);
    };
    const text = (s: string, extra: PMMark[] = []) => {
      const parts = s.split('\n');
      parts.forEach((p, i) => {
        if (i > 0) push(withMarks({ type: 'soft_break', attrs: { raw: '\n' } }, extra));
        if (p) push(withMarks({ type: 'text', text: p }, extra));
      });
    };
    for (const it of items) {
      if (it.kind === 'tok') {
        if (it.state === UNMATCHED || TEXT_SPECIALS.has(it.mode) || (it.state === MATCHED && it.mode === 'table')) {
          text(it.text);
          continue;
        }
        if (it.mode === 'eol') {
          push({ type: 'soft_break', attrs: { raw: it.text } });
          continue;
        }
        if (it.mode === 'linebreak') {
          push({ type: 'hard_break', attrs: { raw: it.text } });
          continue;
        }
        if (it.mode === 'notoc' || it.mode === 'nocache') {
          push({ type: 'macro', attrs: { raw: it.text } });
          continue;
        }
        if (it.mode === 'internallink') {
          for (const n of this.link(it.text)) push(n);
          continue;
        }
        if (it.mode === 'media') {
          push(image(it.text.slice(2, -2)));
          continue;
        }
        if (it.mode.startsWith('plugin_')) {
          push({ type: 'plugin', attrs: { name: it.mode.slice(7), raw: it.text } });
          continue;
        }
        push(rawInline(it.text));
        continue;
      }
      // groups
      const fmt = FORMATTING[it.mode];
      if (fmt) {
        if (!it.close || containsMode(it.children, it.mode) || !it.children.length) {
          push(rawInline(raw(it)));
          continue;
        }
        const mark: PMMark = { type: it.mode, attrs: { id: this.nextId++ } };
        for (const n of this.inline(it.children, [...marks, mark])) out.push(n);
        continue;
      }
      if (it.mode === 'footnote') {
        if (!it.close || !it.children.length || it.children.some((x) => isBlockItem(x, this.config))) {
          push(rawInline(raw(it)));
          continue;
        }
        push({ type: 'footnote', content: this.inline(it.children, []) });
        continue;
      }
      if (it.mode === 'unformatted') {
        const inner = rawOf(it.children);
        if (!it.close || inner === '' || it.children.some((c) => c.kind !== 'tok')) {
          push(rawInline(raw(it)));
          continue;
        }
        text(inner, [{ type: 'nowiki', attrs: { id: this.nextId++, style: it.orig === 'unformattedalt' ? '%%' : 'tag' } }]);
        continue;
      }
      push(rawInline(raw(it)));
    }
    return out;

    function withMarks(n: PMNode, extra: PMMark[]): PMNode {
      if (extra.length) n.marks = extra;
      return n;
    }
  }

  link(tokText: string): PMNode[] {
    const inner = tokText.slice(2, -2);
    const bar = inner.indexOf('|');
    const target = bar < 0 ? inner : inner.slice(0, bar);
    const title = bar < 0 ? null : inner.slice(bar + 1);
    const id = this.nextId++;
    if (title === null) {
      if (target === '') return [rawInline(tokText)];
      const mark: PMMark = { type: 'link', attrs: { id, target: null } };
      return splitText(target, [mark]);
    }
    if (/^\{\{[^}]+\}\}$/.test(title)) {
      const img = image(title.slice(2, -2));
      img.marks = [{ type: 'link', attrs: { id, target } }];
      return [img];
    }
    if (title === '' || /^\{\{[^}]+\}\}\n$/.test(title)) return [rawInline(tokText)];
    return splitText(title, [{ type: 'link', attrs: { id, target } }]);
  }
}

function splitText(s: string, marks: PMMark[]): PMNode[] {
  const out: PMNode[] = [];
  s.split('\n').forEach((p, i) => {
    if (i > 0) out.push({ type: 'soft_break', attrs: { raw: '\n' }, marks });
    if (p) out.push({ type: 'text', text: p, marks });
  });
  return out;
}

function containsMode(items: Item[], mode: string): boolean {
  for (const it of items) {
    if (it.kind === 'group' && (it.mode === mode || containsMode(it.children, mode))) return true;
  }
  return false;
}

/** Remove the leading and trailing padding newline from a sub-parse token list. */
function stripPadding(items: Item[]): Item[] | null {
  const out = [...items];
  const first = out[0];
  if (!first || first.kind !== 'tok' || !first.text.startsWith('\n')) return null;
  if (first.text === '\n') out.shift();
  else if (first.state === UNMATCHED || first.mode === 'eol') out[0] = { ...first, text: first.text.slice(1) };
  else return null;
  const last = out[out.length - 1];
  if (!last || last.kind !== 'tok' || !last.text.endsWith('\n')) return null;
  if (last.text === '\n') out.pop();
  else if (last.state === UNMATCHED || last.mode === 'eol') {
    // an eol like "  \n" carries the last line's trailing whitespace
    out[out.length - 1] = { ...last, mode: 'base', orig: 'base', state: UNMATCHED, text: last.text.slice(0, -1) };
  } else return null;
  return out;
}

export function cellAlign(pre: string, post: string, empty: boolean): string | null {
  // mirrors TableRewriter::finalize table_align handling
  const isAlign = (ws: string) => ws !== '' && ws !== ' ' && (/\t/.test(ws) || / {2,}/.test(ws));
  if (empty) return isAlign(pre) ? 'left' : null;
  const l = isAlign(pre);
  const r = isAlign(post);
  if (l && r) return 'center';
  if (l) return 'right';
  if (r) return 'left';
  return null;
}

function rectangular(rows: PMNode[]): boolean {
  // Every grid slot covered at most once (prosemirror-tables requirement).
  const taken: Set<string> = new Set();
  for (let r = 0; r < rows.length; r++) {
    let c = 0;
    for (const cell of rows[r].content!) {
      while (taken.has(`${r},${c}`)) c++;
      for (let dr = 0; dr < cell.attrs!.rowspan; dr++) {
        for (let dc = 0; dc < cell.attrs!.colspan; dc++) {
          const k = `${r + dr},${c + dc}`;
          if (taken.has(k)) return false;
          taken.add(k);
        }
      }
      c += cell.attrs!.colspan;
    }
  }
  return true;
}

export function heading(sep: string, text: string): PMNode {
  const p = splitHeading(text);
  return {
    type: 'heading',
    attrs: { sep, level: p.level, lead: p.lead, open: p.open, pre: p.pre, post: p.post, close: p.close, trail: p.trail },
    content: p.title ? [{ type: 'text', text: p.title }] : [],
  };
}

export function splitHeading(text: string) {
  const lead = /^[ \t]*/.exec(text)![0];
  let rest = text.slice(lead.length);
  const trail = /[ \t]*$/.exec(rest)![0];
  rest = rest.slice(0, rest.length - trail.length);
  const open = /^=*/.exec(rest)![0];
  rest = rest.slice(open.length);
  const close = /=*$/.exec(rest)![0];
  rest = rest.slice(0, rest.length - close.length);
  const pre = /^[ \t\n\r\0\x0B]*/.exec(rest)![0];
  rest = rest.slice(pre.length);
  const post = /[ \t\n\r\0\x0B]*$/.exec(rest)![0];
  const title = rest.slice(0, rest.length - post.length);
  return { lead, open, pre, title, post, close, trail, level: Math.max(1, 7 - open.length) };
}

export function image(inner: string): PMNode {
  const p = parseMedia(`{{${inner}}}`);
  return {
    type: 'image',
    attrs: { raw: inner, src: p.src, title: p.title, align: p.align, width: p.width, height: p.height, linking: p.linking, cache: p.cache },
  };
}

export function rawInline(text: string): PMNode {
  return { type: 'raw_inline', attrs: { raw: text } };
}

export function rawBlock(sep: string, text: string, kind: string): PMNode {
  return { type: 'raw_block', attrs: { sep, raw: text, kind } };
}

/** Parse DokuWiki markup into the editor document. */
export function parseDoc(text: string, config: SyntaxConfig): PMNode {
  const b = new Builder(config);
  // DokuWiki parses with \r\n normalized. Only normalize when every line
  // break is \r\n, so it can be restored exactly.
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const crlf = crlfCount > 0 && crlfCount === (text.match(/\n/g) ?? []).length;
  const items = tokenTree('\n' + (crlf ? text.replace(/\r\n/g, '\n') : text) + '\n', config);
  const { blocks, trail } = b.blocks(items);
  return { type: 'doc', attrs: { trail, crlf }, content: blocks };
}

export type { PluginHandler };
