// Rendering for <nspages ns -options>: the options the c3lingo wiki uses
// (-tree, -r, -subns, -pagesInNs, -exclude, -h1, -sortId, -textNs, -textPages,
// -nopages, -simpleList) with the plugin's markup classes.

import type { XhtmlRenderer } from '../render/xhtml.ts';

export interface PageLister {
  /** All page ids below ns (recursive), '' for the root. */
  pagesUnder(ns: string): string[];
  title(id: string): string | null;
  start: string;
}

interface Opts {
  ns: string;
  tree: boolean;
  subns: boolean;
  nopages: boolean;
  pagesInNs: boolean;
  h1: boolean;
  sortId: boolean;
  reverse: boolean;
  maxDepth: number;
  excludeSelf: boolean;
  excludedPages: string[];
  excludedNS: string[];
  textNS: string;
  textPages: string;
}

export function parseNspages(match: string, currentNS: string): Opts {
  let m = match.slice(8, -1) + ' ';
  const flag = (re: string) => {
    const r = new RegExp(`\\s-${re}(?=\\s)`, 'i');
    if (!r.test(m)) return false;
    m = m.replace(new RegExp(`\\s-${re}(?=\\s)`, 'gi'), ' ');
    return true;
  };
  const str = (name: string): string | null => {
    const r = new RegExp(`\\s-${name}\\s*=\\s*"([^"]*)"`, 'i');
    const x = r.exec(m);
    if (x) {
      m = m.replace(x[0], ' ');
      return x[1];
    }
    if (flag(name)) return '';
    return null;
  };
  const o: Opts = {
    ns: '',
    tree: flag('tree'),
    subns: flag('subns'),
    nopages: flag('nopages'),
    pagesInNs: flag('pagesinns'),
    h1: flag('h1') || flag('title'),
    sortId: flag('sort(By)?Id'),
    reverse: flag('reverse'),
    maxDepth: 1,
    excludeSelf: false,
    excludedPages: [],
    excludedNS: [],
    textNS: '',
    textPages: '',
  };
  const r = /\s-r(?:ecurse)?(?:\s*=\s*"?(\d+)"?)?(?=\s)/i.exec(m);
  if (r) {
    o.maxDepth = r[1] ? Number(r[1]) : 0;
    m = m.replace(r[0], ' ');
  }
  o.textNS = str('textNS') ?? 'Subnamespaces:';
  o.textPages = str('textPages') ?? 'Pages in this namespace:';
  const ex = /\s-exclude(?:\s*:\s*\[([^\]]*)\]|\s*:\s*(\S+))?(?=\s)/gi;
  let e: RegExpExecArray | null;
  while ((e = ex.exec(m))) {
    const items = (e[1] ?? e[2] ?? '').split(/\s+/).filter(Boolean);
    if (!items.length) o.excludeSelf = true;
    for (const it of items) (it.endsWith(':') ? o.excludedNS : o.excludedPages).push(it.replace(/:$/, ''));
  }
  m = m.replace(ex, ' ');
  m = m.replace(/\s-\S+/g, ' ').trim().toLowerCase();
  if (m === '' || m === '.') o.ns = currentNS;
  else if (m.startsWith('.')) o.ns = [currentNS, m.replace(/^\.:?/, '')].filter(Boolean).join(':');
  else o.ns = m.replace(/^:/, '');
  o.ns = o.ns.replace(/:+$/, '');
  return o;
}

interface Node {
  id: string; // namespace id, '' for root
  pages: string[];
  children: Map<string, Node>;
}

export function renderNspages(r: XhtmlRenderer, match: string, lister: PageLister) {
  const cur = r.id.includes(':') ? r.id.slice(0, r.id.lastIndexOf(':')) : '';
  const o = parseNspages(match, cur);
  const prefix = o.ns ? o.ns + ':' : '';
  const nsDepth = (id: string) => id.slice(prefix.length).split(':').length - 1;
  let ids = lister.pagesUnder(o.ns).filter((id) => {
    if (o.maxDepth && nsDepth(id) >= o.maxDepth) return false;
    if (o.excludeSelf && id === r.id) return false;
    const local = id.slice(prefix.length);
    if (o.excludedPages.some((x) => x === local || x === id)) return false;
    if (o.excludedNS.some((x) => local.startsWith(x + ':'))) return false;
    return true;
  });
  const label = (id: string) => (o.h1 ? lister.title(id) : null) ?? id.split(':').pop()!;
  const sortKey = (id: string) => (o.sortId ? id.split(':').pop()! : label(id)).toLowerCase();
  const cmp = (a: string, b: string) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0) * (o.reverse ? -1 : 1);
  ids = ids.sort(cmp);

  r.doc += '<div class="plugin_nspages">';
  const link = (id: string, lvl: number, node = false) => {
    r.listitem_open(lvl, node);
    r.listcontent_open();
    r.internallink(':' + id, label(id));
    r.listcontent_close();
  };

  const header = (text: string, items: string[], type: 'page' | 'subns') => {
    if (text) r.doc += `<p class="catpageheadline">${escapeText(text)}</p>`;
    if (!items.length) {
      r.p_open();
      r.cdata(type === 'page' ? 'No pages in this namespace.' : 'No subnamespaces.');
      r.p_close();
    }
    return items.length > 0;
  };
  const printTree = (items: string[]) => {
    const root: Node = { id: o.ns, pages: [], children: new Map() };
    for (const id of items) {
      let n = root;
      const parts = id.slice(prefix.length).split(':');
      for (let i = 0; i < parts.length - 1; i++) {
        const nid = prefix + parts.slice(0, i + 1).join(':');
        if (!n.children.has(nid)) n.children.set(nid, { id: nid, pages: [], children: new Map() });
        n = n.children.get(nid)!;
      }
      n.pages.push(id);
    }
    const nsPage = (n: Node) => [n.id + ':' + lister.start, n.id + ':' + n.id.split(':').pop()].find((p) => n.pages.includes(p)) ?? null;
    const print = (n: Node, lvl: number) => {
      const self = lvl === 0 ? null : nsPage(n);
      const entries: { key: string; page?: string; node?: Node }[] = [
        ...[...n.children.values()].map((c) => ({ key: sortKey(nsPage(c) ?? c.id), node: c })),
        ...n.pages.filter((p) => p !== self).map((p) => ({ key: sortKey(p), page: p })),
      ];
      entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) * (o.reverse ? -1 : 1));
      r.listu_open();
      for (const it of entries) {
        if (it.page) {
          link(it.page, lvl + 1);
          r.listitem_close();
          continue;
        }
        const c = it.node!;
        const cs = nsPage(c);
        r.listitem_open(lvl + 1, true);
        if (cs) {
          r.listcontent_open();
          r.internallink(':' + cs, label(cs));
          r.listcontent_close();
        } else r.doc += `<div>${escapeText(c.id)}:</div>`;
        if (c.children.size || c.pages.some((p) => p !== cs)) print(c, lvl + 1);
        r.listitem_close();
      }
      r.listu_close();
    };
    print(root, 0);
  };
  const printList = (items: string[], ns: boolean) => {
    r.listu_open();
    for (const p of items) {
      if (ns) {
        r.listitem_open(1, true);
        r.listcontent_open();
        r.internallink(':' + p + ':', p.split(':').pop()!);
        r.listcontent_close();
      } else link(p, 1);
      r.listitem_close();
    }
    r.listu_close();
  };
  const subs = [...new Set(ids.filter((id) => nsDepth(id) > 0).map((id) => prefix + id.slice(prefix.length).split(':')[0]))].sort();
  const pages = o.tree || o.maxDepth !== 1 ? ids : ids.filter((id) => nsDepth(id) === 0);
  if (o.subns && o.pagesInNs) {
    if (header(o.textNS, ids, 'subns')) o.tree ? printTree(ids) : printList(pages, false);
  } else {
    if (o.subns && header(o.textNS, subs, 'subns')) printList(subs, true);
    if (!o.nopages && header(o.textPages, pages, 'page')) o.tree ? printTree(pages) : printList(pages, false);
  }
  r.doc += '<div class="catpageeofidx"></div></div>';
}

function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
