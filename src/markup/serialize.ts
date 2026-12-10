// Editor document (ProseMirror JSON) -> DokuWiki markup.
//
// Nodes carry the raw source pieces recorded by doc.ts; serializing an
// unmodified document reproduces the source byte for byte. Edited parts are
// written in canonical form. serializeChecked() re-parses the result and
// repairs blocks where typed text would turn into markup.

import { parseCodeAttributes, parseMedia, quoteLine } from './handler.ts';
import { cellAlign, FORMATTING, parseDoc, splitHeading, type PMMark, type PMNode } from './doc.ts';
import type { SyntaxConfig } from './modes.ts';

const RANK = ['link', 'nowiki', 'strong', 'emphasis', 'underline', 'deleted', 'subscript', 'superscript', 'monospace'];

function markKey(m: PMMark): string {
  const id = m.attrs?.id;
  if (id != null) return `${m.type}:${id}`;
  if (m.type === 'link') return `link:new:${m.attrs?.target ?? ''}`;
  if (m.type === 'nowiki') return `nowiki:new:${m.attrs?.style ?? '%%'}`;
  return `${m.type}:new`;
}

interface Unit {
  kind: 'node' | 'link' | 'nowiki';
  node?: PMNode;
  nodes?: PMNode[];
  mark?: PMMark;
  marks: PMMark[];
}

export interface SerializeOptions {
  /** text nodes (by identity) to escape with %% */
  escape?: Set<PMNode>;
}

export function serializeInline(nodes: PMNode[], opts: SerializeOptions = {}): string {
  // 1. collapse link and nowiki runs into single units
  const units: Unit[] = [];
  let i = 0;
  while (i < nodes.length) {
    const n = nodes[i];
    const atom = n.marks?.find((m) => m.type === 'link') ?? n.marks?.find((m) => m.type === 'nowiki');
    if (atom) {
      const key = markKey(atom);
      let j = i + 1;
      while (j < nodes.length && nodes[j].marks?.some((m) => markKey(m) === key)) j++;
      const group = nodes.slice(i, j);
      const others = (n.marks ?? []).filter(
        (m) => m.type !== 'link' && m.type !== 'nowiki' && group.every((g) => g.marks?.some((x) => markKey(x) === markKey(m))),
      );
      units.push({ kind: atom.type as 'link' | 'nowiki', nodes: group, mark: atom, marks: others });
      i = j;
    } else {
      units.push({ kind: 'node', node: n, marks: (n.marks ?? []).filter((m) => m.type !== 'link' && m.type !== 'nowiki') });
      i++;
    }
  }

  // 2. formatting spans
  interface Span { key: string; mark: PMMark; start: number; end: number }
  const spans: Span[] = [];
  const open = new Map<string, Span>();
  for (let u = 0; u <= units.length; u++) {
    const keys = new Map<string, PMMark>();
    if (u < units.length) for (const m of units[u].marks) if (FORMATTING[m.type]) keys.set(markKey(m), m);
    for (const [k, s] of open) {
      if (!keys.has(k)) {
        s.end = u;
        spans.push(s);
        open.delete(k);
      }
    }
    for (const [k, m] of keys) if (!open.has(k)) open.set(k, { key: k, mark: m, start: u, end: -1 });
  }
  const idOf = (s: Span) => (s.mark.attrs?.id ?? Number.MAX_SAFE_INTEGER) as number;
  spans.sort((a, b) => a.start - b.start || b.end - a.end || idOf(a) - idOf(b) || RANK.indexOf(a.mark.type) - RANK.indexOf(b.mark.type));

  // 3. emit
  let out = '';
  const stack: Span[] = [];
  let si = 0;
  for (let u = 0; u <= units.length; u++) {
    if (stack.some((s) => s.end === u)) {
      const reopen: Span[] = [];
      while (stack.some((s) => s.end === u)) {
        const s = stack.pop()!;
        out += FORMATTING[s.mark.type][1];
        if (s.end !== u) reopen.push(s);
      }
      for (const s of reopen.reverse()) {
        out += FORMATTING[s.mark.type][0];
        stack.push(s);
      }
    }
    if (u === units.length) break;
    while (si < spans.length && spans[si].start === u) {
      const s = spans[si++];
      out += FORMATTING[s.mark.type][0];
      stack.push(s);
    }
    out += emitUnit(units[u], opts);
  }
  return out;
}

function plain(nodes: PMNode[]): string {
  let s = '';
  for (const n of nodes) {
    if (n.type === 'text') s += n.text;
    else if (n.type === 'image') s += `{{${imageRaw(n.attrs!)}}}`;
    else if (n.type === 'soft_break') s += n.attrs?.raw ?? '\n';
    else if (n.type === 'hard_break') s += n.attrs?.raw ?? '\\\\ ';
    else if (n.attrs?.raw != null) s += n.attrs.raw;
  }
  return s;
}

function emitUnit(u: Unit, opts: SerializeOptions): string {
  if (u.kind === 'link') {
    const target = u.mark!.attrs?.target;
    return target == null ? `[[${plain(u.nodes!)}]]` : `[[${target}|${plain(u.nodes!)}]]`;
  }
  if (u.kind === 'nowiki') {
    const text = plain(u.nodes!);
    return u.mark!.attrs?.style === 'tag' || text.includes('%%') ? `<nowiki>${text}</nowiki>` : `%%${text}%%`;
  }
  const n = u.node!;
  switch (n.type) {
    case 'text':
      if (opts.escape?.has(n)) return escapeText(n.text!);
      return n.text!;
    case 'soft_break':
      return n.attrs?.raw ?? '\n';
    case 'hard_break':
      return n.attrs?.raw ?? '\\\\ ';
    case 'image':
      return `{{${imageRaw(n.attrs!)}}}`;
    case 'footnote':
      return `((${serializeInline(n.content ?? [], opts)}))`;
    default:
      return n.attrs?.raw ?? '';
  }
}

function escapeText(t: string): string {
  if (!t.includes('%%')) return `%%${t}%%`;
  if (!t.includes('</nowiki>')) return `<nowiki>${t}</nowiki>`;
  return t;
}

export function imageRaw(a: Record<string, any>): string {
  if (a.raw != null) {
    const p = parseMedia(`{{${a.raw}}}`);
    if (p.src === a.src && p.title === a.title && p.align === a.align && p.width === a.width && p.height === a.height &&
      p.linking === a.linking && p.cache === a.cache) {
      return a.raw;
    }
  }
  const params: string[] = [];
  if (a.width) params.push(a.height ? `${a.width}x${a.height}` : String(a.width));
  if (a.linking && a.linking !== 'details') params.push(a.linking);
  if (a.cache && a.cache !== 'cache') params.push(a.cache);
  let body = String(a.src ?? '') + (params.length ? `?${params.join('&')}` : '');
  if (a.align === 'right') body = ` ${body}`;
  else if (a.align === 'left') body = `${body} `;
  else if (a.align === 'center') body = ` ${body} `;
  if (a.title != null) body += `|${a.title}`;
  return body;
}

// ---------- blocks ----------

function textOf(n: PMNode): string {
  return (n.content ?? []).map((c) => c.text ?? '').join('');
}

function serializeHeading(n: PMNode): string {
  const a = n.attrs!;
  const title = textOf(n);
  const open = a.open ?? '';
  if (open && Math.max(1, 7 - open.length) === a.level) {
    return `${a.lead ?? ''}${open}${a.pre ?? ' '}${title}${a.post ?? ' '}${a.close ?? open}${a.trail ?? ''}`;
  }
  const eq = '='.repeat(Math.max(2, 7 - a.level));
  return `${a.lead ?? ''}${eq}${a.pre || ' '}${title}${a.post || ' '}${eq}${a.trail ?? ''}`;
}

function serializeCode(n: PMNode): string {
  const a = n.attrs!;
  const tag = a.tag ?? 'code';
  let attr = a.attrRaw;
  if (attr == null || (() => {
    const [lang, file] = parseCodeAttributes(attr);
    return lang !== (a.lang === 'html' ? 'html4strict' : a.lang ?? null) || file !== (a.file ?? null);
  })()) {
    attr = a.lang ? ` ${a.lang}` : a.file ? ' -' : '';
    if (a.file) attr += ` ${a.file}`;
  }
  return `<${tag}${attr}>${textOf(n)}</${tag}>`;
}

function serializePre(n: PMNode): string {
  const prefixes: string[] = n.attrs?.prefixes ?? [];
  return textOf(n)
    .split('\n')
    .map((l, i) => (prefixes[i] ?? '  ') + l)
    .join('\n');
}

export function listDepth(indent: string): number {
  return (indent.replace(/\t/g, '  ').match(/  /g) ?? []).length + 1;
}

function serializeList(n: PMNode, opts: SerializeOptions): string {
  return (n.content ?? [])
    .map((item) => {
      const a = item.attrs ?? {};
      const indent = a.indent ?? '  ';
      return `${indent}${a.bullet ?? '*'}${a.pre ?? ' '}${serializeInline(item.content ?? [], opts)}`;
    })
    .join('\n');
}

const PAD: Record<string, [string, string]> = {
  left: [' ', '  '],
  right: ['  ', ' '],
  center: ['  ', '  '],
};

function serializeTable(n: PMNode, opts: SerializeOptions): string {
  const rows = n.content ?? [];
  // slots covered by rowspans from above: "r,c" -> [spanning cell, index of covered row]
  const covered = new Map<string, [PMNode, number]>();
  const lines: string[] = [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    let line = '';
    let c = 0;
    let lastDelim = '|';
    const cells = row.content ?? [];
    let ci = 0;
    for (;;) {
      const cov = covered.get(`${r},${c}`);
      if (cov) {
        const [cell, k] = cov;
        const sr = cell.attrs?.spanRaw?.[k] ?? { delim: cell.type === 'table_header' ? '^' : '|', raw: ' ::: ' };
        line += sr.delim + sr.raw;
        lastDelim = sr.delim;
        c++;
        continue;
      }
      if (ci >= cells.length) break;
      const cell = cells[ci++];
      const a = cell.attrs ?? {};
      const delim = cell.type === 'table_header' ? '^' : '|';
      let pre = a.pre ?? ' ';
      let post = a.post ?? ' ';
      const content = serializeInline(cell.content ?? [], opts);
      if (a.pre == null || cellAlign(pre, post, content === '') !== (a.align ?? null)) {
        [pre, post] = PAD[a.align] ?? [' ', ' '];
      }
      line += delim + pre + content + post;
      const colspan = a.colspan ?? 1;
      const cdelims: string = a.cdelims ?? '';
      for (let k = 1; k < colspan; k++) line += cdelims[k - 1] ?? delim;
      lastDelim = colspan > 1 ? (cdelims[colspan - 2] ?? delim) : delim;
      const rowspan = a.rowspan ?? 1;
      for (let k = 1; k < rowspan; k++) {
        for (let dc = 0; dc < colspan; dc++) covered.set(`${r + k},${c + dc}`, [cell, k - 1]);
      }
      c += colspan;
    }
    line += (row.attrs?.end ?? lastDelim) + (row.attrs?.tail ?? '');
    lines.push(line);
  }
  return lines.join('\n');
}

function serializeQuote(n: PMNode, opts: SerializeOptions): string {
  return (n.content ?? [])
    .map((seg) => {
      const depth = seg.attrs?.depth ?? 1;
      const prefixes: string[] = seg.attrs?.prefixes ?? [];
      const def = '>'.repeat(depth) + ' ';
      return serializeInline(seg.content ?? [], opts)
        .split('\n')
        .map((l, i) => {
          const p = prefixes[i];
          return (p != null && quoteLine(p, 0).depth === depth && quoteLine(p, 0).prefix === p ? p : def) + l;
        })
        .join('\n');
    })
    .join('\n');
}

export function serializeBlock(n: PMNode, opts: SerializeOptions = {}): string {
  switch (n.type) {
    case 'paragraph':
      return serializeInline(n.content ?? [], opts);
    case 'heading':
      return serializeHeading(n);
    case 'horizontal_rule':
      return n.attrs?.raw ?? '----';
    case 'code_block':
      return serializeCode(n);
    case 'preformatted':
      return serializePre(n);
    case 'list':
      return serializeList(n, opts);
    case 'table':
      return serializeTable(n, opts);
    case 'blockquote':
      return serializeQuote(n, opts);
    default:
      return n.attrs?.raw ?? '';
  }
}

const LINE_START = new Set(['heading', 'list', 'table', 'blockquote', 'preformatted', 'horizontal_rule']);
const EXIT_NEWLINE = new Set(['list', 'table']);
// adjacent blocks of these types merge unless a line separates them
const MERGING = new Set(['list', 'table', 'blockquote', 'preformatted']);

/**
 * The separator before block i, replaced by a default when it would change
 * the structure. acc is the output so far, text the block's own markup.
 */
function separator(blocks: PMNode[], i: number, acc: string, text: string): string {
  const cur = blocks[i];
  const prev = blocks[i - 1];
  const sep: string | null | undefined = cur.attrs?.sep;
  const def = i === 0 ? '\n' : '\n\n';
  if (sep == null) return def;
  if (i === 0 && !(sep + text).startsWith('\n')) return def;
  if (LINE_START.has(cur.type) && !(acc + sep).endsWith('\n')) return def;
  if (prev) {
    if (EXIT_NEWLINE.has(prev.type) && !sep.startsWith('\n')) return def;
    if (prev.type === 'paragraph' && cur.type === 'paragraph' && !/\n[ \t]*\n/.test(sep)) return def;
    if (prev.type === cur.type && MERGING.has(cur.type) && (sep.match(/\n/g) ?? []).length < 2) return def;
  }
  return sep;
}

export function serializeDoc(doc: PMNode, opts: SerializeOptions = {}): string {
  const blocks = doc.content ?? [];
  let out = '';
  for (let i = 0; i < blocks.length; i++) {
    const text = serializeBlock(blocks[i], opts);
    out += separator(blocks, i, out, text) + text;
  }
  out += doc.attrs?.trail ?? '\n';
  if (out.startsWith('\n')) out = out.slice(1);
  if (out.endsWith('\n')) out = out.slice(0, -1);
  if (doc.attrs?.crlf) out = out.replace(/\n/g, '\r\n');
  return out;
}

// ---------- semantic comparison and repair ----------

function markSem(m: PMMark): string {
  if (m.type === 'link') return `link(${m.attrs?.target ?? ''})`;
  return m.type;
}

/** Semantic normal form used to compare documents, ignoring raw source details. */
export function normalize(n: PMNode): any {
  const a = n.attrs ?? {};
  const kids = n.content ? mergeText(n.content.map(normalize)) : undefined;
  switch (n.type) {
    case 'text':
      return { t: 'text', text: n.text, m: (n.marks ?? []).map(markSem).sort().join(',') };
    case 'heading':
      return { t: 'heading', level: a.level, c: kids };
    case 'code_block':
      return { t: 'code', tag: a.tag ?? 'code', lang: a.lang ?? null, file: a.file ?? null, c: kids };
    case 'list_item':
      return { t: 'li', depth: listDepth(a.indent ?? '  '), bullet: a.bullet ?? '*', c: kids };
    case 'table_cell':
    case 'table_header':
      return { t: n.type, cs: a.colspan ?? 1, rs: a.rowspan ?? 1, al: a.align ?? null, c: kids };
    case 'image':
      return { t: 'image', src: a.src, title: a.title ?? null, align: a.align ?? null, w: a.width ?? null, h: a.height ?? null, l: a.linking, ca: a.cache, m: (n.marks ?? []).map(markSem).sort().join(',') };
    case 'quote_seg':
      return { t: 'qs', depth: a.depth ?? 1, c: kids };
    case 'soft_break':
    case 'hard_break':
    case 'footnote':
      return { t: n.type, m: (n.marks ?? []).map(markSem).sort().join(','), c: kids };
    case 'raw_block':
    case 'raw_inline':
    case 'macro':
    case 'plugin':
      return { t: n.type, raw: a.raw };
    default:
      return { t: n.type, c: kids };
  }
}

function mergeText(list: any[]): any[] {
  const out: any[] = [];
  for (const x of list) {
    const last = out[out.length - 1];
    if (last && last.t === 'text' && x.t === 'text' && last.m === x.m) last.text += x.text;
    else out.push(x.t === 'text' ? { ...x } : x);
  }
  return out;
}

function semEqual(a: PMNode, b: PMNode): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function collectText(n: PMNode, out: PMNode[]) {
  if (n.type === 'text') out.push(n);
  for (const c of n.content ?? []) collectText(c, out);
}

const STRUCTURAL = /\*\*|\/\/|__|''|<\/?(?:sub|sup|del|nowiki|code|file)|%%|\[\[|\]\]|\{\{|\}\}|\(\(|\)\)|\\\\|~~|<nspages|^[ \t]*[=|^>]|^[ \t]*-{4}|[|^]|:::|^\s{2}/m;

/** Move whitespace at the edges of new formatting spans outside the mark. */
function trimMarkEdges(nodes: PMNode[]): PMNode[] {
  const out: PMNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.type !== 'text' || !n.marks?.some((m) => FORMATTING[m.type])) {
      out.push(n.content ? { ...n, content: trimMarkEdges(n.content) } : n);
      continue;
    }
    const fm = n.marks.filter((m) => FORMATTING[m.type]);
    const prev = nodes[i - 1];
    const next = nodes[i + 1];
    const startsSpan = fm.some((m) => !prev?.marks?.some((x) => markKey(x) === markKey(m)));
    const endsSpan = fm.some((m) => !next?.marks?.some((x) => markKey(x) === markKey(m)));
    let text = n.text!;
    let lead = '';
    let tail = '';
    if (startsSpan) {
      lead = /^[ \t]*/.exec(text)![0];
      text = text.slice(lead.length);
    }
    if (endsSpan) {
      tail = /[ \t]*$/.exec(text)![0];
      text = text.slice(0, text.length - tail.length);
    }
    const bare = n.marks.filter((m) => !FORMATTING[m.type]);
    if (lead) out.push({ type: 'text', text: lead, ...(bare.length ? { marks: bare } : {}) });
    if (text) out.push({ ...n, text });
    if (tail) out.push({ type: 'text', text: tail, ...(bare.length ? { marks: bare } : {}) });
  }
  return out;
}

function repairBlock(block: PMNode, config: SyntaxConfig): { block: PMNode; escape: Set<PMNode> } {
  const fits = (b: PMNode, escape: Set<PMNode>) => {
    const reparsed = parseDoc(serializeBlock(b, { escape }), config).content ?? [];
    return reparsed.length === 1 && semEqual(reparsed[0], b);
  };
  if (fits(block, new Set())) return { block, escape: new Set() };
  let b = block;
  if (b.content && b.type !== 'code_block' && b.type !== 'preformatted' && b.type !== 'heading') {
    b = { ...b, content: trimMarkEdges(b.content) };
    if (fits(b, new Set())) return { block: b, escape: new Set() };
  }
  const texts: PMNode[] = [];
  collectText(b, texts);
  const structural = new Set(texts.filter((t) => STRUCTURAL.test(t.text!)));
  if (fits(b, structural)) return { block: b, escape: structural };
  const all = new Set(texts.filter((t) => /[^\p{L}\p{N} ]/u.test(t.text!)));
  return { block: b, escape: all };
}

/**
 * Serialize, then verify by re-parsing. Blocks that would not come back the
 * same (typed markup characters, whitespace at mark edges) are repaired.
 */
export function serializeChecked(doc: PMNode, config: SyntaxConfig): string {
  const first = serializeDoc(doc);
  if (semEqual(parseDoc(first, config), doc)) return first;
  const escape = new Set<PMNode>();
  const blocks = (doc.content ?? []).map((b) => {
    if (b.type === 'raw_block' || b.type === 'code_block' || b.type === 'preformatted' || b.type === 'horizontal_rule') return b;
    const r = repairBlock(b, config);
    for (const t of r.escape) escape.add(t);
    return r.block;
  });
  return serializeDoc({ ...doc, content: blocks }, { escape });
}

export { semEqual };
export { splitHeading };
