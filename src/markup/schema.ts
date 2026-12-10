// ProseMirror schema for the editor. Node and mark attributes hold the raw
// source details recorded by doc.ts so serialize.ts can reproduce them.

import { Schema, type NodeSpec, type MarkSpec, type DOMOutputSpec } from 'prosemirror-model';
import { tableNodes } from 'prosemirror-tables';

const sep = { sep: { default: null } };

const tables = tableNodes({
  tableGroup: 'block',
  cellContent: 'inline*',
  cellAttributes: {
    align: {
      default: null,
      getFromDOM: (dom) => (dom as HTMLElement).style.textAlign || null,
      setDOMAttr: (value, attrs) => {
        if (value) attrs.class = `align-${value}`;
      },
    },
    pre: { default: null },
    post: { default: null },
    cdelims: { default: '' },
    spanRaw: { default: [] },
  },
});
tables.table.attrs = { ...sep };
tables.table_row.attrs = { tail: { default: '' }, end: { default: null } };

const nodes: Record<string, NodeSpec> = {
  doc: { content: 'block*', attrs: { trail: { default: '\n' }, crlf: { default: false } } },
  paragraph: {
    group: 'block',
    content: 'inline*',
    attrs: { ...sep },
    parseDOM: [{ tag: 'p' }],
    toDOM: () => ['p', 0],
  },
  heading: {
    group: 'block',
    content: 'text*',
    marks: '',
    defining: true,
    attrs: {
      ...sep,
      level: { default: 2 },
      lead: { default: '' },
      open: { default: null },
      pre: { default: ' ' },
      post: { default: ' ' },
      close: { default: null },
      trail: { default: '' },
    },
    parseDOM: [1, 2, 3, 4, 5].map((l) => ({ tag: `h${l}`, attrs: { level: l } })),
    toDOM: (n) => [`h${n.attrs.level}`, 0],
  },
  horizontal_rule: {
    group: 'block',
    attrs: { ...sep, raw: { default: '----' } },
    parseDOM: [{ tag: 'hr' }],
    toDOM: () => ['div', { class: 'kw-hr' }, ['hr']],
  },
  code_block: {
    group: 'block',
    content: 'text*',
    marks: '',
    code: true,
    defining: true,
    attrs: { ...sep, tag: { default: 'code' }, attrRaw: { default: null }, lang: { default: null }, file: { default: null } },
    parseDOM: [{ tag: 'pre', preserveWhitespace: 'full' }],
    toDOM: (n) => [
      'div',
      { class: `kw-code kw-code-${n.attrs.tag}`, 'data-lang': n.attrs.lang ?? '', 'data-file': n.attrs.file ?? '' },
      ['pre', ['code', 0]],
    ],
  },
  preformatted: {
    group: 'block',
    content: 'text*',
    marks: '',
    code: true,
    defining: true,
    attrs: { ...sep, prefixes: { default: [] } },
    toDOM: () => ['pre', { class: 'kw-pre' }, ['code', 0]],
  },
  list: {
    group: 'block',
    content: 'list_item+',
    attrs: { ...sep },
    toDOM: () => ['div', { class: 'kw-list' }, 0],
  },
  list_item: {
    content: 'inline*',
    defining: true,
    attrs: { indent: { default: '  ' }, bullet: { default: '*' }, pre: { default: ' ' } },
    toDOM: (n) => {
      const depth = (String(n.attrs.indent).replace(/\t/g, '  ').match(/  /g) ?? []).length;
      return ['div', { class: `kw-li kw-li-${n.attrs.bullet === '-' ? 'o' : 'u'}`, style: `--depth:${depth}` }, 0];
    },
  },
  blockquote: {
    group: 'block',
    content: 'quote_seg+',
    attrs: { ...sep },
    parseDOM: [{ tag: 'blockquote' }],
    toDOM: () => ['blockquote', { class: 'kw-quote' }, 0],
  },
  quote_seg: {
    content: 'inline*',
    attrs: { depth: { default: 1 }, prefixes: { default: [] } },
    toDOM: (n) => ['div', { class: 'kw-qs', style: `--depth:${n.attrs.depth}` }, 0],
  },
  raw_block: {
    group: 'block',
    atom: true,
    selectable: true,
    attrs: { ...sep, raw: { default: '' }, kind: { default: '' } },
    toDOM: (n) => ['div', { class: 'kw-raw-block', 'data-kind': n.attrs.kind }, ['pre', n.attrs.raw]],
  },
  ...tables,
  text: { group: 'inline' },
  soft_break: {
    group: 'inline',
    inline: true,
    attrs: { raw: { default: '\n' } },
    toDOM: () => ['span', { class: 'kw-sb' }, ' '],
  },
  hard_break: {
    group: 'inline',
    inline: true,
    selectable: false,
    attrs: { raw: { default: null } },
    parseDOM: [{ tag: 'br' }],
    toDOM: () => ['br'],
  },
  image: {
    group: 'inline',
    inline: true,
    atom: true,
    draggable: true,
    attrs: {
      raw: { default: null },
      src: { default: '' },
      title: { default: null },
      align: { default: null },
      width: { default: null },
      height: { default: null },
      linking: { default: 'details' },
      cache: { default: 'cache' },
    },
    toDOM: (n) => ['span', { class: 'kw-media', 'data-src': n.attrs.src, title: n.attrs.title ?? '' }],
  },
  footnote: {
    group: 'inline',
    inline: true,
    content: 'inline*',
    toDOM: () => ['span', { class: 'kw-fn' }, 0],
  },
  macro: {
    group: 'inline',
    inline: true,
    atom: true,
    attrs: { raw: { default: '' } },
    toDOM: (n) => ['span', { class: 'kw-chip kw-macro' }, n.attrs.raw],
  },
  plugin: {
    group: 'inline',
    inline: true,
    atom: true,
    attrs: { name: { default: '' }, raw: { default: '' } },
    toDOM: (n) => ['span', { class: 'kw-chip kw-plugin', 'data-plugin': n.attrs.name }, n.attrs.raw],
  },
  raw_inline: {
    group: 'inline',
    inline: true,
    atom: true,
    attrs: { raw: { default: '' } },
    toDOM: (n) => ['span', { class: 'kw-chip kw-raw' }, n.attrs.raw],
  },
};

const id = { id: { default: null } };
const simple = (tag: string): MarkSpec => ({ attrs: { ...id }, toDOM: (): DOMOutputSpec => [tag, 0] });

const marks: Record<string, MarkSpec> = {
  link: {
    attrs: { ...id, target: { default: null } },
    inclusive: false,
    toDOM: (m) => ['a', { class: 'kw-link', 'data-target': m.attrs.target ?? '' }, 0],
  },
  nowiki: {
    attrs: { ...id, style: { default: '%%' } },
    toDOM: () => ['span', { class: 'kw-nowiki' }, 0],
  },
  strong: { ...simple('strong'), parseDOM: [{ tag: 'strong' }, { tag: 'b' }] },
  emphasis: { ...simple('em'), parseDOM: [{ tag: 'em' }, { tag: 'i' }] },
  underline: { ...simple('u'), parseDOM: [{ tag: 'u' }] },
  deleted: { ...simple('del'), parseDOM: [{ tag: 'del' }, { tag: 's' }] },
  subscript: { ...simple('sub'), parseDOM: [{ tag: 'sub' }] },
  superscript: { ...simple('sup'), parseDOM: [{ tag: 'sup' }] },
  monospace: { ...simple('code'), parseDOM: [{ tag: 'code' }] },
};

export const schema = new Schema({ nodes, marks });
