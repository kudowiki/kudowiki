// WYSIWYG editor: ProseMirror over the lossless document model. The textarea
// stays the form field; visual edits are serialized back into it before
// mode switches and submits.

import { EditorState, Plugin, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import { EditorView, type NodeView } from 'prosemirror-view';
import { Node as PMNodeT, type MarkType, type NodeType } from 'prosemirror-model';
import { baseKeymap, chainCommands, exitCode, setBlockType, toggleMark } from 'prosemirror-commands';
import { history, redo, undo } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { columnResizing, tableEditing, goToNextCell, addRowAfter, addColumnAfter, deleteRow, deleteColumn } from 'prosemirror-tables';
import { inputRules, InputRule } from 'prosemirror-inputrules';
import { schema } from '../markup/schema.ts';
import { parseDoc, type PMNode } from '../markup/doc.ts';
import { serializeChecked } from '../markup/serialize.ts';
import type { SyntaxConfig } from '../markup/modes.ts';
import { nspagesSyntax } from '../plugins/nspages.ts';
import { infoSyntax } from '../plugins/info.ts';

interface SyntaxPayload {
  smileys: string[];
  entities: string[];
  acronyms: string[];
  schemes: string[];
  typography: number;
  camelcase: boolean;
  plugins: string[];
  base: string;
}

const PLUGINS = { nspages: nspagesSyntax, info: infoSyntax } as const;
const S = schema;
const M = S.marks;
const N = S.nodes;

function toConfig(p: SyntaxPayload): SyntaxConfig {
  return {
    smileys: p.smileys,
    entities: p.entities,
    acronyms: p.acronyms,
    schemes: p.schemes,
    typography: p.typography,
    camelcase: p.camelcase,
    plugins: p.plugins.map((n) => PLUGINS[n as keyof typeof PLUGINS]).filter(Boolean),
  };
}

function mediaUrl(base: string, src: string, width: unknown): string {
  if (/^(https?|ftp):\/\//i.test(src)) return src;
  const path = src.replace(/^:/, '').split(':').map(encodeURIComponent).join('/');
  return `${base}/_media/${path}${width ? `?w=${Number(width)}` : ''}`;
}

class ImageView implements NodeView {
  dom: HTMLElement;
  constructor(node: PMNodeT, base: string) {
    const src = String(node.attrs.src);
    const mime = /\.(png|jpe?g|gif|webp|svg)$/i.test(src.split('?')[0]);
    if (mime) {
      const img = document.createElement('img');
      img.src = mediaUrl(base, src.split('?')[0], node.attrs.width);
      img.alt = node.attrs.title ?? '';
      img.className = `kw-media${node.attrs.align ? ' media' + node.attrs.align : ''}`;
      if (node.attrs.width) img.width = Number(node.attrs.width);
      img.title = node.attrs.raw ?? src;
      this.dom = img;
    } else {
      const chip = document.createElement('span');
      chip.className = 'kw-chip kw-media-file';
      chip.textContent = node.attrs.title || src;
      chip.title = node.attrs.raw ?? src;
      this.dom = chip;
    }
  }
  stopEvent() {
    return false;
  }
}

/** Atom nodes holding source that has no visual form; double-click edits the source. */
function rawView(node: PMNodeT, view: EditorView, getPos: () => number | undefined, block: boolean): NodeView {
  const dom = document.createElement(block ? 'div' : 'span');
  dom.className = block ? 'kw-raw-block' : `kw-chip ${node.type.name === 'plugin' ? 'kw-plugin' : node.type.name === 'macro' ? 'kw-macro' : 'kw-raw'}`;
  if (block) {
    const pre = document.createElement('pre');
    pre.textContent = node.attrs.raw;
    dom.appendChild(pre);
    dom.title = 'Kept as written. Double-click to edit the markup.';
  } else {
    dom.textContent = node.attrs.raw;
    dom.title = 'Double-click to edit the markup';
  }
  dom.addEventListener('dblclick', (e) => {
    e.preventDefault();
    const next = window.prompt('Edit markup', node.attrs.raw);
    const pos = getPos();
    if (next === null || pos === undefined || next === node.attrs.raw) return;
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, raw: next }));
  });
  return { dom };
}

// --- commands ---

const cmdHeading = (level: number): Command => setBlockType(N.heading, { level, open: null, close: null });
const cmdParagraph: Command = setBlockType(N.paragraph);

function markActive(state: EditorState, type: MarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) return !!type.isInSet(state.storedMarks || $from.marks());
  return state.doc.rangeHasMark(from, to, type);
}

function blockActive(state: EditorState, type: NodeType, attrs: Record<string, unknown> = {}): boolean {
  const { $from } = state.selection;
  const node = $from.parent;
  if (node.type !== type) return false;
  return Object.entries(attrs).every(([k, v]) => node.attrs[k] === v);
}

/** Turn the current textblock into a flat list item, or back into a paragraph. */
function cmdList(bullet: '*' | '-'): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    const range = $from.blockRange($to);
    if (!range) return false;
    const parent = $from.node(-1);
    if (parent?.type === N.list) {
      const item = $from.parent;
      if (item.attrs.bullet === bullet) {
        // unwrap the list into paragraphs
        if (!dispatch) return true;
        const listPos = $from.before(-1);
        const list = parent;
        const paras: PMNodeT[] = [];
        list.forEach((li) => paras.push(N.paragraph.create(null, li.content)));
        dispatch(state.tr.replaceWith(listPos, listPos + list.nodeSize, paras).scrollIntoView());
        return true;
      }
      if (!dispatch) return true;
      dispatch(state.tr.setNodeMarkup($from.before(), undefined, { ...item.attrs, bullet }));
      return true;
    }
    if ($from.parent.type !== N.paragraph) return false;
    if (!dispatch) return true;
    const start = $from.before();
    const p = $from.parent;
    const li = N.list_item.create({ indent: '  ', bullet, pre: ' ' }, p.content);
    dispatch(state.tr.replaceWith(start, start + p.nodeSize, N.list.create(null, li)).scrollIntoView());
    return true;
  };
}

function indent(delta: number): Command {
  return (state, dispatch) => {
    const { $from } = state.selection;
    if ($from.parent.type !== N.list_item) return false;
    const cur = String($from.parent.attrs.indent).replace(/\t/g, '  ');
    const depth = Math.max(1, cur.length / 2 + delta);
    if (dispatch) dispatch(state.tr.setNodeMarkup($from.before(), undefined, { ...$from.parent.attrs, indent: '  '.repeat(depth) }));
    return true;
  };
}

/** Enter in a list item: split into a new item, or leave the list on an empty item. */
const listEnter: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== N.list_item) return false;
  if ($from.parent.content.size === 0) {
    if (!dispatch) return true;
    const listDepth = $from.depth - 1;
    const after = $from.after(listDepth);
    const tr = state.tr.delete($from.before(), $from.after());
    const insertAt = tr.mapping.map(after);
    tr.insert(insertAt, N.paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, insertAt + 1));
    dispatch(tr.scrollIntoView());
    return true;
  }
  if (dispatch) dispatch(state.tr.split($from.pos, 1, [{ type: N.list_item, attrs: { ...$from.parent.attrs } }]).scrollIntoView());
  return true;
};

const insertHardBreak: Command = chainCommands(exitCode, (state, dispatch) => {
  if (dispatch) dispatch(state.tr.replaceSelectionWith(N.hard_break.create()).scrollIntoView());
  return true;
});

function cmdLink(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const { from, to, empty } = state.selection;
  const existing = state.doc.rangeHasMark(from, to, M.link);
  if (!dispatch) return true;
  if (existing && !empty) {
    dispatch(state.tr.removeMark(from, to, M.link));
    return true;
  }
  const target = window.prompt('Link to a page (ns:page) or URL');
  if (!target) return true;
  if (empty) {
    const text = S.text(target, [M.link.create({ target: null })]);
    dispatch(state.tr.replaceSelectionWith(text, false));
  } else {
    const label = state.doc.textBetween(from, to);
    dispatch(state.tr.addMark(from, to, M.link.create({ target: label === target ? null : target })));
  }
  return true;
}

const insertTable: Command = (state, dispatch) => {
  if (!dispatch) return true;
  const cell = (header: boolean) => (header ? N.table_header : N.table_cell).create({ pre: ' ', post: ' ' });
  const row = (header: boolean) => N.table_row.create(null, [cell(header), cell(header), cell(header)]);
  const table = N.table.create(null, [row(true), row(false), row(false)]);
  dispatch(state.tr.replaceSelectionWith(table).scrollIntoView());
  return true;
};

const insertCode: Command = (state, dispatch) => {
  if (!dispatch) return true;
  const node = N.code_block.create({ tag: 'code' });
  dispatch(state.tr.replaceSelectionWith(node).scrollIntoView());
  return true;
};

const insertRule: Command = (state, dispatch) => {
  if (dispatch) dispatch(state.tr.replaceSelectionWith(N.horizontal_rule.create()).scrollIntoView());
  return true;
};

// --- toolbar ---

interface Tool {
  label: string;
  title: string;
  run: Command;
  active?: (s: EditorState) => boolean;
  className?: string;
}

function buildToolbar(view: EditorView, groups: Tool[][]): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'pm-toolbar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Formatting');
  const buttons: [HTMLButtonElement, Tool][] = [];
  for (const g of groups) {
    const group = document.createElement('div');
    group.className = 'pm-group';
    for (const t of g) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pm-btn' + (t.className ? ' ' + t.className : '');
      b.innerHTML = t.label;
      b.title = t.title;
      b.setAttribute('aria-label', t.title);
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => {
        t.run(view.state, view.dispatch, view);
        view.focus();
      });
      group.appendChild(b);
      buttons.push([b, t]);
    }
    bar.appendChild(group);
  }
  const update = () => {
    for (const [b, t] of buttons) {
      const enabled = t.run(view.state, undefined, view);
      b.disabled = !enabled;
      const on = t.active?.(view.state) ?? false;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', String(on));
    }
  };
  (bar as any)._update = update;
  update();
  return bar;
}

// --- mount ---

async function mount() {
  const form = document.querySelector<HTMLFormElement>('[data-editor-form]');
  const host = document.getElementById('editor');
  const textarea = form?.querySelector<HTMLTextAreaElement>('textarea[name=wikitext]');
  if (!form || !host || !textarea) return;
  const base = document.documentElement.dataset.base ?? '';
  let payload: SyntaxPayload;
  try {
    payload = await (await fetch(`${base}/api/syntax`)).json();
  } catch {
    return; // source mode keeps working
  }
  const config = toConfig(payload);
  const fromText = (text: string) => PMNodeT.fromJSON(S, parseDoc(text, config) as any);
  let doc: PMNodeT;
  try {
    doc = host.dataset.doc ? PMNodeT.fromJSON(S, JSON.parse(host.dataset.doc)) : fromText(textarea.value);
  } catch (e) {
    console.error('kudowiki: cannot load document into the visual editor', e);
    return;
  }
  const original = textarea.value;
  let dirty = false;

  const rules = inputRules({
    rules: [
      new InputRule(/^(\*|-)\s$/, (state, match, start, end) => {
        const $s = state.doc.resolve(start);
        if ($s.parent.type !== N.paragraph) return null;
        const tr = state.tr.delete(start, end);
        const pos = tr.mapping.map($s.before());
        const p = tr.doc.nodeAt(pos)!;
        tr.replaceWith(pos, pos + p.nodeSize, N.list.create(null, N.list_item.create({ bullet: match[1] === '-' ? '-' : '*' }, p.content)));
        return tr.setSelection(TextSelection.create(tr.doc, pos + 2));
      }),
    ],
  });

  const updateBar = new Plugin({
    view: () => ({
      update: (v) => (toolbar as any)?._update?.(v.state),
    }),
  });

  const keys = keymap({
    'Mod-z': undo,
    'Shift-Mod-z': redo,
    'Mod-y': redo,
    'Mod-b': toggleMark(M.strong),
    'Mod-i': toggleMark(M.emphasis),
    'Mod-u': toggleMark(M.underline),
    'Mod-`': toggleMark(M.monospace),
    'Mod-k': cmdLink,
    'Mod-Alt-0': cmdParagraph,
    'Mod-Alt-1': cmdHeading(1),
    'Mod-Alt-2': cmdHeading(2),
    'Mod-Alt-3': cmdHeading(3),
    'Shift-Enter': insertHardBreak,
    Enter: listEnter,
    Tab: chainCommands(goToNextCell(1), indent(1)),
    'Shift-Tab': chainCommands(goToNextCell(-1), indent(-1)),
  });

  let toolbar: HTMLElement | null = null;
  const view = new EditorView(host, {
    state: EditorState.create({
      doc,
      plugins: [rules, keys, keymap(baseKeymap), history(), dropCursor(), gapCursor(), columnResizing(), tableEditing(), updateBar],
    }),
    nodeViews: {
      image: (node) => new ImageView(node, base),
      raw_block: (node, v, getPos) => rawView(node, v, getPos, true),
      raw_inline: (node, v, getPos) => rawView(node, v, getPos, false),
      plugin: (node, v, getPos) => rawView(node, v, getPos, false),
      macro: (node, v, getPos) => rawView(node, v, getPos, false),
    },
    dispatchTransaction(tr) {
      view.updateState(view.state.apply(tr));
      if (tr.docChanged) dirty = true;
    },
    attributes: { class: 'wiki pm-wiki', spellcheck: 'true' },
  });

  const mk = (label: string, title: string, run: Command, active?: (s: EditorState) => boolean, className?: string): Tool => ({ label, title, run, active, className });
  toolbar = buildToolbar(view, [
    [
      mk('P', 'Paragraph (Ctrl+Alt+0)', cmdParagraph, (s) => blockActive(s, N.paragraph), 'pm-text'),
      mk('H1', 'Heading 1 (Ctrl+Alt+1)', cmdHeading(1), (s) => blockActive(s, N.heading, { level: 1 }), 'pm-text'),
      mk('H2', 'Heading 2 (Ctrl+Alt+2)', cmdHeading(2), (s) => blockActive(s, N.heading, { level: 2 }), 'pm-text'),
      mk('H3', 'Heading 3 (Ctrl+Alt+3)', cmdHeading(3), (s) => blockActive(s, N.heading, { level: 3 }), 'pm-text'),
    ],
    [
      mk('<b>B</b>', 'Bold (Ctrl+B)', toggleMark(M.strong), (s) => markActive(s, M.strong)),
      mk('<i>I</i>', 'Italic (Ctrl+I)', toggleMark(M.emphasis), (s) => markActive(s, M.emphasis)),
      mk('<u>U</u>', 'Underline (Ctrl+U)', toggleMark(M.underline), (s) => markActive(s, M.underline)),
      mk('<s>S</s>', 'Strikethrough', toggleMark(M.deleted), (s) => markActive(s, M.deleted)),
      mk('<code>{}</code>', 'Monospace (Ctrl+`)', toggleMark(M.monospace), (s) => markActive(s, M.monospace)),
      mk('x<sub>2</sub>', 'Subscript', toggleMark(M.subscript), (s) => markActive(s, M.subscript)),
      mk('x<sup>2</sup>', 'Superscript', toggleMark(M.superscript), (s) => markActive(s, M.superscript)),
    ],
    [
      mk('Link', 'Link (Ctrl+K)', cmdLink, (s) => markActive(s, M.link), 'pm-text'),
      mk('&bull; List', 'Bulleted list', cmdList('*'), (s) => blockActive(s, N.list_item, { bullet: '*' }), 'pm-text'),
      mk('1. List', 'Numbered list', cmdList('-'), (s) => blockActive(s, N.list_item, { bullet: '-' }), 'pm-text'),
    ],
    [
      mk('Table', 'Insert table', insertTable, undefined, 'pm-text'),
      mk('+Row', 'Add row below', addRowAfter, undefined, 'pm-text'),
      mk('+Col', 'Add column right', addColumnAfter, undefined, 'pm-text'),
      mk('&minus;Row', 'Delete row', deleteRow, undefined, 'pm-text'),
      mk('&minus;Col', 'Delete column', deleteColumn, undefined, 'pm-text'),
    ],
    [mk('Code', 'Insert code block', insertCode, undefined, 'pm-text'), mk('&mdash;', 'Horizontal rule', insertRule, undefined, 'pm-text')],
    [mk('&#x21b6;', 'Undo (Ctrl+Z)', undo), mk('&#x21b7;', 'Redo (Ctrl+Shift+Z)', redo)],
  ]);
  host.parentElement!.insertBefore(toolbar, host);

  /** Visual -> textarea. Untouched documents keep their exact source. */
  const syncToText = () => {
    if (!dirty) return;
    textarea.value = serializeChecked(view.state.doc.toJSON() as PMNode, config);
  };
  const syncFromText = () => {
    const next = fromText(textarea.value);
    view.updateState(EditorState.create({ doc: next, plugins: view.state.plugins }));
    dirty = false;
    (toolbar as any)._update?.(view.state);
  };

  form.addEventListener('kudowiki:editor-mode', (e) => {
    const mode = (e as CustomEvent).detail?.mode;
    if (mode === 'source') syncToText();
    else if (mode === 'visual') syncFromText();
  });
  form.addEventListener('submit', () => {
    if (form.dataset.mode === 'visual') syncToText();
  });
  form.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault();
      if (form.dataset.mode === 'visual') syncToText();
      form.querySelector<HTMLButtonElement>('[data-save]')?.click();
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (form.dataset.submitting) return;
    if ((form.dataset.mode === 'visual' && dirty) || (form.dataset.mode !== 'visual' && textarea.value !== original)) e.preventDefault();
  });
  form.addEventListener('submit', () => (form.dataset.submitting = '1'));

  (window as any).kudowikiEditor = { view, syncToText, syncFromText };
  document.dispatchEvent(new CustomEvent('kudowiki:editor-ready'));
}

void mount();
