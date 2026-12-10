// DokuWiki's remote API (version 14) at lib/exe/jsonrpc.php, ported from
// inc/Remote/JsonRpcServer.php, Api.php, ApiCore.php and LegacyApiCore.php as
// a thin adapter over the core operations in server/api.ts. Accepts JSON-RPC
// 1.0/1.1/2.0 envelopes and the simplified jsonrpc.php/<method> form, and
// honors $conf['remote'] and $conf['remoteuser'] like DokuWiki.

import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { readBody, type App, type Req, type ServerPlugin } from '../server/app.ts';
import { ApiError, apiFor, authenticateApi, callerFor, type Api, type Caller, type Media, type Page } from '../server/api.ts';
import { hsc } from '../render/xhtml.ts';
import type { RenderedPage } from '../render/page.ts';
import { AUTH } from '../auth/acl.ts';

const API_VERSION = 14;

class RemoteError extends Error {
  code: number;
  /** AccessDeniedException: reported as -32603/-32604 by JsonRpcServer::call() */
  denied: boolean;
  /** RemoteExceptions answer 400; other exceptions keep the status */
  remote: boolean;
  constructor(message: string, code: number, opts: { denied?: boolean; remote?: boolean } = {}) {
    super(message);
    this.code = code;
    this.denied = opts.denied ?? false;
    this.remote = opts.remote ?? true;
  }
}

const denied = (message: string, code: number) => new RemoteError(message, code, { denied: true });

// ApiError reasons to DokuWiki's RemoteException codes
const CODES: Record<string, number> = { id: 131, page: 121, empty: 132, locked: 133, blocked: 134, media: 221, mediaid: 231, emptyfile: 235, save: 236, inuse: 232, delete: 233 };

function remoteError(e: ApiError): RemoteError {
  // the specific AccessDeniedException codes (111, 114, 211, 212) never reach the client
  if (e.reason === 'perm') return denied(e.message, 111);
  if (e.reason === 'nouser') return new RemoteError(e.message, 1, { remote: false });
  if (e.reason === 'save') return new RemoteError('Failed to save media: ' + e.message, 236);
  return new RemoteError(e.message, CODES[e.reason] ?? 1);
}

// --- PHP argument juggling ---

const str = (v: unknown): string => (v === null || v === undefined || v === false ? '' : v === true ? '1' : typeof v === 'object' ? 'Array' : String(v));
const num = (v: unknown): number => {
  if (typeof v === 'number') return Math.trunc(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = parseFloat(str(v));
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};
const bool = (v: unknown): boolean => !(v === null || v === undefined || v === false || v === 0 || v === '' || v === '0' || (Array.isArray(v) && v.length === 0));
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);
const obj = (v: unknown): Record<string, any> => (v && typeof v === 'object' ? (v as Record<string, any>) : {});
/** (float) cast of a version string */
const phpFloat = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'boolean' ? Number(v) : parseFloat(str(v)) || 0);

/** array_diff() keeps keys, so a gap makes json_encode() emit an object */
function arrayDiff(a: unknown[], b: unknown[]): unknown[] | Record<string, unknown> {
  const drop = new Set(b.map(str));
  const kept = a.map((v, i) => [i, v] as const).filter(([, v]) => !drop.has(str(v)));
  return kept.every(([i], j) => i === j) ? kept.map(([, v]) => v) : Object.fromEntries(kept);
}

// IXR\DataType\Date and Base64 have no public properties
const xmlrpcObject = () => ({});

interface Ctx {
  app: App;
  api: Api;
  c: Caller;
  req: Req;
}

interface Arg {
  name: string;
  optional?: boolean;
  def?: unknown;
}

interface Method {
  cls: 'ApiCore' | 'LegacyApiCore' | '';
  php: string;
  args: Arg[];
  public?: boolean;
  fn: (x: Ctx, a: any[]) => unknown;
}

const req = (name: string): Arg => ({ name });
const opt = (name: string, def: unknown): Arg => ({ name, optional: true, def });

function wikiVersion(app: App): string {
  const v = join(app.wiki.root, 'VERSION');
  if (existsSync(v)) return `Release ${readFileSync(v, 'utf8').trim()}`;
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  return `kudowiki ${pkg.version}`;
}

/** DokuWiki's raw renderer output carries section edit data as JSON comments */
export function dokuSectionEdits(r: RenderedPage): string {
  const edits = new Map(r.sectionEdits.map((e) => [e.secid, e]));
  return r.html.replace(/<!-- EDIT(\d+) -->/g, (_m, n) => {
    const e = edits.get(Number(n));
    return e ? `<!-- EDIT${hsc(phpJson(e))} -->` : '';
  });
}

/** json_encode() defaults: escaped slashes and \u escapes for non-ASCII */
function phpJson(v: unknown): string {
  return JSON.stringify(v)
    .replace(/\//g, '\\/')
    .replace(/[\u007f-￿]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

function login(x: Ctx, user: unknown, pass: unknown): boolean | number {
  const { app, req } = x;
  if (!Number(app.wiki.conf.useacl)) return 0;
  const u = str(user);
  const p = str(pass);
  const base = app.base;
  if (u && p && app.users.checkPass(u, p)) {
    req.setCookies.push(`KUDOAUTH=${encodeURIComponent(app.signer.loginToken(u, app.users.get(u)!.pass, 1))}; Path=${base}; HttpOnly; SameSite=Lax`);
    req.who = { user: u, groups: app.users.get(u)!.grps };
    return true;
  }
  req.setCookies.push(`KUDOAUTH=; Path=${base}; HttpOnly; SameSite=Lax; Max-Age=0`);
  return false;
}

function logoff(x: Ctx): number {
  if (!Number(x.app.wiki.conf.useacl)) return 0;
  x.req.setCookies.push(`KUDOAUTH=; Path=${x.app.base}; HttpOnly; SameSite=Lax; Max-Age=0`);
  return 1;
}

/** ApiCore::listPages(): DokuWiki's depth is off by one for the root namespace */
function listPages(x: Ctx, ns: unknown, depth: unknown, hash: unknown): Page[] {
  const n = x.api.cleanID(ns);
  if (n === '' && depth === 0) return x.api.allPages(x.c, bool(hash));
  const d0 = num(depth);
  const D = d0 ? d0 + (n.split(':').length - 1) + 1 : 0;
  if (D <= 0) return x.api.listPages(x.c, n, 0, bool(hash));
  const d = D - (n ? n.split(':').length : 0);
  return d > 0 ? x.api.listPages(x.c, n, d, bool(hash)) : [];
}

/** ApiCore::listMedia(): search_media counts slashes of the directory path */
function listMedia(x: Ctx, ns: unknown, pattern: unknown, depth: unknown, hash: unknown): Media[] {
  const n = x.api.cleanID(ns);
  const D = num(depth);
  const d = bool(depth) ? Math.max(1, D - Math.max(n ? n.split(':').length : 0, 1) + 1) : 0;
  return x.api.listMedia(x.c, n, str(pattern), d, bool(hash));
}

function saveMedia(x: Ctx, media: unknown, b64: unknown, overwrite: unknown): boolean {
  const id = x.api.cleanID(media);
  if (id === '') throw new RemoteError('Empty or invalid media ID given', 231);
  const clean = str(b64).replace(/[\n\r]/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/ /g, '+');
  if (/[^A-Za-z0-9+/=]/.test(clean) || /=[^=]/.test(clean)) throw new RemoteError('Invalid base64 encoded data', 234);
  x.api.saveMedia(x.c, id, Buffer.from(clean, 'base64'), bool(overwrite));
  return true;
}

function savePage(x: Ctx, page: unknown, text: unknown, summary: unknown, minor: unknown): boolean {
  x.api.save(x.c, page, str(text), { summary: str(summary), minor: bool(minor), perm: AUTH.EDIT });
  return true;
}

function appendPage(x: Ctx, page: unknown, text: unknown, summary: unknown, minor: unknown): boolean {
  const current = x.api.text(x.c, page);
  return savePage(x, page, current + str(text), summary, minor);
}

/** legacy wrappers turn a missing page into an empty string */
function orEmpty(f: () => string): string {
  try {
    return f();
  } catch (e) {
    if (e instanceof ApiError && e.reason === 'page') return '';
    throw e;
  }
}

function createUser(x: Ctx, struct: unknown): boolean {
  const { app, api, c } = x;
  if (!api.isAdmin(c)) throw denied('Only admins are allowed to create users', 114);
  const s = obj(struct);
  const user = app.acl.clean(str(s.user)).trim();
  const name = str(s.name).replace(/[\x00-\x1f:<>&%,;]+/g, '').trim();
  const mail = str(s.mail).replace(/[\x00-\x1f:<>&%,;]+/g, '').trim();
  if (user === '') throw new RemoteError('empty or invalid user', 401);
  if (name === '') throw new RemoteError('empty or invalid user name', 402);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new RemoteError('empty or invalid mail address', 403);
  const groups = Array.isArray(s.groups) && s.groups.length ? s.groups.map(str) : [String(app.wiki.conf.defaultgroup || 'user')];
  const pass = str(s.password) || Math.random().toString(36).slice(2, 10);
  return app.users.create({ login: user, pass, name, mail, grps: groups });
}

function deleteUsers(x: Ctx, names: unknown): boolean {
  if (!x.api.isAdmin(x.c)) throw denied('Only admins are allowed to delete users', 114);
  let n = 0;
  for (const u of list(names)) if (x.app.users.delete(str(u))) n++;
  return n > 0;
}

const pageEntry = (p: Page) => ({ id: p.id, perms: p.permission, size: p.size, lastModified: xmlrpcObject() });
const changeEntry = (x: Ctx, media: boolean) => (r: { id: string; revision: number; author: string }) => ({
  name: r.id,
  lastModified: xmlrpcObject(),
  author: r.author,
  version: r.revision,
  perms: media ? x.api.mediaPerm(x.c, r.id) : x.api.perm(x.c, r.id),
  size: fileSize(media ? x.app.wiki.mediaFN(r.id) : x.app.wiki.wikiFN(r.id)),
});

function fileSize(f: string): number | false {
  try {
    return statSync(f).size;
  } catch {
    return false;
  }
}

function writable(f: string): boolean {
  try {
    accessSync(f, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const core = (php: string, args: Arg[], fn: Method['fn'], pub = false): Method => ({ cls: 'ApiCore', php, args, fn, public: pub });
const legacy = (php: string, args: Arg[], fn: Method['fn'], pub = false): Method => ({ cls: 'LegacyApiCore', php, args, fn, public: pub });

const METHODS: Record<string, Method> = {
  'core.getAPIVersion': core('getAPIVersion', [], () => API_VERSION, true),
  'core.getWikiVersion': { cls: '', php: 'getVersion', args: [], fn: (x) => wikiVersion(x.app) },
  'core.getWikiTitle': core('getWikiTitle', [], (x) => x.app.wiki.conf.title, true),
  'core.getWikiTime': core('getWikiTime', [], () => Math.floor(Date.now() / 1000)),
  'core.login': core('login', [req('user'), req('pass')], (x, [u, p]) => login(x, u, p), true),
  'core.logoff': core('logoff', [], (x) => logoff(x)),
  'core.whoAmI': core('whoAmI', [], (x) => x.api.user(x.c)),
  'core.aclCheck': core('aclCheck', [req('page'), opt('user', ''), opt('groups', [])], (x, [page, user, groups]) =>
    x.api.aclCheck(x.c, page, str(user), Array.isArray(groups) ? groups.map(str) : groups && typeof groups === 'object' ? Object.values(groups).map(str) : str(groups))),
  'core.listPages': core('listPages', [opt('namespace', ''), opt('depth', 1), opt('hash', false)], (x, [ns, depth, hash]) => listPages(x, ns, depth, hash)),
  'core.searchPages': core('searchPages', [req('query')], (x, [q]) => x.api.search(x.c, str(q))),
  'core.getRecentPageChanges': core('getRecentPageChanges', [opt('timestamp', 0)], (x, [ts]) => x.api.recent(x.c, num(ts))),
  'core.getPage': core('getPage', [req('page'), opt('rev', 0)], (x, [page, rev]) => x.api.text(x.c, page, num(rev))),
  'core.getPageHTML': core('getPageHTML', [req('page'), opt('rev', 0)], (x, [page, rev]) => dokuSectionEdits(x.api.html(x.c, page, num(rev)))),
  'core.getPageInfo': core('getPageInfo', [req('page'), opt('rev', 0), opt('author', false), opt('hash', false)], (x, [page, rev, author, hash]) =>
    x.api.info(x.c, page, num(rev), bool(author), bool(hash))),
  'core.getPageHistory': core('getPageHistory', [req('page'), opt('first', 0)], (x, [page, first]) => x.api.history(x.c, page, num(first))),
  'core.getPageLinks': core('getPageLinks', [req('page')], (x, [page]) => x.api.links(x.c, page)),
  'core.getPageBackLinks': core('getPageBackLinks', [req('page')], (x, [page]) => x.api.backlinks(x.c, page)),
  'core.lockPages': core('lockPages', [req('pages')], (x, [pages]) => x.api.lockPages(x.c, list(pages))),
  'core.unlockPages': core('unlockPages', [req('pages')], (x, [pages]) => x.api.unlockPages(x.c, list(pages))),
  'core.savePage': core('savePage', [req('page'), req('text'), opt('summary', ''), opt('isminor', false)], (x, a) => savePage(x, a[0], a[1], a[2], a[3])),
  'core.appendPage': core('appendPage', [req('page'), req('text'), opt('summary', ''), opt('isminor', false)], (x, a) => appendPage(x, a[0], a[1], a[2], a[3])),
  'core.listMedia': core('listMedia', [opt('namespace', ''), opt('pattern', ''), opt('depth', 1), opt('hash', false)], (x, a) => listMedia(x, a[0], a[1], a[2], a[3])),
  'core.getRecentMediaChanges': core('getRecentMediaChanges', [opt('timestamp', 0)], (x, [ts]) => x.api.recent(x.c, num(ts), true)),
  'core.getMedia': core('getMedia', [req('media'), opt('rev', 0)], (x, [m, rev]) => x.api.mediaData(x.c, m, num(rev)).toString('base64')),
  'core.getMediaInfo': core('getMediaInfo', [req('media'), opt('rev', 0), opt('author', false), opt('hash', false)], (x, [m, rev, author, hash]) =>
    x.api.mediaInfo(x.c, m, num(rev), bool(author), bool(hash))),
  'core.getMediaUsage': core('getMediaUsage', [req('media')], (x, [m]) => x.api.mediaUsage(x.c, m)),
  'core.getMediaHistory': core('getMediaHistory', [req('media'), opt('first', 0)], (x, [m, first]) => x.api.mediaHistory(x.c, m, num(first))),
  'core.saveMedia': core('saveMedia', [req('media'), req('base64'), opt('overwrite', false)], (x, a) => saveMedia(x, a[0], a[1], a[2])),
  'core.deleteMedia': core('deleteMedia', [req('media')], (x, [m]) => (x.api.deleteMedia(x.c, m), true)),

  'dokuwiki.getVersion': legacy('legacyGetVersion', [], (x) => wikiVersion(x.app)),
  'dokuwiki.login': legacy('legacyLogin', [req('user'), req('pass')], (x, [u, p]) => login(x, u, p), true),
  'dokuwiki.logoff': legacy('legacyLogoff', [], (x) => logoff(x)),
  'dokuwiki.getPagelist': legacy('legacyGetPagelist', [req('ns'), opt('opts', [])], (x, [ns, o]) =>
    listPages(x, ns, obj(o).depth ?? 0, obj(o).hash ?? false).map((p) => ({ id: p.id, perms: p.permission, size: p.size, rev: p.revision, mtime: p.revision, hash: p.hash }))),
  'dokuwiki.search': legacy('legacySearch', [req('query')], (x, [q]) =>
    x.api.search(x.c, str(q)).map((p) => ({ id: p.id, score: p.score, rev: p.revision, lastModified: xmlrpcObject(), size: p.size, snippet: p.snippet, title: p.title }))),
  'dokuwiki.getTime': legacy('legacyGetTime', [], () => Math.floor(Date.now() / 1000)),
  'dokuwiki.setLocks': legacy('legacySetLocks', [req('set')], (x, [set]) => {
    const s = obj(set);
    const lockList = list(s.lock);
    const unlockList = list(s.unlock);
    const locked = x.api.lockPages(x.c, lockList);
    const lockfail = arrayDiff(lockList, locked);
    const unlocked = x.api.unlockPages(x.c, unlockList);
    return { locked, lockfail, unlocked, unlockfail: arrayDiff(unlockList, unlocked) };
  }),
  'dokuwiki.getTitle': legacy('legacyGetTitle', [], (x) => x.app.wiki.conf.title, true),
  'dokuwiki.appendPage': legacy('legacyAppendPage', [req('id'), req('text'), opt('params', [])], (x, [id, text, p]) => {
    appendPage(x, id, text, obj(p).sum ?? '', obj(p).minor ?? false);
    return x.api.cleanID(id);
  }),
  'dokuwiki.createUser': legacy('legacyCreateUser', [req('userStruct')], (x, [s]) => createUser(x, s)),
  'dokuwiki.deleteUsers': legacy('legacyDeleteUsers', [req('usernames')], (x, [n]) => deleteUsers(x, n)),
  'wiki.getPage': legacy('legacyGetPage', [req('id')], (x, [id]) => orEmpty(() => x.api.text(x.c, id))),
  'wiki.getPageVersion': legacy('legacyGetPageVersion', [req('id'), opt('rev', '')], (x, [id, rev]) => orEmpty(() => x.api.text(x.c, id, num(rev)))),
  'wiki.getPageHTML': legacy('legacyGetPageHTML', [req('id')], (x, [id]) => orEmpty(() => dokuSectionEdits(x.api.html(x.c, id)))),
  'wiki.getPageHTMLVersion': legacy('legacyGetPageHTMLVersion', [req('id'), opt('rev', '')], (x, [id, rev]) => orEmpty(() => dokuSectionEdits(x.api.html(x.c, id, num(rev))))),
  'wiki.getAllPages': legacy('legacyGetAllPages', [], (x) => x.api.allPages(x.c).map(pageEntry)),
  'wiki.getAttachments': legacy('legacyGetAttachments', [req('ns'), opt('options', [])], (x, [ns, o]) => {
    const opts = obj(o);
    return listMedia(x, ns, opts.pattern ?? '', opts.depth ?? 0, opts.hash ?? false).map((m) => {
      const file = x.app.wiki.mediaFN(m.id);
      return { id: m.id, perms: m.permission, size: m.size, rev: m.revision, lastModified: xmlrpcObject(), mtime: xmlrpcObject(), hash: m.hash, file: basename(file), writable: writable(file), isimg: m.isimage };
    });
  }),
  'wiki.getBackLinks': legacy('legacyGetBackLinks', [req('id')], (x, [id]) => x.api.backlinks(x.c, id)),
  'wiki.getPageInfo': legacy('legacyGetPageInfo', [req('id')], (x, [id]) => {
    const p = x.api.info(x.c, id, 0, false, false);
    return { name: p.id, lastModified: xmlrpcObject(), author: p.author, version: p.revision };
  }),
  'wiki.getPageInfoVersion': legacy('legacyGetPageInfoVersion', [req('id'), opt('rev', '')], (x, [id, rev]) => {
    const p = x.api.info(x.c, id, num(rev), false, false);
    return { name: p.id, lastModified: xmlrpcObject(), author: p.author, version: p.revision };
  }),
  'wiki.getPageVersions': legacy('legacyGetPageVersions', [req('id'), opt('first', 0)], (x, [id, first]) =>
    x.api.history(x.c, id, num(first)).map((r) => ({ user: r.author, ip: r.ip, type: r.type, sum: r.summary, modified: xmlrpcObject(), version: r.revision }))),
  'wiki.putPage': legacy('legacyPutPage', [req('id'), req('text'), opt('params', [])], (x, [id, text, p]) => savePage(x, id, text, obj(p).sum ?? '', obj(p).minor ?? false)),
  'wiki.listLinks': legacy('legacyListLinks', [req('id')], (x, [id]) => x.api.links(x.c, id).map((l) => ({ type: l.type, page: l.page, href: l.href }))),
  'wiki.getRecentChanges': legacy('legacyGetRecentChanges', [req('timestamp')], (x, [ts]) => x.api.recent(x.c, num(ts)).map(changeEntry(x, false))),
  'wiki.getRecentMediaChanges': legacy('legacyGetRecentMediaChanges', [req('timestamp')], (x, [ts]) => x.api.recent(x.c, num(ts), true).map(changeEntry(x, true))),
  'wiki.aclCheck': legacy('legacyAclCheck', [req('id'), opt('user', null), opt('groups', null)], (x, [id, user, groups]) => x.api.aclCheck(x.c, id, str(user), str(groups))),
  'wiki.putAttachment': legacy('legacyPutAttachment', [req('id'), req('file'), opt('params', [])], (x, [id, file, p]) => {
    saveMedia(x, id, Buffer.from(str(file), 'utf8').toString('base64'), obj(p).ow ?? false);
    return x.api.cleanID(id);
  }),
  'wiki.deleteAttachment': legacy('legacyDeleteAttachment', [req('id')], (x, [id]) => (x.api.deleteMedia(x.c, id), 0)),
  'wiki.getAttachment': legacy('legacyGetAttachment', [req('id')], (x, [id]) => (x.api.mediaData(x.c, id), xmlrpcObject())),
  'wiki.getAttachmentInfo': legacy('legacygetAttachmentInfo', [req('id')], (x, [id]) => {
    const m = x.api.mediaInfo(x.c, id, 0, false, false);
    return { lastModified: xmlrpcObject(), size: m.size };
  }),
  'dokuwiki.getXMLRPCAPIVersion': legacy('legacyGetXMLRPCAPIVersion', [], () => API_VERSION, true),
  'wiki.getRPCVersionSupported': legacy('legacyGetRPCVersionSupported', [], () => 2, true),
};

/** ApiCall::__invoke(): named arguments by parameter name, positional otherwise */
function positional(m: Method, params: unknown): unknown[] {
  if (params !== null && typeof params === 'object' && !Array.isArray(params) && Object.keys(params).length) {
    const named = params as Record<string, unknown>;
    return m.args.map((a) => {
      if (named[a.name] !== undefined && named[a.name] !== null) return named[a.name];
      if (a.optional) return a.def;
      throw new RemoteError(`Missing argument ${a.name}`, -32602);
    });
  }
  const args = Array.isArray(params) ? params : [];
  const required = m.args.filter((a) => !a.optional).length;
  if (args.length < required) {
    const fn = m.cls ? `dokuwiki\\Remote\\${m.cls}::${m.php}` : m.php;
    throw new RemoteError(`Too few arguments to function ${fn}(), ${args.length} passed and ${required === m.args.length ? 'exactly' : 'at least'} ${required} expected`, -32602);
  }
  return m.args.map((a, i) => (i < args.length ? args[i] : a.def));
}

/** Api::call() */
function call(x: Ctx, name: string, params: unknown): unknown {
  const conf = x.app.wiki.conf;
  if (!Number(conf.remote) || String(conf.remoteuser ?? '').trim() === '!!not set!!') throw denied('Server Error. API is not enabled in config.', -32604);
  const m = Object.hasOwn(METHODS, name) ? METHODS[name] : undefined;
  if (!m) throw new RemoteError('Method does not exist', -32603);
  if (!m.public && !x.api.remoteAllowed(x.c)) throw denied('server error. not authorized to call method', -32604);
  const args = positional(m, params);
  try {
    return m.fn(x, args);
  } catch (e) {
    if (e instanceof ApiError) throw remoteError(e);
    throw e;
  }
}

async function serve(app: App, req: Req, pathInfo: string) {
  const conf = app.wiki.conf;
  const headers: Record<string, string> = {};
  const reply = (status: number, body: unknown) => app.send(req, status, 'application/json', JSON.stringify(body), headers);
  const fail = (status: number, message: string, code: number) => reply(status, { error: { code: code || 1, message } });

  if (!Number(conf.remote)) return fail(404, 'JSON-RPC server not enabled.', -32605);
  if (conf.remotecors) headers['Access-Control-Allow-Origin'] = String(conf.remotecors);
  if (req.raw.method !== 'POST') {
    headers.Allow = 'POST';
    return fail(405, 'JSON-RPC server only accepts POST requests.', -32606);
  }
  const ctype = String(req.raw.headers['content-type'] ?? '').split(';')[0].toLowerCase();
  if (ctype !== 'application/json') return fail(415, 'JSON-RPC server only accepts application/json requests.', -32606);

  let data: any = [];
  const body = (await readBody(req.raw)).toString('utf8');
  if (body !== '') {
    try {
      data = JSON.parse(body);
    } catch {
      return fail(400, 'JSON-RPC server only accepts valid JSON.', -32700);
    }
  }

  authenticateApi(app, req);
  const x: Ctx = { app, api: apiFor(app), c: callerFor(app, req), req };
  const out: Record<string, unknown> = {};
  let method: string;
  let params: unknown;
  let version = 0;
  if (data && typeof data === 'object' && !Array.isArray(data) && data.method !== undefined && data.method !== null) {
    method = str(data.method);
    params = data.params ?? [];
    version = 1;
    if (data.id !== undefined && data.id !== null) out.id = data.id;
    if (data.jsonrpc !== undefined && data.jsonrpc !== null) {
      out.jsonrpc = data.jsonrpc;
      version = phpFloat(data.jsonrpc);
    }
    if (data.version !== undefined && data.version !== null) {
      out.version = data.version;
      version = phpFloat(data.version);
    }
  } else {
    method = pathInfo.replace(/^\/+|\/+$/g, '');
    params = data;
  }

  let status = 200;
  try {
    out.result = call(x, method, params) ?? null;
  } catch (e) {
    if (!(e instanceof RemoteError)) {
      if (!(e instanceof Error)) throw e;
      console.error(e);
      return fail(500, e.message, 1);
    }
    if (e.denied) {
      if (!x.c.who.user) return fail(401, `server error. not authorized to call method ${method}`, -32603);
      return fail(403, `server error. forbidden to call the method ${method}`, -32604);
    }
    if (e.remote) status = 400;
    return fail(status, e.message, e.code);
  }
  if (version > 0 && version < 2) out.error = null;
  else if (version < 1) out.error = { code: 0, message: 'success' };
  return reply(status, out);
}

export const jsonrpc: ServerPlugin = {
  name: 'jsonrpc',
  async handle(app, req, path) {
    if (path !== '/lib/exe/jsonrpc.php' && !path.startsWith('/lib/exe/jsonrpc.php/')) return false;
    await serve(app, req, path.slice('/lib/exe/jsonrpc.php'.length));
    return true;
  },
};
