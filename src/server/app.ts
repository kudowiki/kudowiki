// HTTP front end. Serves DokuWiki's URL scheme (doku.php?id=, /ns/page with
// userewrite, ?do=..., /_media, lib/exe/fetch.php, /_export) over the shared data.

import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { Wiki } from '../wiki/wiki.ts';
import { PageStore, type Author } from '../wiki/pages.ts';
import { PageList } from '../wiki/pagelist.ts';
import { decodeFN, getNS, noNS } from '../wiki/ids.ts';
import { mtime, readFile } from '../wiki/io.ts';
import { checkLock, lock, unlock, type Locker } from '../wiki/locks.ts';
import { readGlobalChanges, type RevInfo } from '../wiki/changelog.ts';
import { UserStore } from '../auth/users.ts';
import { Acl, AUTH, type Identity } from '../auth/acl.ts';
import { mediaIsExternal, parseToCalls } from '../markup/handler.ts';
import { parseDoc } from '../markup/doc.ts';
import { renderText, docuUrl, type RenderedPage } from '../render/page.ts';
import type { PageLister } from '../plugins/nspages-render.ts';
import { Signer, loadSecret, newSid, parseCookies } from './session.ts';
import { SearchIndex } from './search.ts';
import { lineDiff } from './diff.ts';
import * as views from './views/index.ts';
import { GitBacked } from '../plugins/gitbacked.ts';
import { Mover, rewriteLinks } from '../plugins/move.ts';
import { MediaStore } from '../wiki/media.ts';
import { cookieSalt, mediaToken, modImage } from '../wiki/mediamod.ts';
import { serveRest } from './rest.ts';
import { accountDispatch, accountShell } from './account.ts';
import { apiFor } from './api.ts';
import type { Breadcrumb, DiffView, EditView, MediaItem, PageView, RecentRow, RevisionRow, Shell, TreeNode } from './views/types.ts';
import { readPrefs } from './prefs.ts';
import { formatDateTime } from './views/format.ts';

const PUBLIC = resolve(import.meta.dirname, '../../public');
const STATIC_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

export interface Req {
  raw: IncomingMessage;
  res: ServerResponse;
  url: URL;
  query: URLSearchParams;
  form: URLSearchParams;
  cookies: Record<string, string>;
  who: Identity;
  userName: string;
  sid: string;
  setCookies: string[];
  messages: Shell['messages'];
  ip: string;
  upload?: Upload;
}

interface Upload {
  fields: Map<string, string>;
  filename: string;
  data: Buffer;
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Optional server feature (compat APIs and the like). Enabled unless conf/plugins*.php
 * sets $plugins['<name>'] = 0. handle() returns true when it answered the request.
 */
export interface ServerPlugin {
  name: string;
  handle(app: App, req: Req, path: string): boolean | Promise<boolean>;
}

export interface AppOptions {
  root: string;
  confDir?: string;
  /** DOKU_BASE: '/' or '/wiki/' */
  base?: string;
  trustProxy?: boolean;
  plugins?: ServerPlugin[];
}

export class App {
  wiki: Wiki;
  pages: PageStore;
  list: PageList;
  users: UserStore;
  acl: Acl;
  search: SearchIndex;
  signer: Signer;
  base: string;
  baseUrl: string;
  trustProxy: boolean;
  git: GitBacked | null;
  media: MediaStore;
  mover: Mover;
  plugins: ServerPlugin[];
  private cookieSalt: string | null = null;
  private titles = new Map<string, { m: number; t: string }>();

  constructor(opts: AppOptions) {
    this.wiki = new Wiki(opts.root, opts.confDir);
    this.pages = new PageStore(this.wiki);
    this.list = new PageList(this.wiki.paths.datadir, this.wiki.idConf);
    this.users = new UserStore(this.wiki.paths.conf, this.wiki.io, this.wiki.conf.passcrypt || 'bcrypt');
    this.acl = new Acl(this.wiki.paths.conf, this.wiki.conf, this.wiki.idConf);
    this.signer = new Signer(loadSecret(this.wiki.paths.metadir, this.wiki.io));
    let base = opts.base ?? String(this.wiki.conf.basedir || '/');
    if (!base.endsWith('/')) base += '/';
    if (!base.startsWith('/')) base = '/' + base;
    this.base = base;
    this.baseUrl = base.replace(/\/$/, '');
    this.trustProxy = opts.trustProxy ?? false;
    this.plugins = (opts.plugins ?? []).filter((p) => this.wiki.pluginEnabled(p.name));
    this.search = new SearchIndex({
      ids: () => this.list.all(),
      mtime: (id) => mtime(this.wiki.wikiFN(id)) || 0,
      text: (id) => this.pages.raw(id),
      title: (id) => this.title(id),
    });
    this.media = new MediaStore(this.wiki);
    this.mover = new Mover(this.pages);
    const git = this.wiki.pluginEnabled('gitbacked') && this.wiki.conf.plugin?.gitbacked ? new GitBacked(this.wiki) : null;
    this.git = git;
    this.pages.onWrite = (id, file, entry) => {
      this.list.invalidate();
      if (!git) return;
      const u = entry.user ? this.users.get(entry.user) : undefined;
      git.pageWritten(id, file, entry.sum, entry.type === 'D', { name: u?.name ?? '', mail: u?.mail ?? '' });
    };
    this.media.onWrite = (id, file, deleted, author) => {
      if (!git) return;
      const u = author.user ? this.users.get(author.user) : undefined;
      git.mediaWritten(id, file, deleted, { name: u?.name ?? '', mail: u?.mail ?? '' });
    };
  }

  // --- helpers ---

  /** First heading of a page (what DokuWiki stores as meta title), else the last id segment. */
  title(id: string): string {
    const m = mtime(this.wiki.wikiFN(id));
    if (m === false) return noNS(id);
    const c = this.titles.get(id);
    if (c && c.m === m) return c.t;
    let t = noNS(id);
    for (const call of parseToCalls(this.pages.raw(id), this.wiki.syntax)) {
      if (call[0] === 'header') {
        t = String(call[1][0]);
        break;
      }
    }
    this.titles.set(id, { m, t });
    return t;
  }

  perm(id: string, who: Identity): number {
    return this.acl.check(id, who);
  }

  canRead = (who: Identity) => (id: string) => this.perm(id, who) >= AUTH.READ;

  displayName(user: string): string {
    return (user && this.users.get(user)?.name) || user;
  }

  lister(who: Identity): PageLister {
    return {
      pagesUnder: (ns) => this.list.under(ns).filter(this.canRead(who)),
      title: (id) => this.title(id),
      start: this.wiki.start,
    };
  }

  render(id: string, text: string, req: Req): RenderedPage {
    const origin = this.origin(req);
    return renderText(this.wiki, id, text, this.base, this.lister(req.who), docuUrl(this.wiki, this.base) === this.base ? origin + this.base : docuUrl(this.wiki, this.base));
  }

  origin(req: Req): string {
    const h = req.raw.headers;
    const proto = (this.trustProxy && String(h['x-forwarded-proto'] ?? '').split(',')[0]) || 'http';
    const host = (this.trustProxy && h['x-forwarded-host']) || h.host || 'localhost';
    return `${proto}://${host}`;
  }

  pageUrl(id: string, params = ''): string {
    const p = this.wiki.idConf.useslash ? id.replace(/:/g, '/') : id;
    return `${this.base}${p.split('/').map(encodeURIComponent).join('/')}${params ? '?' + params : ''}`;
  }

  /** PageResolver for a trailing-colon namespace id */
  resolveStart(ns: string): string {
    const start = this.wiki.start;
    const tries = ns ? [`${ns}:${start}`, `${ns}:${noNS(ns)}`, ns] : [start];
    return tries.find((t) => this.pages.exists(t)) ?? tries[0];
  }

  breadcrumbs(id: string): Breadcrumb[] {
    const parts = id.split(':');
    const out: Breadcrumb[] = [];
    for (let i = 1; i < parts.length; i++) {
      const ns = parts.slice(0, i).join(':');
      const start = this.resolveStart(ns);
      out.push({ id: start, title: this.pages.exists(start) ? this.title(start) : parts[i - 1], exists: this.pages.exists(start) });
    }
    return out;
  }

  /** Children of a namespace as tree nodes, filtered by read permission. */
  treeLevel(ns: string, who: Identity): TreeNode[] {
    const prefix = ns ? ns + ':' : '';
    const pages: TreeNode[] = [];
    const spaces = new Map<string, TreeNode>();
    const read = this.canRead(who);
    for (const id of this.list.under(ns)) {
      const rest = id.slice(prefix.length);
      const i = rest.indexOf(':');
      if (i < 0) {
        if (read(id)) pages.push({ id, title: this.title(id), kind: 'page' });
      } else {
        const sub = prefix + rest.slice(0, i);
        if (!spaces.has(sub) && read(id)) {
          const start = this.resolveStart(sub);
          spaces.set(sub, { id: sub, title: this.pages.exists(start) && read(start) ? this.title(start) : noNS(sub), kind: 'ns' });
        }
      }
    }
    // A page next to a namespace of the same name is that namespace's start page: the folder row stands for both.
    const rows = pages.filter((n) => !(spaces.has(n.id) && this.resolveStart(n.id) === n.id));
    const byTitle = (a: TreeNode, b: TreeNode) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true });
    return [...[...spaces.values()].sort(byTitle), ...rows.sort(byTitle)];
  }

  tree(id: string, who: Identity): TreeNode[] {
    const root = this.treeLevel('', who);
    let level = root;
    const parts = id.split(':');
    for (let i = 1; i < parts.length; i++) {
      const ns = parts.slice(0, i).join(':');
      const node = level.find((n) => n.kind === 'ns' && n.id === ns);
      if (!node) break;
      node.children = this.treeLevel(ns, who);
      level = node.children;
    }
    return root;
  }

  fullTree(ns: string, who: Identity): TreeNode[] {
    return this.treeLevel(ns, who).map((n) => (n.kind === 'ns' ? { ...n, children: this.fullTree(n.id, who) } : n));
  }

  /** tpl_getMediaFile([':wiki:logo.svg', ':logo.svg', ':wiki:logo.png', ':logo.png']) */
  logoUrl(): string | null {
    for (const id of ['wiki:logo.svg', 'logo.svg', 'wiki:logo.png', 'logo.png']) {
      const f = this.wiki.mediaFN(id);
      const m = mtime(f);
      if (m) return `${this.baseUrl}/_media/${id.replace(/:/g, '/')}?v=${m}`;
    }
    return null;
  }

  shell(req: Req, id: string, action: string, pageTitle: string): Shell {
    const u = req.who.user ? this.users.get(req.who.user) : undefined;
    return {
      wikiTitle: String(this.wiki.conf.title || 'Wiki'),
      logoUrl: this.logoUrl(),
      prefs: req.who.user ? readPrefs(this.wiki.paths.metadir, req.who.user) : null,
      baseUrl: this.baseUrl,
      pageId: id,
      pageTitle,
      user: req.who.user ? { login: req.who.user, name: u?.name || req.who.user, isAdmin: this.acl.isAdmin(req.who) } : null,
      perm: id ? this.perm(id, req.who) : 0,
      breadcrumbs: id ? this.breadcrumbs(id) : [],
      tree: this.tree(id, req.who),
      action,
      messages: req.messages,
      csrf: this.signer.csrf(req.sid),
      canMove: !!id && this.canMove(id, req.who),
      ...accountShell(this, req, id, action),
    };
  }

  canMove(id: string, who: Identity): boolean {
    if (!this.wiki.pluginEnabled('move') || !this.pages.exists(id)) return false;
    if (this.perm(id, who) < AUTH.EDIT) return false;
    if (!Number(this.wiki.conf.useacl)) return true;
    return !!who.user && this.acl.isMember(this.wiki.plugin('move').allowrename ?? '@user', who.user, who.groups);
  }

  locker(req: Req): Locker {
    return { user: req.who.user, ip: req.ip, session: req.sid };
  }

  author(req: Req): Author {
    return { user: req.who.user, name: req.who.user ? this.users.get(req.who.user)?.name ?? null : null, ip: req.ip };
  }

  // --- request plumbing ---

  async handle(raw: IncomingMessage, res: ServerResponse) {
    const url = new URL(raw.url ?? '/', 'http://local');
    const cookies = parseCookies(raw.headers.cookie);
    const req: Req = {
      raw,
      res,
      url,
      query: url.searchParams,
      form: new URLSearchParams(),
      cookies,
      who: { user: '', groups: [] },
      userName: '',
      sid: '',
      setCookies: [],
      messages: [],
      ip: (this.trustProxy && String(raw.headers['x-forwarded-for'] ?? '').split(',')[0].trim()) || raw.socket.remoteAddress?.replace(/^::ffff:/, '') || '',
    };
    try {
      this.authenticate(req);
      this.git?.maybePull();
      if (raw.method === 'POST') {
        if (String(raw.headers['content-type'] ?? '').startsWith('multipart/form-data')) req.upload = await readUpload(raw, url);
        else req.form = await readForm(raw);
      }
      await this.route(req);
    } catch (e) {
      if (e instanceof HttpError) this.send(req, e.status, 'text/plain; charset=utf-8', e.message);
      else {
        console.error(e);
        if (!res.headersSent) this.send(req, 500, 'text/plain; charset=utf-8', 'Internal error');
      }
    }
  }

  authenticate(req: Req) {
    const sidCookie = req.cookies.KUDOSID;
    if (sidCookie && /^[\w-]{20,}$/.test(sidCookie)) req.sid = sidCookie;
    else {
      req.sid = newSid();
      req.setCookies.push(cookie('KUDOSID', req.sid, this.base, null));
    }
    const tok = req.cookies.KUDOAUTH;
    if (!tok) return;
    const user = this.signer.checkLogin(tok, (u) => this.users.get(u)?.pass);
    if (!user) {
      req.setCookies.push(cookie('KUDOAUTH', '', this.base, 0));
      return;
    }
    const u = this.users.get(user)!;
    req.who = { user, groups: u.grps };
  }

  send(req: Req, status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}) {
    const res = req.res;
    if (req.setCookies.length) res.setHeader('Set-Cookie', req.setCookies);
    res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(body);
  }

  html(req: Req, body: string, status = 200) {
    this.send(req, status, 'text/html; charset=utf-8', body, { 'Cache-Control': 'no-cache', 'Referrer-Policy': 'same-origin' });
  }

  redirect(req: Req, to: string, status = 303) {
    if (req.setCookies.length) req.res.setHeader('Set-Cookie', req.setCookies);
    req.res.writeHead(status, { Location: to });
    req.res.end();
  }

  json(req: Req, data: unknown, status = 200) {
    this.send(req, status, 'application/json; charset=utf-8', JSON.stringify(data));
  }

  checkCsrf(req: Req) {
    const tok = req.form.get('sectok') ?? '';
    if (tok !== this.signer.csrf(req.sid)) throw new HttpError(403, 'Security token expired, reload the page and try again.');
  }

  param(req: Req, name: string): string | null {
    return req.form.get(name) ?? req.query.get(name);
  }

  action(req: Req): string {
    let act = this.param(req, 'do') ?? '';
    if (!act) {
      for (const src of [req.form, req.query]) for (const k of src.keys()) {
        const m = /^do\[(\w+)\]$/.exec(k);
        if (m) act = m[1];
      }
    }
    return act.toLowerCase() || 'show';
  }

  async route(req: Req) {
    let path = req.url.pathname;
    if (!path.startsWith(this.base) && path + '/' !== this.base) throw new HttpError(404, 'Not found');
    path = path.slice(this.base.length - 1);
    if (path.startsWith('/assets/') || path.startsWith('/fonts/') || path.startsWith('/lib/images/') || path === '/favicon.ico') return this.static(req, path);
    if (path.startsWith('/_media/')) return this.mediaFile(req, pathToId(path.slice(8)));
    if (path === '/lib/exe/fetch.php') return this.mediaFile(req, req.query.get('media') ?? '');
    if (path.startsWith('/_detail/')) return this.redirect(req, `${this.base}_media/${path.slice(9)}`, 302);
    if (path === '/lib/exe/detail.php') return this.redirect(req, `${this.base}_media/${(req.query.get('media') ?? '').replace(/:/g, '/')}`, 302);
    if (path.startsWith('/_export/')) {
      const [, , fmt, ...rest] = path.split('/');
      return this.exportPage(req, fmt, this.wiki.cleanID(pathToId(rest.join('/'))));
    }
    for (const p of this.plugins) if (await p.handle(this, req, path)) return;
    if (path === '/api' || path.startsWith('/api/')) return serveRest(this, req, path.slice(4));

    let rawId = this.param(req, 'id');
    if (rawId === null) {
      if (path === '/doku.php' || path === '/' || path === '/index.php') rawId = '';
      else if (path.startsWith('/doku.php/')) rawId = pathToId(path.slice(10));
      else rawId = pathToId(path.slice(1));
    }
    let id: string;
    if (rawId === '' ) id = this.wiki.start;
    else if (rawId.endsWith(':') || rawId.endsWith('/')) id = this.resolveStart(this.wiki.cleanID(rawId.replace(/[:/]+$/, '')));
    else id = this.wiki.cleanID(rawId);
    if (!id) id = this.wiki.start;
    return this.dispatch(req, id, this.action(req));
  }

  async dispatch(req: Req, id: string, act: string) {
    if (await accountDispatch(this, req, id, act)) return;
    switch (act) {
      case 'show':
        return this.show(req, id);
      case 'edit':
      case 'create':
        return this.edit(req, id);
      case 'save':
        return this.save(req, id);
      case 'preview':
        return this.edit(req, id, true);
      case 'cancel':
      case 'draftdel':
        unlock(this.wiki, id, this.locker(req));
        return this.redirect(req, this.pageUrl(id));
      case 'move':
      case 'rename':
        return this.move(req, id);
      case 'revisions':
        return this.revisions(req, id);
      case 'diff':
        return this.diff(req, id);
      case 'search':
        return this.searchPage(req, id);
      case 'recent':
        return this.recent(req, id);
      case 'index':
        return this.index(req, id);
      case 'media':
      case 'mediamanager':
        return this.mediaManager(req, id);
      case 'login':
        return this.login(req, id);
      case 'logout':
        req.setCookies.push(cookie('KUDOAUTH', '', this.base, 0));
        unlock(this.wiki, id, this.locker(req));
        return this.redirect(req, this.pageUrl(id));
      case 'export_raw':
        return this.exportPage(req, 'raw', id);
      case 'export_code':
        return this.exportPage(req, 'code', id);
      default:
        return this.show(req, id);
    }
  }

  denied(req: Req, id: string) {
    if (!req.who.user) return this.redirect(req, this.pageUrl(id, 'do=login'), 303);
    return this.html(req, views.denied(this.shell(req, id, 'denied', 'Permission denied')), 403);
  }

  // --- actions ---

  show(req: Req, id: string) {
    const perm = this.perm(id, req.who);
    if (perm < AUTH.READ) return this.denied(req, id);
    const rev = Number(req.query.get('rev') ?? 0) || 0;
    const exists = this.pages.exists(id, rev);
    const title = exists ? this.title(id) : noNS(id);
    const shell = this.shell(req, id, 'show', title);
    if (!exists) {
      const body = views.notFound(shell, rev ? 'This revision' : 'This page');
      return this.html(req, body, 404);
    }
    if (!rev && !existsSync(this.wiki.lockFN(id)) && this.mover.pending(id)) this.mover.applyPending(id, this.author(req));
    const text = this.pages.raw(id, rev);
    const r = this.render(id, text, req);
    const info = this.pages.changelog(id).currentRevisionInfo();
    const lockedBy = checkLock(this.wiki, id, this.locker(req));
    const view: PageView = {
      html: this.sectionButtons(r, id, perm >= AUTH.EDIT && !rev),
      toc: r.tocVisible ? r.toc.map((t) => ({ id: t.link.slice(1), title: t.title, level: t.level })) : [],
      exists,
      rev: rev || null,
      lastModified: info ? info.date : (mtime(this.wiki.wikiFN(id)) || null),
      lastEditor: info ? this.displayName(info.user) || info.ip : null,
      lockedBy: lockedBy ? this.displayName(lockedBy) : null,
    };
    this.html(req, views.page(shell, view));
  }

  sectionButtons(r: RenderedPage, id: string, editable: boolean): string {
    const edits = new Map(r.sectionEdits.map((e) => [e.secid, e]));
    const lastmod = mtime(this.wiki.wikiFN(id)) || '';
    return r.html.replace(/<!-- EDIT(\d+) -->/g, (_m, n) => {
      const e = edits.get(Number(n));
      if (!editable || !e || !e.name) return '';
      const q = new URLSearchParams({ do: 'edit', rev: String(lastmod), summary: `[${e.name}] `, target: e.target, hid: e.hid, range: e.range });
      return `<div class="secedit editbutton_${e.target} editbutton_${e.secid}"><a href="${this.pageUrl(id)}?${views.esc(q.toString())}" class="secedit-btn" title="${views.esc(e.name)}">Edit</a></div>`;
    });
  }

  edit(req: Req, id: string, preview = false) {
    const exists = this.pages.exists(id);
    const perm = this.perm(id, req.who);
    if (perm < (exists ? AUTH.EDIT : AUTH.CREATE)) return this.denied(req, id);
    const lockedBy = checkLock(this.wiki, id, this.locker(req));
    if (lockedBy) {
      req.messages.push({ level: 'error', text: `This page is currently being edited by ${this.displayName(lockedBy)}.` });
      return this.show(req, id);
    }
    lock(this.wiki, id, this.locker(req));
    // Section edit links carry rev=<lastmod>, which means the current revision.
    let rev = Number(this.param(req, 'rev') ?? 0) || 0;
    if (rev === mtime(this.wiki.wikiFN(id))) rev = 0;
    const range = this.param(req, 'range');
    let text = req.form.get('wikitext');
    let section: EditView['section'] = null;
    if (text === null) {
      if (!exists) text = '';
      else if (range) text = this.slices(id, range, rev)[1];
      else text = this.pages.raw(id, rev);
    }
    if (range) {
      const [a, b] = range.split('-');
      section = { start: Number(a) || 0, end: Number(b) || 0 };
    }
    let summary = this.param(req, 'summary') ?? '';
    if (!summary) {
      if (rev) summary = `old revision restored (${new Date(rev * 1000).toISOString().slice(0, 16).replace('T', ' ')})`;
      else if (!exists) summary = 'created';
    }
    const view: EditView = {
      text,
      docJson: JSON.stringify(parseDoc(text, this.wiki.syntax)),
      rev: rev || null,
      section,
      summary,
      lockExpires: Math.floor(Date.now() / 1000) + Number(this.wiki.conf.locktime ?? 900),
      dateAtLoad: Number(this.param(req, 'date') ?? 0) || mtime(this.wiki.wikiFN(id)) || 0,
    };
    if (preview) view.preview = this.render(id, text, req).html.replace(/<!-- EDIT\d+ -->/g, '');
    const shell = this.shell(req, id, 'edit', exists ? this.title(id) : noNS(id));
    this.html(req, views.edit(shell, view));
  }

  /** rawWikiSlices(): range positions are 1-based offsets into the page text */
  slices(id: string, range: string, rev = 0): [string, string, string] {
    const text = this.pages.raw(id, rev);
    const [a, b] = range.split('-');
    const from = Number(a) ? Number(a) - 1 : 0;
    const to = Number(b) ? Number(b) - 1 : text.length;
    return [text.slice(0, from), text.slice(from, to), text.slice(to)];
  }

  save(req: Req, id: string) {
    if (req.raw.method !== 'POST') return this.redirect(req, this.pageUrl(id, 'do=edit'));
    this.checkCsrf(req);
    const exists = this.pages.exists(id);
    if (this.perm(id, req.who) < (exists ? AUTH.EDIT : AUTH.CREATE)) return this.denied(req, id);
    const lockedBy = checkLock(this.wiki, id, this.locker(req));
    if (lockedBy) {
      req.messages.push({ level: 'error', text: `Not saved: ${this.displayName(lockedBy)} is editing this page.` });
      return this.edit(req, id);
    }
    const date = Number(req.form.get('date') ?? 0);
    const current = mtime(this.wiki.wikiFN(id)) || 0;
    if (exists && date && date !== current) {
      req.messages.push({ level: 'error', text: 'Someone else changed this page while you were editing. Your text is below; copy your changes and reload to merge them.' });
      return this.edit(req, id);
    }
    let text = (req.form.get('wikitext') ?? '').replace(/\r\n?/g, '\n');
    const range = req.form.get('range');
    if (range && exists) {
      const [pre, , suf] = this.slices(id, range);
      text = con(pre, text, suf);
    }
    if (apiFor(this).wordblocked(` ${text}  `)) {
      req.messages.push({ level: 'error', text: 'Your change was not saved because it contains blocked text (spam).' });
      return this.edit(req, id);
    }
    const rev = Number(req.form.get('rev') ?? 0) || 0;
    const revertFrom = rev && rev !== current && !range ? rev : 0;
    this.pages.save(id, text, (req.form.get('summary') ?? '').trim(), this.author(req), { minor: req.form.get('minor') === '1', revertFrom });
    unlock(this.wiki, id, this.locker(req));
    const hid = req.form.get('hid');
    this.redirect(req, this.pageUrl(id) + (hid ? '#' + encodeURIComponent(hid) : ''));
  }

  backlinks(id: string, who: Identity): string[] {
    const read = this.canRead(who);
    return this.list.all().filter((p) => p !== id && read(p) && rewriteLinks(this.pages.raw(p), { id: p, origID: p, pageMoves: [[id, id + '\u0000']], mediaMoves: [], conf: this.wiki.conf, idConf: this.wiki.idConf, exists: (x) => this.pages.exists(x) }, this.wiki.syntax) !== this.pages.raw(p));
  }

  move(req: Req, id: string) {
    if (!this.canMove(id, req.who)) return this.denied(req, id);
    let error: string | null = null;
    let newId = id;
    if (req.raw.method === 'POST') {
      this.checkCsrf(req);
      newId = this.wiki.cleanID(req.form.get('newid') ?? '');
      const locked = checkLock(this.wiki, id, this.locker(req)) || (existsSync(this.wiki.lockFN(id)) && 'yourself');
      if (!newId) error = 'Please enter a new page name.';
      else if (locked) error = `The page is locked for editing by ${locked === 'yourself' ? 'you' : this.displayName(locked)}. Finish or cancel that edit first.`;
      else if (this.perm(newId, req.who) < AUTH.CREATE) error = `You may not create pages at ${newId}.`;
      else {
        const r = this.mover.movePage(id, newId, this.author(req), this.list.all());
        this.list.invalidate();
        if (r.ok) return this.redirect(req, this.pageUrl(newId));
        error = r.error ?? 'The page could not be moved.';
      }
    }
    const shell = this.shell(req, id, 'move', `Move ${this.title(id)}`);
    this.html(req, views.rename(shell, { newId, error, backlinks: this.backlinks(id, req.who) }), error ? 400 : 200);
  }

  revisions(req: Req, id: string) {
    if (this.perm(id, req.who) < AUTH.READ) return this.denied(req, id);
    const log = this.pages.changelog(id);
    const all = log.allRevisions().slice(0, 500);
    const exists = this.pages.exists(id);
    const rows: RevisionRow[] = all.map((r, i) => ({
      date: r.date,
      type: r.type as RevisionRow['type'],
      user: this.displayName(r.user) || r.ip,
      summary: r.sum,
      sizechange: r.sizechange ?? 0,
      current: i === 0 && exists,
    }));
    const shell = this.shell(req, id, 'revisions', `${this.title(id)}: revisions`);
    this.html(req, views.revisions(shell, rows));
  }

  diff(req: Req, id: string) {
    if (this.perm(id, req.who) < AUTH.READ) return this.denied(req, id);
    const log = this.pages.changelog(id);
    const cur = log.currentRevisionInfo();
    const curDate = cur ? cur.date : 0;
    const pair = req.query.getAll('rev2[]').concat(req.query.getAll('rev2[0]'), req.query.getAll('rev2[1]')).map(Number).filter(Boolean);
    let l: number;
    let r: number;
    if (pair.length >= 2) [l, r] = [Math.min(pair[0], pair[1]), Math.max(pair[0], pair[1])];
    else {
      const rev = Number(req.query.get('rev') ?? 0);
      r = curDate;
      if (rev) l = rev;
      else {
        const revs = log.allRevisions();
        l = revs[1]?.date ?? 0;
      }
    }
    const text = (d: number) => (d && d !== curDate ? this.pages.raw(id, d) : d === curDate ? this.pages.raw(id) : '');
    const label = (d: number) => (d ? formatDateTime(d) + (d === curDate ? ' (current)' : '') : 'empty');
    const view: DiffView = {
      left: { rev: l || null, label: label(l) },
      right: { rev: r === curDate ? null : r, label: label(r) },
      lines: lineDiff(text(l), text(r)),
    };
    const mode = req.query.get('difftype') === 'inline' ? 'inline' : 'sidebyside';
    const shell = this.shell(req, id, 'diff', `${this.title(id)}: differences`);
    this.html(req, views.diff(shell, view, mode));
  }

  searchPage(req: Req, id: string) {
    const q = this.param(req, 'q') ?? this.param(req, 'id') ?? '';
    const hits = this.search.search(q, this.canRead(req.who));
    const shell = this.shell(req, id, 'search', q ? `Search: ${q}` : 'Search');
    this.html(req, views.search(shell, q, hits));
  }

  recent(req: Req, id: string) {
    const show = req.query.get('show_changes');
    const filter: views.RecentFilter = show === 'pages' ? 'pages' : show === 'media' ? 'media' : 'both';
    const read = this.canRead(req.who);
    const rows: RecentRow[] = [];
    const seen = new Set<string>();
    const take = (list: RevInfo[], media: boolean) => {
      for (const r of list) {
        const key = (media ? 'm:' : 'p:') + r.id;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!read(media ? r.id : r.id)) continue;
        rows.push({ id: r.id, title: media ? r.id : this.pages.exists(r.id) ? this.title(r.id) : noNS(r.id), date: r.date, type: r.type as RecentRow['type'], user: this.displayName(r.user) || r.ip, summary: r.sum, sizechange: r.sizechange ?? 0, media });
      }
    };
    if (filter !== 'media') take(readGlobalChanges(this.wiki.paths.changelog, 2000), false);
    if (filter !== 'pages') take(readGlobalChanges(this.wiki.paths.mediaChangelog, 1000), true);
    rows.sort((a, b) => b.date - a.date);
    const shell = this.shell(req, id, 'recent', 'Recent changes');
    this.html(req, views.recent(shell, rows.slice(0, 200), filter));
  }

  index(req: Req, id: string) {
    const shell = this.shell(req, id, 'index', 'Sitemap');
    this.html(req, views.index(shell, this.fullTree('', req.who)));
  }

  async mediaManager(req: Req, id: string) {
    let ns = this.wiki.cleanID(req.query.get('ns') ?? (getNS(id) || ''));
    if (this.perm(ns ? ns + ':*' : '*', req.who) < AUTH.READ) return this.denied(req, id);
    if (req.raw.method === 'POST' && req.upload) {
      const f = req.upload;
      if (f.fields.get('sectok') !== this.signer.csrf(req.sid)) throw new HttpError(403, 'Security token expired, reload the page and try again.');
      ns = this.wiki.cleanID(f.fields.get('ns') ?? ns);
      const name = (f.fields.get('mediaid') || f.filename || '').trim();
      const mid = this.wiki.cleanID((ns ? ns + ':' : '') + name);
      const auth = this.perm(mid, req.who);
      const r = this.media.save(mid, f.data, f.fields.get('ow') === '1', auth, this.author(req));
      req.messages.push(r.ok ? { level: 'success', text: `Uploaded ${r.id}.` } : { level: 'error', text: r.error });
    }
    const dir = join(this.wiki.paths.mediadir, ns.replace(/:/g, '/'));
    const items: MediaItem[] = [];
    const namespaces: string[] = [];
    if (existsSync(dir)) {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        const name = decodeFN(e.name, this.wiki.idConf);
        const mid = ns ? `${ns}:${name}` : name;
        if (e.isDirectory()) {
          namespaces.push(mid);
          continue;
        }
        const st = statSync(join(dir, e.name));
        const mt = this.wiki.mimetype(name);
        items.push({ id: mid, name, size: st.size, mtime: Math.floor(st.mtimeMs / 1000), mime: mt.type || 'application/octet-stream', isImage: /^image\/(png|jpe?g|gif|webp|svg)/.test(String(mt.type)), thumbTok: this.mediaToken(mid, 480, 0) });
      }
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    namespaces.sort();
    const shell = this.shell(req, id, 'media', 'Media files');
    this.html(req, views.media(shell, { ns, namespaces, items }));
  }

  login(req: Req, id: string) {
    if (req.raw.method === 'POST') {
      this.checkCsrf(req);
      const u = (req.form.get('u') ?? '').trim();
      const p = req.form.get('p') ?? '';
      if (u && this.users.checkPass(u, p)) {
        const days = req.form.get('r') ? 365 : 1;
        req.setCookies.push(cookie('KUDOAUTH', this.signer.loginToken(u, this.users.get(u)!.pass, days), this.base, req.form.get('r') ? days * 86400 : null));
        return this.redirect(req, this.pageUrl(id));
      }
      req.messages.push({ level: 'error', text: 'Wrong user name or password.' });
      const shell = this.shell(req, id, 'login', 'Log in');
      return this.html(req, views.login(shell, u), 401);
    }
    const shell = this.shell(req, id, 'login', 'Log in');
    this.html(req, views.login(shell));
  }

  exportPage(req: Req, fmt: string, id: string) {
    if (this.perm(id, req.who) < AUTH.READ) return this.denied(req, id);
    if (!this.pages.exists(id)) throw new HttpError(404, 'Not found');
    const text = this.pages.raw(id, Number(req.query.get('rev') ?? 0) || 0);
    if (fmt === 'code') {
      const n = Number(req.query.get('codeblock') ?? 0);
      const blocks = parseToCalls(text, this.wiki.syntax).filter((c) => c[0] === 'code' || c[0] === 'file');
      const b = blocks[n];
      if (!b) throw new HttpError(404, 'Not found');
      const name = String(b[1][2] ?? 'snippet.txt');
      return this.send(req, 200, 'text/plain; charset=utf-8', String(b[1][0]).replace(/^\n/, '').replace(/\n$/, ''), { 'Content-Disposition': `attachment; filename="${name.replace(/["\\]/g, '_')}"` });
    }
    this.send(req, 200, 'text/plain; charset=utf-8', text);
  }

  /** media_get_token() */
  mediaToken(id: string, w: number, h: number): string {
    return mediaToken((this.cookieSalt ??= cookieSalt(this.wiki.paths.metadir)), id, w, h);
  }

  /** lib/exe/fetch.php: resized copies need DokuWiki's token; external media redirect (fetchsize is not supported). */
  async mediaFile(req: Req, rawId: string) {
    const w = Number(req.query.get('w') ?? 0) || 0;
    const h = Number(req.query.get('h') ?? 0) || 0;
    if (mediaIsExternal(rawId)) {
      if (this.mediaToken(rawId, w, h) !== req.query.get('tok')) throw new HttpError(412, 'Precondition Failed');
      return this.redirect(req, rawId, 302);
    }
    const id = this.wiki.cleanID(rawId);
    if (!id) throw new HttpError(404, 'Not found');
    if ((w || h) && this.mediaToken(id, w, h) !== req.query.get('tok')) throw new HttpError(412, 'Precondition Failed');
    if (this.perm(id, req.who) < AUTH.READ) throw new HttpError(403, 'Forbidden');
    const rev = Number(req.query.get('rev') ?? 0) || 0;
    let file = this.wiki.mediaFN(id, rev);
    if (!existsSync(file)) throw new HttpError(404, 'Not found');
    const mt = this.wiki.mimetype(id);
    const type = mt.type || 'application/octet-stream';
    if ((w || h) && type.startsWith('image/') && type !== 'image/svg+xml' && mt.ext) {
      file = await modImage(this.wiki.io, this.wiki.paths.cachedir, file, mt.ext, w, h, Boolean(w && h), Number(this.wiki.conf.jpg_quality) || 70);
    }
    const st = statSync(file);
    const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    if (req.raw.headers['if-none-match'] === etag) {
      req.res.writeHead(304, { ETag: etag });
      return req.res.end();
    }
    const headers: Record<string, string> = {
      'Content-Type': type,
      'Content-Length': String(st.size),
      ETag: etag,
      'Last-Modified': st.mtime.toUTCString(),
      'Cache-Control': 'private, max-age=0, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
    };
    const inline = /^(image\/(png|jpe?g|gif|webp)|video\/|audio\/|application\/pdf|text\/plain)/.test(type) && !mt.download;
    headers['Content-Disposition'] = `${inline ? 'inline' : 'attachment'}; filename="${noNS(id).replace(/["\\]/g, '_')}"`;
    if (type === 'image/svg+xml') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'";
    req.res.writeHead(200, headers);
    if (req.raw.method === 'HEAD') return req.res.end();
    createReadStream(file).pipe(req.res);
  }

  static(req: Req, path: string) {
    const file = normalize(join(PUBLIC, decodeURIComponent(path)));
    if (!file.startsWith(PUBLIC + '/') || !existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, 'Not found');
    const type = STATIC_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    req.res.writeHead(200, { 'Content-Type': type, 'Cache-Control': path.startsWith('/assets/') && req.query.has('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=300' });
    createReadStream(file).pipe(req.res);
  }
}

/** URL path (useslash) to a raw page id */
function pathToId(p: string): string {
  try {
    p = decodeURIComponent(p);
  } catch {}
  return p.replace(/\//g, ':');
}

function con(pre: string, text: string, suf: string): string {
  if (pre !== '' && !pre.endsWith('\n') && !text.startsWith('\n')) pre += '\n';
  if (suf !== '' && !text.endsWith('\n') && !suf.startsWith('\n')) text += '\n';
  return pre + text + suf;
}

export function cookie(name: string, value: string, path: string, maxAge: number | null): string {
  let c = `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; SameSite=Lax`;
  if (maxAge !== null) c += `; Max-Age=${maxAge}`;
  return c;
}

/** Multipart parsing through the WHATWG Request in Node's fetch implementation. */
async function readUpload(raw: IncomingMessage, url: URL): Promise<Upload> {
  const limit = 64 * 1024 * 1024;
  if (Number(raw.headers['content-length'] ?? 0) > limit) throw new HttpError(413, 'File too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of raw) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'File too large');
    chunks.push(c);
  }
  const fd = await new Request(url, { method: 'POST', headers: { 'content-type': String(raw.headers['content-type']) }, body: Buffer.concat(chunks) }).formData();
  const fields = new Map<string, string>();
  let filename = '';
  let data = Buffer.alloc(0);
  for (const [k, v] of fd) {
    if (typeof v === 'string') fields.set(k, v);
    else if (k === 'upload') {
      filename = v.name;
      data = Buffer.from(await v.arrayBuffer());
    }
  }
  return { fields, filename, data };
}

/** Request body that handle() left unread (JSON, raw uploads). */
export async function readBody(raw: IncomingMessage, limit = 64 * 1024 * 1024): Promise<Buffer> {
  if (Number(raw.headers['content-length'] ?? 0) > limit) throw new HttpError(413, 'Request too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of raw) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'Request too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readForm(raw: IncomingMessage): Promise<URLSearchParams> {
  const type = String(raw.headers['content-type'] ?? '');
  if (!type.startsWith('application/x-www-form-urlencoded')) return new URLSearchParams();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of raw) {
    size += c.length;
    if (size > 16 * 1024 * 1024) throw new HttpError(413, 'Request too large');
    chunks.push(c);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

