// move plugin: rename pages and rewrite the links pointing at them. Ported from
// lib/plugins/move (helper/op.php, helper/handler.php, helper/file.php). Pending
// rewrites DokuWiki recorded in the plugin_move metadata are honored on read.

import { existsSync, readdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getSetup, parseMedia, sexplode } from '../markup/handler.ts';
import type { SyntaxConfig } from '../markup/modes.ts';
import { cleanID, encodeFN, getNS, noNS, type IdConfig } from '../wiki/ids.ts';
import { mkdirP } from '../wiki/io.ts';
import type { PageStore, Author } from '../wiki/pages.ts';
import { PhpArray, type PhpValue } from '../php/serialize.ts';

export const SYMBOL = '↷';
export const MOVE_LANG = {
  renamed: 'Page name changed from %s to %s',
  moved: 'Page moved from %s to %s',
  move_rename: 'Page moved and renamed from %s to %s',
  linkchange: 'Links adapted because of a move operation',
};

type Move = [string, string];

interface Ctx {
  id: string;
  ns: string;
  origID: string;
  pageMoves: Move[];
  mediaMoves: Move[];
  conf: Record<string, any>;
  idConf: IdConfig;
  exists: (id: string) => boolean;
}

const EMAIL = /[0-9a-zA-Z!#$%&'*+/=?^_`{|}~-]+(?:\.[0-9a-zA-Z!#$%&'*+/=?^_`{|}~-]+)*@(?:[0-9a-zA-Z][0-9a-zA-Z-]*\.)+(?:[a-zA-Z]{2,63}|xn--[a-zA-Z0-9]+)/;

const ns = (id: string) => String(getNS(id) || '');

/** Resolver::resolveId() without existence checks (MoveResolver) */
function resolveRel(id: string, context: string, idConf: IdConfig): string {
  if (idConf.useslash) id = id.replace(/\//g, ':');
  id = id.replace(/;/g, ':');
  const ctxNS = ns(context);
  if (id !== '') {
    if (id[0] === '~') id = context + ':' + id.slice(1);
    if (id[0] === '.') id = ctxNS + ':' + id.replace(/^((\.+:)*)(\.+)(?=[^:.])/, '$1$3:');
    if (context !== '' && !id.includes(':')) id = ctxNS + ':' + id;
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

/** PageResolver / MediaResolver relative to the page's new id */
function resolveFull(id: string, c: Ctx, type: 'page' | 'media'): string {
  if (type === 'media') return cleanID(resolveRel(id, c.id, c.idConf), c.idConf);
  let hash = '';
  if (id.includes('#')) [id, hash] = sexplode('#', id, 2, '');
  if (id === '') id = c.id;
  else {
    id = resolveRel(id, c.id, c.idConf);
    if (id.endsWith(':')) {
      const start = c.conf.start || 'start';
      const tries = [id + start, id + noNS(cleanID(id, c.idConf)), id.slice(0, -1)];
      id = tries.find((t) => c.exists(t)) ?? id + start;
    }
  }
  id = cleanID(id, c.idConf);
  return hash ? `${id}#${cleanID(hash, c.idConf)}` : id;
}

function resolveMoves(old: string, type: 'page' | 'media', c: Ctx): string {
  old = resolveRel(old, c.origID, c.idConf);
  if (type === 'page' && (old.endsWith(':') || old === '')) old += c.conf.start || 'start';
  old = cleanID(old, c.idConf);
  for (const [from, to] of type === 'page' ? c.pageMoves : c.mediaMoves) if (from === old) old = to;
  return old;
}

function nsStartCheck(relold: string, n: string, type: string, c: Ctx): string {
  const start = c.conf.start || 'start';
  if (type === 'page' && relold.endsWith(':')) {
    if (n === start) n = '.:';
    else if (n.endsWith(':' + start)) n = n.slice(0, -start.length);
  }
  return n;
}

function relativeLink(relold: string, n: string, type: 'page' | 'media', c: Ctx): string {
  if (resolveFull(relold, c, type) === n) return relold;
  if (c.idConf.useslash) relold = relold.replace(/\//g, ':');
  const wasrel = !relold.includes(':') || relold[0] === '.';
  if (!wasrel) {
    if (c.ns && !ns(n)) n = ':' + n;
    return nsStartCheck(relold, n, type, c);
  }
  const self = c.ns.split(':');
  const goal = ns(n).split(':');
  const min = Math.min(self.length, goal.length);
  let common = 0;
  while (common < min && self[common] === goal[common]) common++;
  const ups = Math.max(self.length - common, 0);
  const remainder = goal.slice(common);
  let rel = Array(ups).fill('..:').join(':');
  if (remainder.length) rel += remainder.join(':') + ':';
  rel += noNS(n);
  rel = rel.replace(/^:+|:+$/g, '').replaceAll('::', ':');
  if (rel[0] !== '.' && c.ns && ns(rel)) rel = '.' + rel;
  rel = nsStartCheck(relold, rel, type, c);
  if (rel.length > n.length) {
    rel = n;
    if (c.ns && !ns(n)) rel = ':' + rel;
    rel = nsStartCheck(relold, rel, type, c);
  }
  return rel;
}

function rewriteMedia(match: string, c: Ctx): string {
  const p = parseMedia(match);
  if (p.type !== 'internalmedia') return match;
  const src = String(p.src);
  const next = relativeLink(src, resolveMoves(src, 'media', c), 'media', c);
  if (next === src) return match;
  const at = match.indexOf(src);
  return match.slice(0, at) + next + match.slice(at + src.length);
}

function rewriteLink(match: string, c: Ctx): string {
  const inner = match.replace(/^\[\[/, '').replace(/\]\]$/, '');
  const bar = inner.indexOf('|');
  let target = bar < 0 ? inner : inner.slice(0, bar);
  let title: string | null = bar < 0 ? null : inner.slice(bar + 1);
  if (title !== null && /^\{\{[^}]+\}\}$/.test(title)) {
    const old = title;
    title = rewriteMedia(title, c);
    const at = match.indexOf(old);
    match = match.slice(0, at) + title + match.slice(at + old.length);
  }
  target = target.trim();
  if (/^[a-zA-Z0-9.]+>.*$/.test(target) || /^\\\\[^\\]+?\\/.test(target) || /^([a-z0-9\-.+]+?):\/\//i.test(target) || EMAIL.test(target) || /^#./.test(target)) return match;
  let id = target;
  let hash = '';
  let params = '';
  const h = id.indexOf('#');
  if (h >= 0) [id, hash] = [id.slice(0, h), id.slice(h + 1)];
  const q = id.indexOf('?');
  if (q >= 0) [id, params] = [id.slice(0, q), id.slice(q + 1)];
  let next = relativeLink(id, resolveMoves(id, 'page', c), 'page', c);
  if (next === id) return match;
  if (params !== '') next += '?' + params;
  if (hash !== '') next += '#' + hash;
  if (title !== null && title !== '') next += '|' + title;
  return `[[${next}]]`;
}

function rewriteCamel(match: string, c: Ctx): string {
  const origNS = ns(c.origID);
  const oldID = cleanID(origNS + ':' + match, c.idConf);
  const newID = resolveMoves(oldID, 'page', c);
  if (oldID === newID || origNS === ns(newID)) return match;
  return noNS(oldID) === noNS(newID) ? `[[${ns(newID)}:${match}]]` : `[[${newID}|${match}]]`;
}

/** helper_plugin_move_rewrite::rewrite(): only link and media targets change, everything else is kept byte for byte. */
export function rewriteLinks(text: string, c: Omit<Ctx, 'ns'>, config: SyntaxConfig): string {
  const ctx: Ctx = { ...c, ns: ns(c.id) };
  const setup = getSetup(config, []);
  let out = '';
  setup.lexer.parse('\n' + text + '\n', (mode, match) => {
    if (mode === 'internallink') out += rewriteLink(match, ctx);
    else if (mode === 'media') out += rewriteMedia(match, ctx);
    else if (mode === 'camelcaselink') out += rewriteCamel(match, ctx);
    else out += match;
    return true;
  });
  return out.slice(1, -1);
}

function moveFiles(dir: string, srcNS: string, srcName: string, dstNS: string, dstName: string, ext: RegExp, idConf: IdConfig, io: Parameters<typeof mkdirP>[0]) {
  const oldPath = srcNS ? join(dir, encodeFN(srcNS.replace(/:/g, '/'), idConf)) : dir;
  const newPath = dstNS ? join(dir, encodeFN(dstNS.replace(/:/g, '/'), idConf)) : dir;
  if (!existsSync(oldPath)) return;
  const prefix = encodeFN(srcName, idConf);
  for (const f of readdirSync(oldPath)) {
    if (!f.startsWith(prefix)) continue;
    const rest = f.slice(prefix.length);
    if (!ext.test(rest) || !statSync(join(oldPath, f)).isFile()) continue;
    mkdirP(io, newPath);
    renameSync(join(oldPath, f), join(newPath, encodeFN(dstName, idConf) + rest));
  }
}

export interface MoveResult {
  ok: boolean;
  error?: string;
  rewritten: string[];
}

export class Mover {
  store: PageStore;

  constructor(store: PageStore) {
    this.store = store;
  }

  private ctxFor(id: string, origin: string, pageMoves: Move[], mediaMoves: Move[]) {
    const w = this.store.wiki;
    return { id, origID: origin, pageMoves, mediaMoves, conf: w.conf, idConf: w.idConf, exists: (p: string) => this.store.exists(p) };
  }

  /** Pending rewrites recorded by DokuWiki's move plugin in persistent metadata. */
  pending(id: string): { origin: string; pages: Move[]; media: Move[] } | null {
    const meta = this.store.readMeta(id).get('persistent');
    const pm = meta instanceof PhpArray ? meta.get('plugin_move') : undefined;
    if (!(pm instanceof PhpArray)) return null;
    const list = (v: PhpValue | undefined): Move[] => (v instanceof PhpArray ? [...v.values()].filter((x): x is PhpArray => x instanceof PhpArray).map((x) => [String(x.get(0)), String(x.get(1))]) : []);
    const pages = list(pm.get('pages'));
    const media = list(pm.get('media'));
    if (!pages.length && !media.length) return null;
    return { origin: String(pm.get('origin') || id), pages, media };
  }

  clearPending(id: string) {
    const data = new PhpArray();
    data.set('plugin_move', new PhpArray());
    this.store.setMetadata(id, data);
  }

  /** rewritePage() for pages DokuWiki left with pending moves; saves the result like the plugin does. */
  applyPending(id: string, author: Author): boolean {
    const p = this.pending(id);
    if (!p) return false;
    const text = this.store.raw(id);
    const next = rewriteLinks(text, this.ctxFor(id, p.origin, p.pages, p.media), this.store.wiki.syntax);
    if (next !== text && next.trim() === '' && text.trim() !== '') return false;
    if (next !== text) this.store.save(id, next, `${SYMBOL} ${MOVE_LANG.linkchange}`, author, { minor: Boolean(Number(this.store.wiki.plugin('move').minor ?? 1)) });
    this.clearPending(id);
    return next !== text;
  }

  /** movePage(): permissions and locks are checked by the caller. */
  movePage(src: string, dst: string, author: Author, allIds: string[]): MoveResult {
    const s = this.store;
    const w = s.wiki;
    if (!s.exists(src)) return { ok: false, error: `Page ${src} does not exist`, rewritten: [] };
    if (src === dst) return { ok: false, error: 'The page name did not change', rewritten: [] };
    if (s.exists(dst)) return { ok: false, error: `Page ${src} can't be moved to ${dst}, the target already exists.`, rewritten: [] };
    const [srcNS, srcName, dstNS, dstName] = [ns(src), noNS(src), ns(dst), noNS(dst)];
    const key = srcNS === dstNS ? 'renamed' : srcName === dstName ? 'moved' : 'move_rename';
    const summary = `${SYMBOL} ${MOVE_LANG[key].replace('%s', src).replace('%s', dst)}`;

    // which pages link to src (checked before anything moves)
    const affected = allIds.filter((id) => id !== src && rewriteLinks(s.raw(id), this.ctxFor(id, id, [[src, dst]], []), w.syntax) !== s.raw(id));

    moveFiles(w.paths.metadir, srcNS, srcName, dstNS, dstName, /^\.[^.]+$/, w.idConf, w.io);
    const text = s.raw(src);
    s.save(dst, text, summary, author);
    if (s.exists(dst)) s.save(src, '', summary, author);
    moveFiles(w.paths.olddir, srcNS, srcName, dstNS, dstName, /^\.\d+\.txt(?:\.gz|\.bz2)?$/, w.idConf, w.io);

    const rewritten: string[] = [];
    const minor = Boolean(Number(w.plugin('move').minor ?? 1));
    // the moved page itself: relative links now resolve from the new namespace
    const own = rewriteLinks(text, this.ctxFor(dst, src, [[src, dst]], []), w.syntax);
    if (own !== text) {
      s.save(dst, own, `${SYMBOL} ${MOVE_LANG.linkchange}`, author, { minor });
      rewritten.push(dst);
    }
    for (const id of affected) {
      const old = s.raw(id);
      const next = rewriteLinks(old, this.ctxFor(id, id, [[src, dst]], []), w.syntax);
      if (next === old) continue;
      s.save(id, next, `${SYMBOL} ${MOVE_LANG.linkchange}`, author, { minor });
      rewritten.push(id);
    }
    return { ok: true, rewritten };
  }
}

