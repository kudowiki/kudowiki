// Core wiki operations behind kudowiki's REST API and the DokuWiki JSON-RPC
// plugin, independent of HTTP and wire format. Every operation takes the
// caller, checks ACLs and returns plain data or throws an ApiError. Checks run
// in the order of DokuWiki's ApiCore so both front ends report the same error
// for the same request.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import type { App, Req } from './app.ts';
import { AUTH, type Identity } from '../auth/acl.ts';
import { checkLock, lock, unlock, type Locker } from '../wiki/locks.ts';
import { decodeFN, encodeFN, getNS, noNS } from '../wiki/ids.ts';
import { cleanText, mtime, readFile } from '../wiki/io.ts';
import { parseLogLine, type RevInfo } from '../wiki/changelog.ts';
import type { Author } from '../wiki/pages.ts';
import { parseToCalls, phpTrim, type Call } from '../markup/handler.ts';
import { renderText, docuUrl, type RenderedPage } from '../render/page.ts';
import { renderEnv } from '../render/env.ts';
import { XhtmlRenderer } from '../render/xhtml.ts';

export type ErrorKind = 'badrequest' | 'unauthorized' | 'forbidden' | 'notfound' | 'notallowed' | 'conflict' | 'locked';

export const ERROR_STATUS: Record<ErrorKind, number> = { badrequest: 400, unauthorized: 401, forbidden: 403, notfound: 404, notallowed: 405, conflict: 409, locked: 423 };

/** reason is a stable code front ends map to their own error numbers. */
export class ApiError extends Error {
  kind: ErrorKind;
  reason: string;
  constructor(kind: ErrorKind, reason: string, message: string) {
    super(message);
    this.kind = kind;
    this.reason = reason;
  }
}

/** Who is asking, plus what lock ownership and absolute links need. */
export interface Caller {
  who: Identity;
  ip: string;
  /** session id that owns anonymous locks */
  session: string;
  /** request origin (scheme://host) for absolute links when conf baseurl is unset */
  origin: string;
}

/** DokuWiki's Remote\Response\Page */
export interface Page {
  id: string;
  revision: number | false;
  size: number | false;
  title: string;
  permission: number;
  hash: string;
  author: string;
}

export interface PageHit extends Page {
  score: number;
  snippet: string;
}

/** Remote\Response\PageChange and MediaChange */
export interface Change {
  id: string;
  revision: number;
  author: string;
  ip: string;
  summary: string;
  type: string;
  sizechange: number | null;
}

export interface Media {
  id: string;
  revision: number | false;
  size: number | false;
  permission: number;
  isimage: boolean;
  hash: string;
  author: string;
}

export interface Link {
  type: 'local' | 'extern' | 'interwiki';
  page: string;
  href: string;
}

export interface UserInfo {
  login: string;
  name: string;
  mail: string;
  groups: string[];
  isadmin: boolean;
  ismanager: boolean;
}

export interface SaveOptions {
  summary?: string;
  minor?: boolean;
  /** revision the client edited; a different current revision is a conflict */
  baseRev?: number | null;
  /** permission needed; defaults to edit for existing and create for new pages */
  perm?: number;
}

const DOKU_LANG = {
  created: 'created',
  deleted: 'removed',
  uploadwrong: 'Upload denied. This file extension is forbidden!',
  uploadexist: 'File already exists. Nothing done.',
  uploadbadcontent: 'The uploaded content did not match the %s file extension.',
  uploadxss: 'The upload was blocked for possibly malicious content.',
};

const md5 = (s: string | Buffer) => createHash('md5').update(s).digest('hex');
const phpEmpty = (s: string) => s === '' || s === '0';
const truthy = (v: unknown) => !!v && v !== '0';
const isImage = (name: string) => /\.(jpe?g|gif|png)$/.test(name);

export function mediaAclPath(id: string): string {
  return ((getNS(id) || '') + ':*').replace(/^:+/, '');
}

const apis = new WeakMap<App, Api>();

export function apiFor(app: App): Api {
  let a = apis.get(app);
  if (!a) apis.set(app, (a = new Api(app)));
  return a;
}

// --- authentication shared by REST and JSON-RPC ---

export type AuthVia = 'token' | 'basic' | 'cookie' | 'none';

/**
 * Bearer/X-DokuWiki-Token JWTs as issued by DokuWiki's profile page, then the
 * session cookie, then HTTP basic auth (DokuWiki ignores basic auth when its
 * login cookie is present). Sets req.who.
 */
export function authenticateApi(app: App, req: Req): AuthVia {
  const h = req.raw.headers;
  let token = '';
  const authz = String(h.authorization ?? '');
  if (authz) {
    const i = authz.indexOf(' ');
    if (i >= 0 && authz.slice(0, i) === 'Bearer') token = authz.slice(i + 1);
  }
  if (h['x-dokuwiki-token'] !== undefined) token = String(h['x-dokuwiki-token']);
  if (token) {
    const user = validateJwt(app, token);
    const u = user !== null ? app.users.get(user) : undefined;
    if (u) {
      req.who = { user: u.login, groups: u.grps };
      return 'token';
    }
  }
  if (req.who.user) return 'cookie';
  const m = /^Basic ([a-z\d/+]*={0,2})$/i.exec(authz);
  if (m) {
    const [rawUser = '', rawPass = ''] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
    const stripctl = (s: string) => s.replace(/[\x00-\x1f]/g, '');
    const user = app.acl.clean(stripctl(rawUser));
    const pass = stripctl(rawPass);
    if (user && pass && app.users.checkPass(user, pass)) {
      req.who = { user, groups: app.users.get(user)!.grps };
      return 'basic';
    }
  }
  return 'none';
}

/** dokuwiki\JWT::validate(): returns the user or null. */
export function validateJwt(app: App, token: string): string | null {
  const metadir = app.wiki.paths.metadir;
  const parts = token.split('.');
  const [header, payload] = parts;
  const signature = parts.slice(2).join('.');
  if (header === undefined || payload === undefined) return null;
  const secret = readFile(join(metadir, '_htcookiesalt2'));
  if (phpEmpty(secret)) return null;
  const want = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
  const got = Buffer.from(signature, 'base64');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let h: any;
  let p: any;
  try {
    h = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    p = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  } catch {
    return null;
  }
  if (!h || !p || typeof h !== 'object' || typeof p !== 'object') return null;
  if (h.alg !== 'HS256' || h.typ !== 'JWT' || p.iss !== 'dokuwiki') return null;
  if (p.exp !== undefined && p.exp !== null && Number(p.exp) < Date.now() / 1000) return null;
  const user = String(p.sub ?? '');
  const hash = createHash('sha256').update(user).digest('hex');
  const file = join(metadir, 'jwt', hash[0], `${hash}.token`);
  if (!existsSync(file) || readFileSync(file, 'utf8') !== token) return null;
  return user;
}

export function callerFor(app: App, req: Req): Caller {
  return { who: req.who, ip: req.ip, session: req.sid, origin: app.origin(req) };
}

/** PHP regex with delimiters and modifiers as a JS RegExp; null if invalid. */
export function phpRegex(pattern: string): RegExp | null {
  const open = pattern[0];
  if (!open || /[\w\\\s]/.test(open)) return null;
  const close = ({ '(': ')', '[': ']', '{': '}', '<': '>' } as Record<string, string>)[open] ?? open;
  const end = pattern.lastIndexOf(close);
  if (end < 1) return null;
  let body = pattern.slice(1, end);
  const mods = pattern.slice(end + 1);
  if (/[^imsxuUXJAD\n]/.test(mods)) return null;
  if (mods.includes('x')) body = body.replace(/\\#/g, '\u0000').replace(/#.*$/gm, '').replace(/\s+/g, '').replace(/\u0000/g, '\\#');
  if (mods.includes('A')) body = `^(?:${body})`;
  const flags = [...new Set(mods.replace(/[^imsu]/g, ''))].join('');
  try {
    return new RegExp(body, flags);
  } catch {
    return null;
  }
}

interface PageRefs {
  m: number;
  pages: string[];
  media: string[];
}

export class Api {
  app: App;
  private refs = new Map<string, PageRefs>();
  private collator: Intl.Collator;

  constructor(app: App) {
    this.app = app;
    let lang = String(app.wiki.conf.lang || 'en');
    try {
      new Intl.Collator(lang);
    } catch {
      lang = 'en';
    }
    this.collator = new Intl.Collator(lang, { numeric: true });
  }

  get conf() {
    return this.app.wiki.conf;
  }

  cleanID(raw: unknown): string {
    return this.app.wiki.cleanID(raw == null ? '' : String(raw));
  }

  perm(c: Caller, id: string): number {
    return this.app.perm(id, c.who);
  }

  mediaPerm(c: Caller, id: string): number {
    return this.app.perm(mediaAclPath(id), c.who);
  }

  author(c: Caller): Author {
    return { user: c.who.user, name: c.who.user ? this.app.users.get(c.who.user)?.name ?? null : null, ip: c.ip };
  }

  locker(c: Caller): Locker {
    return { user: c.who.user, ip: c.ip, session: c.session };
  }

  isHidden(id: string): boolean {
    const re = this.conf.hidepages;
    if (!re) return false;
    try {
      return new RegExp(String(re), 'iu').test(':' + id);
    } catch {
      return false;
    }
  }

  sort(ids: string[]): string[] {
    return ids.sort(this.collator.compare);
  }

  /** ApiCore::checkPage(): clean id, existence, then permission */
  checkPage(c: Caller, raw: unknown, rev = 0, existCheck = true, min: number = AUTH.READ): string {
    const id = this.cleanID(raw);
    if (id === '') throw new ApiError('badrequest', 'id', 'Empty or invalid page ID given');
    if (existCheck && !this.app.pages.exists(id, rev)) throw new ApiError('notfound', 'page', 'The requested page (revision) does not exist');
    if (min && this.perm(c, id) < min) throw new ApiError('forbidden', 'perm', 'You are not allowed to read this page');
    return id;
  }

  // --- pages ---

  firstHeading(id: string): string {
    for (const call of parseToCalls(this.app.pages.raw(id), this.app.wiki.syntax)) if (call[0] === 'header') return String(call[1][0]);
    return '';
  }

  /** Page::retrieveTitle() */
  title(id: string): string {
    return (truthy(this.conf.useheading) ? this.firstHeading(id) : '') || id;
  }

  /** new Page($id, $rev, $mtime, $title, $size, $perms) */
  page(c: Caller, id: string, o: { rev?: number; mtime?: number; title?: string; size?: number; perm?: number; hash?: boolean; author?: boolean } = {}): Page {
    const rev = o.rev ?? 0;
    const file = this.app.wiki.wikiFN(id, rev);
    let st: Stats | null = null;
    try {
      st = statSync(file);
    } catch {}
    const revision = rev || o.mtime || (st ? Math.floor(st.mtimeMs / 1000) : false);
    const p: Page = {
      id,
      revision,
      size: o.size ?? (st ? st.size : false),
      title: o.title || this.title(id),
      permission: o.perm ?? this.perm(c, id),
      hash: '',
      author: '',
    };
    if (o.author) {
      const info = revision === false ? false : this.app.pages.changelog(id).getRevisionInfo(revision);
      p.author = info ? info.user || info.ip : '';
    }
    if (o.hash) p.hash = md5(phpTrim(readFile(file)));
    return p;
  }

  /**
   * search_allpages over the page directory, in DokuWiki's order (namespaces
   * first, natural collation). depth counts levels below ns, 0 for all.
   */
  listPages(c: Caller, rawNs: unknown, depth = 0, hash = false): Page[] {
    const ns = this.cleanID(rawNs);
    const out: Page[] = [];
    this.walk(this.app.wiki.paths.datadir, ns, depth, (rel, abs, st) => {
      if (!rel.endsWith('.txt')) return;
      const id = decodeFN(rel, this.app.wiki.idConf).replace(/\//g, ':').replace(/\.txt$/, '').replace(/^:+|:+$/g, '');
      if (this.perm(c, id) < AUTH.READ) return;
      const p = this.page(c, id, { mtime: Math.floor(st.mtimeMs / 1000), size: st.size });
      if (hash) p.hash = md5(phpTrim(readFile(abs)));
      out.push(p);
    });
    return out;
  }

  /** search(): directories first then files, each sorted by Sort::asortFN */
  private walk(base: string, ns: string, depth: number, file: (rel: string, abs: string, st: Stats) => void) {
    const idConf = this.app.wiki.idConf;
    const visit = (rel: string, level: number) => {
      let names: string[];
      try {
        names = readdirSync(join(base, rel));
      } catch {
        return;
      }
      const dirs: string[] = [];
      const files: string[] = [];
      for (const n of names) {
        if (/^[._]/.test(n)) continue;
        const r = `${rel}/${n}`;
        try {
          (statSync(join(base, r)).isDirectory() ? dirs : files).push(r);
        } catch {}
      }
      const cmp = (a: string, b: string) => this.collator.compare(decodeFN(a, idConf), decodeFN(b, idConf));
      dirs.sort(cmp);
      files.sort(cmp);
      for (const d of dirs) if (!depth || level < depth) visit(d, level + 1);
      for (const f of files) {
        const abs = join(base, f);
        file(f.replace(/^\/+/, ''), abs, statSync(abs));
      }
    };
    visit(ns ? encodeFN(ns.replace(/:/g, '/'), idConf) : '', 1);
  }

  /**
   * All pages, like ApiCore::getAllPages(): in DokuWiki's page index order,
   * followed by pages the index does not know yet.
   */
  allPages(c: Caller, hash = false): Page[] {
    const idx = join(this.app.wiki.paths.indexdir, 'page.idx');
    const indexed = existsSync(idx) ? readFileSync(idx, 'utf8').split('\n').filter((l) => l !== '') : [];
    const known = new Set(indexed);
    const ids = [...indexed, ...this.app.list.all().filter((id) => !known.has(id))];
    const out: Page[] = [];
    for (const id of ids) {
      const perm = this.perm(c, id);
      if (perm < AUTH.READ || this.isHidden(id) || !this.app.pages.exists(id)) continue;
      out.push(this.page(c, id, { perm, hash }));
    }
    return out;
  }

  search(c: Caller, query: string): PageHit[] {
    const nav = truthy(this.conf.useheading) && this.conf.useheading !== 'content';
    return this.app.search.search(String(query ?? ''), this.app.canRead(c.who), 1000).map((h) => {
      const p = this.page(c, h.id, { title: nav ? this.firstHeading(h.id) : h.id });
      return { ...p, score: Math.max(1, Math.round(h.score)), snippet: h.snippet };
    });
  }

  /** getRecentsSince(): oldest first, one entry per id */
  recent(c: Caller, since = 0, media = false): Change[] {
    const file = media ? this.app.wiki.paths.mediaChangelog : this.app.wiki.paths.changelog;
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, 'utf8').split('\n');
    const seen = new Set<string>();
    const out: Change[] = [];
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      const r = parseLogLine(lines[i]);
      if (!r || seen.has(r.id)) continue;
      seen.add(r.id);
      if (this.isHidden(r.id)) continue;
      if ((media ? this.mediaPerm(c, r.id) : this.perm(c, r.id)) < AUTH.READ) continue;
      if (r.date < since) break;
      out.push(change(r));
    }
    return out.reverse();
  }

  /** ApiCore::getPage(): text of a revision; a missing current page yields its template */
  text(c: Caller, raw: unknown, rev = 0): string {
    const id = this.checkPage(c, raw, rev, false);
    const text = this.app.pages.raw(id, rev);
    if (phpEmpty(text) && !rev) return this.template(c, id);
    return text;
  }

  /** pageTemplate(): _template.txt in the namespace or __template.txt above */
  template(c: Caller, id: string): string {
    const datadir = this.app.wiki.paths.datadir.replace(/\/+$/, '');
    let path = this.app.wiki.wikiFN(id).replace(/\/[^/]*$/, '');
    let file = '';
    if (existsSync(`${path}/_template.txt`)) file = `${path}/_template.txt`;
    else {
      while (path.length >= datadir.length) {
        if (existsSync(`${path}/__template.txt`)) {
          file = `${path}/__template.txt`;
          break;
        }
        path = path.slice(0, path.lastIndexOf('/'));
      }
    }
    if (!file) return '';
    const tpl = readFile(file);
    const name = noNS(id);
    const page = name.split(String(this.conf.sepchar || '_')).join(' ');
    const cur = noNS(String(getNS(id) || ''));
    const ucfirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
    const ucwords = (s: string) => s.replace(/(^|[\s])(\S)/g, (_m, a, b) => a + b.toUpperCase());
    const u = c.who.user ? this.app.users.get(c.who.user) : undefined;
    const map: [string, string][] = [
      ['@ID@', id], ['@NS@', String(getNS(id) || '')], ['@CURNS@', cur], ['@!CURNS@', ucfirst(cur)], ['@!!CURNS@', ucwords(cur)], ['@!CURNS!@', cur.toUpperCase()],
      ['@FILE@', name], ['@!FILE@', ucfirst(name)], ['@!FILE!@', name.toUpperCase()], ['@PAGE@', page], ['@!PAGE@', ucfirst(page)], ['@!!PAGE@', ucwords(page)],
      ['@!PAGE!@', page.toUpperCase()], ['@USER@', c.who.user], ['@NAME@', u?.name ?? ''], ['@MAIL@', u?.mail ?? ''], ['@DATE@', String(this.conf.dformat ?? '')],
    ];
    let out = tpl;
    for (const [k, v] of map) out = out.split(k).join(v);
    return out;
  }

  /** Rendered page; section edit markers are left in as <!-- EDITn --> */
  html(c: Caller, raw: unknown, rev = 0): RenderedPage {
    const id = this.checkPage(c, raw, rev);
    return this.renderText(c, id, this.app.pages.raw(id, rev));
  }

  renderText(c: Caller, id: string, text: string): RenderedPage {
    const app = this.app;
    const doku = docuUrl(app.wiki, app.base);
    return renderText(app.wiki, id, text, app.base, app.lister(c.who), doku === app.base ? c.origin + app.base : doku);
  }

  info(c: Caller, raw: unknown, rev = 0, author = true, hash = true): Page {
    const id = this.checkPage(c, raw, rev);
    return this.page(c, id, { rev, author, hash });
  }

  /** getPageHistory(): first counts changelog entries from the current revision */
  history(c: Caller, raw: unknown, first = 0): Change[] {
    const id = this.checkPage(c, raw, 0, false);
    const log = this.app.pages.changelog(id);
    const out: Change[] = [];
    for (const rev of log.getRevisions(first - 1, Number(this.conf.recent ?? 20))) {
      if (!this.app.pages.exists(id, rev)) continue;
      const info = log.getRevisionInfo(rev);
      if (info) out.push({ ...change(info), id });
    }
    return out;
  }

  private renderer(c: Caller, id: string): XhtmlRenderer {
    const app = this.app;
    const doku = docuUrl(app.wiki, app.base);
    return new XhtmlRenderer(renderEnv(app.wiki, app.base, doku === app.base ? c.origin + app.base : doku), id);
  }

  /** getPageLinks(): top level link instructions in document order */
  links(c: Caller, raw: unknown): Link[] {
    const id = this.checkPage(c, raw);
    const r = this.renderer(c, id);
    const out: Link[] = [];
    for (const [name, args] of parseToCalls(this.app.pages.raw(id), this.app.wiki.syntax)) {
      if (name === 'internallink') out.push({ type: 'local', page: args[0], href: r.wl(args[0]) });
      else if (name === 'externallink') out.push({ type: 'extern', page: args[0], href: args[0] });
      else if (name === 'interwikilink') out.push({ type: 'interwiki', page: args[0], href: r.resolveInterWiki(args[2], args[3]).url });
    }
    return out;
  }

  /** relation references and media of a page, as the metadata renderer records them */
  private pageRefs(id: string): PageRefs {
    const m = mtime(this.app.wiki.wikiFN(id)) || 0;
    const hit = this.refs.get(id);
    if (hit && hit.m === m) return hit;
    const env = renderEnv(this.app.wiki, this.app.base, this.app.base);
    const r = new XhtmlRenderer(env, id);
    const pages = new Set<string>();
    const media = new Set<string>();
    const useMedia = (src: string) => {
      src = src.split('#')[0];
      if (/^(https?|ftp):\/\//i.test(src)) return;
      media.add(r.resolveMedia(src));
    };
    const visit = (calls: Call[]) => {
      for (const [name, args] of calls) {
        if (name === 'nest') visit(args[0]);
        else if (name === 'internalmedia') useMedia(String(args[0]));
        if (['internallink', 'externallink', 'interwikilink', 'locallink', 'emaillink', 'windowssharelink'].includes(name)) {
          const t = args[1];
          if (t && typeof t === 'object' && t.type === 'internalmedia') useMedia(String(t.src));
        }
        if (name === 'internallink' || name === 'camelcaselink') {
          const target = String(args[0]).split('?')[0];
          pages.add(r.resolvePage(target).split('#')[0]);
        }
      }
    };
    visit(parseToCalls(this.app.pages.raw(id), this.app.wiki.syntax));
    const refs = { m, pages: [...pages], media: [...media] };
    this.refs.set(id, refs);
    return refs;
  }

  /** MetadataSearch backlinks()/mediause() over a fresh scan of all pages */
  private referrers(c: Caller | null, target: string, kind: 'pages' | 'media'): string[] {
    const out: string[] = [];
    for (const p of this.app.list.all()) {
      if (c && (this.isHidden(p) || this.perm(c, p) < AUTH.READ)) continue;
      if (!this.app.pages.exists(p)) continue;
      if (this.pageRefs(p)[kind].includes(target)) out.push(p);
    }
    return this.sort(out);
  }

  backlinks(c: Caller, raw: unknown): string[] {
    const id = this.checkPage(c, raw, 0, false);
    return this.referrers(c, id, 'pages');
  }

  lockPages(c: Caller, ids: unknown[]): string[] {
    const out: string[] = [];
    for (const raw of ids ?? []) {
      const id = this.cleanID(raw);
      if (id === '' || this.perm(c, id) < AUTH.EDIT || checkLock(this.app.wiki, id, this.locker(c))) continue;
      lock(this.app.wiki, id, this.locker(c));
      out.push(id);
    }
    return out;
  }

  unlockPages(c: Caller, ids: unknown[]): string[] {
    const out: string[] = [];
    for (const raw of ids ?? []) {
      const id = this.cleanID(raw);
      if (id === '' || this.perm(c, id) < AUTH.EDIT || !unlock(this.app.wiki, id, this.locker(c))) continue;
      out.push(id);
    }
    return out;
  }

  /** checkwordblock() against conf/wordblock.conf and wordblock.local.conf */
  wordblocked(text: string): boolean {
    if (!Number(this.conf.usewordblock ?? 1)) return false;
    let blocks: string[] = [];
    for (const f of ['wordblock.conf', 'wordblock.local.conf']) {
      const file = join(this.app.wiki.paths.conf, f);
      if (!existsSync(file)) continue;
      for (const raw of readFileSync(file, 'utf8').split('\n')) {
        const line = raw.trim();
        if (line.startsWith('!')) blocks = blocks.filter((b) => b !== line.slice(1).trim());
        else if (line) blocks.push(line);
      }
    }
    text = text.replace(/(\b)(www\.[\w.:?\-;,]+?\.[\w.:?\-;,]+?[\w/#~:.?+=&%@!\-.:?\-;,]+?)([.:?\-;,]*[^\w/#~:.?+=&%@!\-.:?\-;,])/gi, '$1http://$2 $2$3');
    for (let i = 0; i < blocks.length; i += 200) {
      const re = blocks.slice(i, i + 200).map((b) => b.replace(/#.*$/, '').trim()).filter(Boolean);
      if (!re.length) continue;
      try {
        if (new RegExp(`(${re.join('|')})`, 'si').test(text)) return true;
      } catch {
        for (const b of re) {
          try {
            if (new RegExp(b, 'si').test(text)) return true;
          } catch {}
        }
      }
    }
    return false;
  }

  /** ApiCore::savePage(). Returns the new revision, or null when nothing changed. */
  save(c: Caller, raw: unknown, rawText: string, o: SaveOptions = {}): number | null {
    const pre = this.cleanID(raw);
    const exists0 = pre !== '' && this.app.pages.exists(pre);
    const id = this.checkPage(c, raw, 0, false, o.perm ?? (exists0 ? AUTH.EDIT : AUTH.CREATE));
    const text = cleanText(String(rawText ?? ''));
    const exists = this.app.pages.exists(id);
    if (!exists && phpTrim(text) === '') throw new ApiError('badrequest', 'empty', 'Refusing to write an empty new wiki page');
    const holder = checkLock(this.app.wiki, id, this.locker(c));
    if (holder) throw new ApiError('locked', 'locked', 'The page is currently locked');
    let summary = String(o.summary ?? '');
    if (this.wordblocked(` ${text}  `)) throw new ApiError('badrequest', 'blocked', 'The page content was blocked');
    if (o.baseRev !== undefined && o.baseRev !== null) {
      const current = this.app.pages.lastModified(id) || 0;
      if (Number(o.baseRev) !== current) throw new ApiError('conflict', 'conflict', `The page was changed since revision ${o.baseRev}; the current revision is ${current}`);
    }
    if (!exists && phpEmpty(summary)) summary = DOKU_LANG.created;
    if (exists && phpEmpty(text) && phpEmpty(summary)) summary = DOKU_LANG.deleted;
    lock(this.app.wiki, id, this.locker(c));
    try {
      const r = this.app.pages.save(id, text, summary, this.author(c), { minor: !!o.minor });
      return r ? r.rev : null;
    } finally {
      unlock(this.app.wiki, id, this.locker(c));
    }
  }

  append(c: Caller, raw: unknown, text: string, o: SaveOptions = {}): number | null {
    return this.save(c, raw, this.text(c, raw) + String(text ?? ''), o);
  }

  deletePage(c: Caller, raw: unknown, summary = ''): void {
    const id = this.checkPage(c, raw, 0, true, AUTH.EDIT);
    this.save(c, id, '', { summary });
  }

  /** move plugin rename with the same checks as the web UI */
  move(c: Caller, raw: unknown, rawTo: unknown): string {
    const app = this.app;
    const id = this.checkPage(c, raw);
    if (!app.canMove(id, c.who)) throw new ApiError('forbidden', 'perm', 'You are not allowed to move this page');
    const to = this.cleanID(rawTo);
    if (!to) throw new ApiError('badrequest', 'id', 'Empty or invalid target page ID given');
    const locked = checkLock(app.wiki, id, this.locker(c)) || existsSync(app.wiki.lockFN(id));
    if (locked) throw new ApiError('locked', 'locked', 'The page is currently locked');
    if (this.perm(c, to) < AUTH.CREATE) throw new ApiError('forbidden', 'perm', `You may not create pages at ${to}`);
    const r = app.mover.movePage(id, to, this.author(c), app.list.all());
    app.list.invalidate();
    if (!r.ok) throw new ApiError(app.pages.exists(to) ? 'conflict' : 'badrequest', 'move', r.error ?? 'The page could not be moved');
    return to;
  }

  // --- media ---

  private readableMedia(c: Caller, raw: unknown): string {
    const id = this.cleanID(raw);
    if (this.mediaPerm(c, id) < AUTH.READ) throw new ApiError('forbidden', 'perm', 'You are not allowed to read this media file');
    return id;
  }

  private currentMediaRev(id: string, rev: number): number {
    return mtime(this.app.wiki.mediaFN(id)) === rev ? 0 : rev;
  }

  mediaData(c: Caller, raw: unknown, rev = 0): Buffer {
    const id = this.readableMedia(c, raw);
    const file = this.app.wiki.mediaFN(id, this.currentMediaRev(id, rev));
    if (!existsSync(file)) throw new ApiError('notfound', 'media', 'The requested media file (revision) does not exist');
    return readFileSync(file);
  }

  media(c: Caller, id: string, o: { rev?: number; mtime?: number; size?: number; perm?: number; isimage?: boolean; hash?: boolean; author?: boolean; file?: string } = {}): Media {
    const rev = o.rev ?? 0;
    const file = o.file ?? this.app.wiki.mediaFN(id, rev);
    let st: Stats | null = null;
    try {
      st = statSync(file);
    } catch {}
    const revision = rev || o.mtime || (st ? Math.floor(st.mtimeMs / 1000) : false);
    const m: Media = {
      id,
      revision,
      size: o.size ?? (st ? st.size : false),
      permission: o.perm ?? this.mediaPerm(c, id),
      isimage: o.isimage ?? isImage(id),
      hash: '',
      author: '',
    };
    if (o.hash) m.hash = md5(readFileSync(file));
    if (o.author) {
      const info = revision === false ? false : this.app.media.changelog(id).getRevisionInfo(revision);
      m.author = info ? info.user || info.ip : '';
    }
    return m;
  }

  mediaInfo(c: Caller, raw: unknown, rev = 0, author = true, hash = true): Media {
    const id = this.readableMedia(c, raw);
    rev = this.currentMediaRev(id, rev);
    if (!existsSync(this.app.wiki.mediaFN(id, rev))) throw new ApiError('notfound', 'media', 'The requested media file does not exist');
    return this.media(c, id, { rev, perm: this.mediaPerm(c, id), hash, author });
  }

  mediaUsage(c: Caller, raw: unknown): string[] {
    const id = this.readableMedia(c, raw);
    if (!existsSync(this.app.wiki.mediaFN(id))) throw new ApiError('notfound', 'media', 'The requested media file does not exist');
    return this.referrers(c, id, 'media');
  }

  mediaHistory(c: Caller, raw: unknown, first = 0): Change[] {
    const id = this.readableMedia(c, raw);
    if (!existsSync(this.app.wiki.mediaFN(id))) throw new ApiError('notfound', 'media', 'The requested media file does not exist');
    const log = this.app.media.changelog(id);
    const out: Change[] = [];
    for (const rev of log.getRevisions(first - 1, Number(this.conf.recent ?? 20))) {
      if (!existsSync(this.app.wiki.mediaFN(id, this.currentMediaRev(id, rev)))) continue;
      const info = log.getRevisionInfo(rev);
      if (info) out.push({ ...change(info), id });
    }
    return out;
  }

  /** search_media over the media directory. depth counts levels below ns, 0 for all. */
  listMedia(c: Caller, rawNs: unknown, pattern = '', depth = 0, hash = false): Media[] {
    const ns = this.cleanID(rawNs);
    const re = pattern ? phpRegex(pattern) : null;
    const out: Media[] = [];
    this.walk(this.app.wiki.paths.mediadir, ns, depth, (rel, abs, st) => {
      const id = decodeFN(rel, this.app.wiki.idConf).replace(/\//g, ':').replace(/^:+|:+$/g, '');
      if (id !== this.cleanID(id)) return;
      const perm = this.mediaPerm(c, id);
      if (perm < AUTH.READ) return;
      if (pattern && !re?.test(id)) return;
      out.push(this.media(c, id, { mtime: Math.floor(st.mtimeMs / 1000), size: st.size, perm, isimage: isImage(rel), hash, file: abs }));
    });
    return out;
  }

  /** saveMedia() via media_save(); errors carry DokuWiki's messages */
  saveMedia(c: Caller, raw: unknown, data: Buffer, overwrite = false): string {
    const id = this.cleanID(raw);
    const auth = this.mediaPerm(c, id);
    if (id === '') throw new ApiError('badrequest', 'mediaid', 'Empty or invalid media ID given');
    if (!data.length) throw new ApiError('badrequest', 'emptyfile', 'Empty file given');
    const r = this.app.media.save(id, data, overwrite, auth, this.author(c));
    if (r.ok) return r.id;
    const ext = this.app.wiki.mimetype(id).ext;
    const known: [RegExp, ErrorKind, string][] = [
      [/^You don't have permissions/, 'forbidden', "You don't have permissions to upload files."],
      [/file type is not allowed/, 'badrequest', DOKU_LANG.uploadwrong],
      [/already exists/, 'conflict', DOKU_LANG.uploadexist],
      [/extension is wrong/, 'badrequest', DOKU_LANG.uploadbadcontent.replace('%s', '.' + ext)],
      [/malicious/, 'badrequest', DOKU_LANG.uploadxss],
    ];
    const k = known.find(([re]) => re.test(r.error));
    throw new ApiError(k?.[1] ?? 'badrequest', 'save', k?.[2] ?? r.error);
  }

  /** media_delete() with the reference check */
  deleteMedia(c: Caller, raw: unknown): void {
    const id = this.cleanID(raw);
    if (this.mediaPerm(c, id) < AUTH.DELETE) throw new ApiError('forbidden', 'perm', 'You are not allowed to delete this media file');
    if (Number(this.conf.refcheck ?? 1) && this.referrers(null, id, 'media').length) throw new ApiError('conflict', 'inuse', 'Media file is still referenced');
    if (!this.app.media.delete(id, this.author(c))) {
      if (!existsSync(this.app.wiki.mediaFN(id))) throw new ApiError('notfound', 'media', 'The media file requested to delete does not exist');
      throw new ApiError('badrequest', 'delete', 'Failed to delete media file');
    }
  }

  // --- users ---

  user(c: Caller, login = ''): UserInfo {
    if (login === '') login = c.who.user;
    if (login === '') throw new ApiError('unauthorized', 'nouser', 'No user available');
    const u = this.app.users.get(login);
    const groups = login === c.who.user ? c.who.groups : u?.grps ?? [];
    const who = { user: login, groups };
    return { login, name: u?.name ?? '', mail: u?.mail ?? '', groups, isadmin: this.app.acl.isAdmin(who), ismanager: this.app.acl.isManager(who) };
  }

  isAdmin(c: Caller): boolean {
    return this.app.acl.isAdmin(c.who);
  }

  /** aclCheck(): other users' permissions are for superusers only */
  aclCheck(c: Caller, raw: unknown, user = '', groups: string[] | string = []): number {
    const id = this.checkPage(c, raw, 0, false, AUTH.NONE);
    if (user === '') return this.perm(c, id);
    if (this.app.acl.clean(user) !== this.app.acl.clean(c.who.user) && !this.isAdmin(c)) throw new ApiError('forbidden', 'perm', 'Only admins are allowed to check ACL for other users');
    // an empty list means the user's own groups; a string (legacy callers) means none
    const g = Array.isArray(groups) ? (groups.length ? groups : this.app.users.get(user)?.grps ?? []) : [];
    return this.app.acl.check(id, { user, groups: g });
  }

  /** conf remoteuser membership (empty allows everyone) */
  remoteAllowed(c: Caller): boolean {
    if (!Number(this.conf.useacl)) return true;
    const list = String(this.conf.remoteuser ?? '').trim();
    if (list === '') return true;
    return this.app.acl.isMember(list, c.who.user, c.who.groups);
  }
}

function change(r: RevInfo): Change {
  return { id: r.id, revision: r.date, author: r.user, ip: r.ip, summary: r.sum, type: r.type, sizechange: r.sizechange };
}
