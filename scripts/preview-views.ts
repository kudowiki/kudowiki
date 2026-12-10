// Renders every view with fixture data and screenshots it headless.
// Usage: node scripts/preview-views.ts [--only name,name] [--no-shots]
// Content comes from the c3lingo fixture rendered by stock DokuWiki (compat/dw.php).
// Output: /tmp/kudowiki-preview/*.html and /tmp/kudowiki-preview/shots/*.png
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { parseDoc } from '../src/markup/doc.ts';
import { lineDiff } from '../src/server/diff.ts';
import { Wiki } from '../src/wiki/wiki.ts';
import * as views from '../src/server/views/index.ts';
import type { MediaItem, PageView, RecentRow, RevisionRow, SearchHit, Shell, TreeNode } from '../src/server/views/types.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIX = process.env.KUDOWIKI_FIXTURES ?? '/home/teal/src/kudowiki-fixtures';
const WIKI = join(FIX, 'c3lingo/data/gitrepo/wiki');
const PAGES = join(WIKI, 'pages');
const MEDIA = join(WIKI, 'media');
const ATTIC = join(FIX, 'c3lingo/data/attic');
const DWREF = join(FIX, 'dwref');
const OUT = '/tmp/kudowiki-preview';

const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
const noShots = args.includes('--no-shots');

/* ---------- fixture content ---------- */

const pageIds = (function walk(dir: string, ns: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name), `${ns}${e.name}:`) : e.name.endsWith('.txt') ? [`${ns}${e.name.slice(0, -4)}`] : [],
  );
})(PAGES, '');

const source = (id: string) => readFileSync(join(PAGES, ...id.split(':')) + '.txt', 'utf8');

function titleOf(text: string, id: string): string {
  return /^\s*={2,6}\s*([^=\s].*?)\s*={2,6}\s*$/m.exec(text)?.[1] ?? id.split(':').pop()!;
}
const titles = new Map(pageIds.map((id) => [id, titleOf(source(id), id)]));
const title = (id: string) => titles.get(id) ?? id.split(':').pop()!;

// The geekend page lists attendees; keep only its schedule tables.
function geekendSchedule(): string {
  const t = source('team:geekend-20240614');
  const head = t.slice(0, t.indexOf('\n'));
  return `${head}\n\n${t.slice(t.indexOf('====== Sessions ======'), t.indexOf('===== Wrapup and Summary ====='))}`;
}

const GERMAN = `====== Dolmetschkabinenbelegungsplan für den Chaos Communication Congress ======

Diese Seite testet lange deutsche Komposita in Überschriften, Absätzen und Tabellen: Simultandolmetschkabinenausstattung, Veranstaltungstechnikverantwortliche und Barrierefreiheitsanforderungen.

===== Kabinen und Kanäle =====

^ Saal ^ Kabine ^ Kanal ^ Zuständigkeitsbereich ^ Bemerkung ^
| Saal 1 | Kabine A | 1 (Deutsch) | Simultandolmetschkabinenausstattung | Mikrofonvorverstärkereinstellungen vor Schichtbeginn prüfen |
| Saal G | Kabine B | 2 (English) | Veranstaltungstechnikverantwortliche | Rückkanal über Intercom-Sprechstelle |
| Saal Z | Kabine C | 3 (Français) | Barrierefreiheitsanforderungen | Untertitelungsschnittstelle |

===== Begriffe =====

  * **Dolmetschkabine**: schallisolierte Kabine mit Blick auf die Bühne.
  * **Relais**: Dolmetschen über eine Zwischensprache, z. B. Deutsch -> Englisch -> Französisch.
  * **Abhörkanal**: Kanal, auf dem das Publikum zuhört.
`;

const sources: Record<string, string> = {
  start: source('start'),
  'booth-workflow': source('booth-workflow'),
  communication: source('communication'),
  cheatsheet: source('cheatsheet'),
  'team:40c3:finding-the-booths': source('team:40c3:finding-the-booths'),
  'tech:mumble_setup': source('tech:mumble_setup'),
  'team:geekend-20240614': geekendSchedule(),
  'playground:komposita': GERMAN,
  'wiki:syntax': readFileSync(join(DWREF, 'data/pages/wiki/syntax.txt'), 'utf8'),
};
titles.set('playground:komposita', titleOf(GERMAN, 'playground:komposita'));

function renderAll(): Record<string, string> {
  const out = execFileSync('php', [join(ROOT, 'compat/dw.php'), DWREF, 'xhtml'], {
    input: JSON.stringify(sources),
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  return JSON.parse(out.toString()) as Record<string, string>;
}

// Mirror the server: EDIT comments become DokuWiki section edit buttons, live RSS is dropped.
function postprocess(id: string, html: string): string {
  return html
    .replace(/<ul class="rss">[\s\S]*?<\/ul>/g, '')
    .replace(/<!-- EDIT(\{.*?\}) -->/g, (_m, json: string) => {
      const e = JSON.parse(json.replace(/&quot;/g, '"')) as { target: string; name: string; hid: string; range: string; secid: number };
      if (!e.name) return '';
      const q = new URLSearchParams({ do: 'edit', summary: `[${e.name}] `, target: e.target, hid: e.hid, range: e.range });
      return `<div class="secedit editbutton_${e.target} editbutton_${e.secid}"><a href="/${id.replaceAll(':', '/')}?${views.esc(q.toString())}" class="secedit-btn" title="${views.esc(e.name)}">Edit</a></div>`;
    });
}

function tocOf(html: string): PageView['toc'] {
  return [...html.matchAll(/<h([1-3]) class="sectionedit\d+" id="([^"]+)">([\s\S]*?)<\/h\1>/g)].map((m) => ({
    level: Number(m[1]),
    id: m[2],
    title: m[3].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#039;/g, "'").replace(/&quot;/g, '"'),
  }));
}

const wiki = new Wiki(join(FIX, 'c3lingo'));
const y = wiki.syntax;
const syntaxPayload = JSON.stringify({ smileys: y.smileys, entities: y.entities, acronyms: y.acronyms, schemes: y.schemes, typography: y.typography, camelcase: y.camelcase, plugins: y.plugins.map((p) => p.name), base: '' });

/* ---------- tree, search, media ---------- */

function treeLevel(ns: string): TreeNode[] {
  const prefix = ns ? `${ns}:` : '';
  const nss = new Set<string>();
  const pages: TreeNode[] = [];
  for (const id of [...pageIds, 'playground:komposita']) {
    if (!id.startsWith(prefix)) continue;
    const rest = id.slice(prefix.length).split(':');
    if (rest.length > 1) nss.add(prefix + rest[0]);
    else pages.push({ id, title: title(id), kind: 'page' });
  }
  const nsNodes: TreeNode[] = [...nss].map((n) => ({ id: n, title: n.split(':').pop()!, kind: 'ns' }));
  const byTitle = (a: TreeNode, b: TreeNode) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' });
  return [...nsNodes.sort(byTitle), ...pages.filter((p) => !nss.has(p.id)).sort(byTitle)];
}

function treeFor(pageId: string): TreeNode[] {
  const open = new Set<string>();
  const parts = pageId.split(':');
  for (let i = 1; i < parts.length; i++) open.add(parts.slice(0, i).join(':'));
  const build = (ns: string): TreeNode[] => treeLevel(ns).map((n) => (n.kind === 'ns' && open.has(n.id) ? { ...n, children: build(n.id) } : n));
  return build('');
}

function searchHits(q: string): SearchHit[] {
  const needle = q.toLowerCase();
  const hits: SearchHit[] = [];
  for (const id of pageIds) {
    const text = source(id);
    const idx = text.toLowerCase().indexOf(needle);
    const inTitle = title(id).toLowerCase().includes(needle);
    if (idx < 0 && !inTitle) continue;
    const from = Math.max(0, idx - 70);
    const raw = idx < 0 ? text.slice(0, 160) : text.slice(from, idx + needle.length + 110);
    const plain = raw.replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1').replace(/[=*^|]{2,}|\n+/g, ' ').replace(/\s+/g, ' ').trim();
    const snippet = views
      .esc(plain)
      .replace(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (m) => `<mark>${m}</mark>`);
    hits.push({ id, title: title(id), snippet: `${from > 0 ? '... ' : ''}${snippet} ...`, score: (inTitle ? 10 : 0) + text.split(needle).length });
  }
  return hits.sort((a, b) => b.score - a.score);
}

function mediaItems(): MediaItem[] {
  const mime: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ogg': 'audio/ogg', '.csv': 'text/csv', '.pdf': 'application/pdf' };
  return readdirSync(MEDIA, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const st = statSync(join(MEDIA, e.name));
      const ext = extname(e.name).toLowerCase();
      const item: MediaItem = { id: e.name, name: e.name, size: st.size, mtime: Math.floor(st.mtimeMs / 1000), mime: mime[ext] ?? 'application/octet-stream', isImage: ['.png', '.jpg', '.jpeg', '.svg'].includes(ext), thumbTok: '' };
      if (ext === '.png') {
        const b = readFileSync(join(MEDIA, e.name)).subarray(16, 24);
        item.width = b.readUInt32BE(0);
        item.height = b.readUInt32BE(4);
      }
      return item;
    })
    .slice(0, 18);
}

/* ---------- screens ---------- */

const NOW = Math.floor(Date.now() / 1000);
const USER = { login: 'alex', name: 'Alex Example', isAdmin: false };

function shell(pageId: string, action: string, pageTitle: string, extra: Partial<Shell> = {}): Shell {
  const parts = pageId ? pageId.split(':') : [];
  return {
    wikiTitle: 'c3lingo wiki',
    baseUrl: '',
    pageId,
    pageTitle,
    user: USER,
    perm: 255,
    breadcrumbs: parts.slice(0, -1).map((_, i) => {
      const ns = parts.slice(0, i + 1).join(':');
      return { id: `${ns}:start`, title: parts[i], exists: pageIds.includes(`${ns}:start`) };
    }),
    tree: treeFor(pageId),
    action,
    messages: [],
    csrf: 'preview-token',
    canMove: true,
    ...extra,
  };
}

function pageScreen(rendered: Record<string, string>, id: string, opts: Partial<PageView> = {}, sh: Partial<Shell> = {}): string {
  const html = postprocess(id, rendered[id]);
  return views.page(shell(id, 'show', title(id), sh), {
    html,
    toc: tocOf(html),
    exists: true,
    rev: null,
    lastModified: NOW - 3 * 86400 - 4100,
    lastEditor: 'Sam Interpreter',
    lockedBy: null,
    ...opts,
  });
}

function atticRevs(id: string): number[] {
  return readdirSync(ATTIC)
    .filter((f) => f.startsWith(`${id}.`) && f.endsWith('.txt.gz'))
    .map((f) => Number(f.slice(id.length + 1, -7)))
    .sort((a, b) => b - a);
}

function screens(rendered: Record<string, string>): Record<string, string> {
  const commRevs = atticRevs('communication');
  const people = ['Sam Interpreter', 'Robin Booth', 'Kim Relay', 'Jo Stagemanager'];
  const summaries = ['Rewrite as a quick overview table', 'Add Rocket.Chat channels', 'Fix list addresses', '', 'Mention re:scheduled for shifts', 'created'];
  const revRows: RevisionRow[] = commRevs.map((date, i, all) => ({
    date,
    type: i === all.length - 1 ? 'C' : i === 3 ? 'e' : 'E',
    user: people[i % people.length],
    summary: i === all.length - 1 ? 'created' : summaries[i % (summaries.length - 1)],
    sizechange: i === all.length - 1 ? 1840 : [412, -96, 18, 0, -1204, 233, 51][i % 7],
    current: i === 0,
  }));

  const oldComm = gunzipSync(readFileSync(join(ATTIC, `communication.${commRevs[1]}.txt.gz`))).toString('utf8');
  // Old revisions date from before the fixture snapshot; the current one is shown as a few days old.
  revRows[0].date = NOW - 3 * 86400 - 4100;
  const diffView = {
    left: { rev: commRevs[1], label: new Date(commRevs[1] * 1000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) },
    right: { rev: null, label: 'Current version' },
    lines: lineDiff(oldComm, source('communication')),
  };

  const recentIds = ['booth-workflow', 'communication', 'team:40c3:finding-the-booths', 'cheatsheet', 'start', 'team:40c3:booth-preferences', 'get-started', 'glossary', '40c3', 'team:welcome', 'console'];
  const recentRows: RecentRow[] = recentIds.map((id, i) => ({
    id,
    title: title(id),
    date: NOW - [600, 3400, 7300, 26000, 90000, 95000, 101000, 190000, 260000, 280000, 400000][i],
    type: (['E', 'E', 'C', 'e', 'E', 'E', 'R', 'E', 'E', 'D', 'E'] as const)[i],
    user: people[i % people.length],
    summary: ['Checklist: add cough button note', 'Rewrite as a quick overview table', 'created', '', 'Point to 40C3', 'Add hall preferences', 'Restore the earlier intro', 'Glossary workflow for 40C3', 'Add dates', 'Moved to team:welcome', ''][i],
    sizechange: [128, -1204, 1520, 4, 61, 233, -310, 520, 92, -2100, 0][i],
    media: false,
  }));
  recentRows.splice(3, 0, { id: 'c3lingo_logo.png', title: 'c3lingo_logo.png', date: NOW - 20000, type: 'E', user: 'Robin Booth', summary: 'New logo export', sizechange: 0, media: true });

  const editText = source('booth-workflow');
  const out: Record<string, string> = {
    page: pageScreen(rendered, 'booth-workflow'),
    'page-start': pageScreen(rendered, 'start'),
    'page-table': pageScreen(rendered, 'team:geekend-20240614'),
    'page-communication': pageScreen(rendered, 'communication', {}, { messages: [{ level: 'success', text: 'Your changes were saved.' }] }),
    'page-booths': pageScreen(rendered, 'team:40c3:finding-the-booths'),
    'page-code': pageScreen(rendered, 'tech:mumble_setup'),
    'page-cheatsheet': pageScreen(rendered, 'cheatsheet'),
    'page-german': pageScreen(rendered, 'playground:komposita'),
    'page-syntax': pageScreen(rendered, 'wiki:syntax'),
    'page-oldrev': pageScreen(rendered, 'communication', { rev: commRevs[1], lockedBy: 'Robin Booth' }),
    'page-readonly': pageScreen(rendered, 'booth-workflow', {}, { user: null, perm: 1 }),
    'page-missing': views.page(shell('team:40c3:catering', 'show', 'catering'), { html: '', toc: [], exists: false, rev: null, lastModified: null, lastEditor: null, lockedBy: null }),
    edit: views.edit(shell('booth-workflow', 'edit', title('booth-workflow')), {
      text: editText,
      docJson: JSON.stringify(parseDoc(editText, y)),
      rev: null,
      section: null,
      summary: '',
      lockExpires: NOW + 900,
      dateAtLoad: NOW - 3 * 86400,
    }),
    'edit-preview': views.edit(shell('booth-workflow', 'preview', title('booth-workflow')), {
      text: editText,
      docJson: '',
      rev: null,
      section: { start: 240, end: 752 },
      summary: '[Before the shift] ',
      lockExpires: NOW + 900,
      dateAtLoad: NOW - 3 * 86400,
      preview: postprocess('booth-workflow', rendered['booth-workflow']).replace(/<div class="secedit[\s\S]*?<\/div>/g, ''),
    }),
    revisions: views.revisions(shell('communication', 'revisions', title('communication')), revRows),
    diff: views.diff(shell('communication', 'diff', title('communication')), diffView, 'sidebyside'),
    'diff-unified': views.diff(shell('communication', 'diff', title('communication')), diffView, 'inline'),
    search: views.search(shell('', 'search', 'Search'), 'booth', searchHits('booth')),
    'search-empty': views.search(shell('', 'search', 'Search'), 'Dolmetscherkabine', []),
    recent: views.recent(shell('', 'recent', 'Recent changes'), recentRows),
    index: views.index(shell('', 'index', 'All pages'), treeFor('team:40c3:x').map((n) => (n.kind === 'ns' && !n.children ? { ...n, children: treeLevel(n.id) } : n))),
    media: views.media(shell('', 'media', 'Media files'), { ns: '', namespaces: ['team', 'wiki'], items: mediaItems() }),
    login: views.login(shell('team:welcome', 'login', 'Log in', { user: null, perm: 0, messages: [{ level: 'error', text: 'Wrong username or password.' }] })),
    rename: views.rename(shell('team:40c3:finding-the-booths', 'move', title('team:40c3:finding-the-booths')), {
      newId: 'team:40c3:finding-the-booths',
      error: null,
      backlinks: ['booth-workflow', '40c3', 'team:40c3:booth-preferences', 'team:welcome'],
    }),
    'not-found': views.notFound(shell('', 'notfound', 'Not found')),
    denied: views.denied(shell('team:welcome', 'denied', 'Permission denied', { user: null, perm: 0 })),
  };
  return out;
}

/* ---------- static server ---------- */

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.map': 'application/json', '.woff2': 'font/woff2',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.gif': 'image/gif', '.ogg': 'audio/ogg', '.csv': 'text/csv',
};

function serve(): Promise<string> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (file: string) => {
      if (!existsSync(file) || !statSync(file).isFile()) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream' });
      createReadStream(file).pipe(res);
    };
    const p = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
    if (p === '/api/tree') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(treeLevel(url.searchParams.get('ns') ?? '')));
    if (p === '/api/search') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(searchHits(url.searchParams.get('q') ?? '').slice(0, 12)));
    if (p === '/api/syntax') return void res.writeHead(200, { 'content-type': 'application/json' }).end(syntaxPayload);
    if (p.startsWith('/assets/') || p.startsWith('/fonts/') || p.startsWith('/lib/')) return send(join(ROOT, 'public', p));
    if (p.startsWith('/_media/')) return send(join(MEDIA, p.slice(8)));
    if (p.startsWith('/_detail/')) return send(join(MEDIA, p.slice(9)));
    if (p.startsWith('/preview/')) return send(join(OUT, p.slice(9)));
    res.writeHead(404, { 'content-type': 'text/html' }).end('<p>Preview links are not wired.</p>');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
}

/* ---------- headless Chrome over CDP ---------- */

function findChrome(): string {
  if (process.env.CHROME) return process.env.CHROME;
  if (existsSync('/usr/bin/google-chrome')) return '/usr/bin/google-chrome';
  const pw = join(process.env.HOME ?? '', '.cache/ms-playwright');
  const dir = readdirSync(pw).filter((d) => /^chromium-\d+$/.test(d)).sort().pop();
  if (!dir) throw new Error('no Chrome found; set CHROME');
  return join(pw, dir, 'chrome-linux/chrome');
}

class Cdp {
  ws: WebSocket;
  id = 0;
  pending = new Map<number, (v: { result?: any; error?: any }) => void>();
  listeners: ((m: any) => void)[] = [];
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id && this.pending.has(m.id)) {
        this.pending.get(m.id)!(m);
        this.pending.delete(m.id);
      } else this.listeners.forEach((l) => l(m));
    });
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) =>
      this.pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result))),
    );
  }
  once(method: string, sessionId: string, timeout = 15000): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, timeout);
      const l = (m: any) => {
        if (m.method === method && m.sessionId === sessionId) done();
      };
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.listeners.push(l);
    });
  }
}

async function launch(): Promise<{ cdp: Cdp; close: () => void }> {
  const profile = mkdtempSync(join(tmpdir(), 'kw-chrome-'));
  const proc = spawn(findChrome(), ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', '--disable-gpu', '--font-render-hinting=none', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let buf = '';
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) resolve(m[1]);
    });
    proc.on('exit', () => reject(new Error(`chrome exited: ${buf}`)));
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  return {
    cdp: new Cdp(ws),
    close: () => {
      ws.close();
      proc.kill();
      setTimeout(() => rmSync(profile, { recursive: true, force: true }), 500);
    },
  };
}

interface Shot {
  name: string;
  path: string;
  mobile: boolean;
  dark: boolean;
  full?: boolean;
  action?: string; // script run after load
}

async function capture(cdp: Cdp, origin: string, shot: Shot): Promise<string> {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m: string, p: object = {}) => cdp.send(m, p, sessionId);
  const width = shot.mobile ? 390 : 1440;
  const height = shot.mobile ? 844 : 900;
  await s('Page.enable');
  // Each shot starts from defaults; the shell persists theme, diff and editor choices.
  await s('Page.addScriptToEvaluateOnNewDocument', { source: 'try { localStorage.clear() } catch {}' });
  await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: shot.mobile ? 2 : 1, mobile: shot.mobile });
  if (shot.mobile) await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: shot.dark ? 'dark' : 'light' }] });
  const loaded = cdp.once('Page.loadEventFired', sessionId);
  await s('Page.navigate', { url: origin + shot.path });
  await loaded;
  await s('Runtime.evaluate', {
    expression: `document.fonts.ready
      .then(() => Promise.all([...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => { i.onload = i.onerror = r; setTimeout(r, 3000); }))))
      .then(() => new Promise((r) => setTimeout(r, 250)))`,
    awaitPromise: true,
  });
  if (shot.action) {
    const r = await s('Runtime.evaluate', { expression: `(async () => { ${shot.action} })()`, awaitPromise: true, returnByValue: true });
    if (typeof r.result?.value === 'string') console.log(`${shot.name}: ${r.result.value}`);
    await s('Runtime.evaluate', { expression: 'new Promise((r) => setTimeout(r, 450))', awaitPromise: true });
  }
  let clip;
  if (shot.full) {
    const m = await s('Page.getLayoutMetrics');
    clip = { x: 0, y: 0, width, height: Math.min(m.cssContentSize.height, 9000), scale: 1 };
  }
  const { data } = await s('Page.captureScreenshot', { format: 'png', captureBeyondViewport: Boolean(shot.full), clip });
  const file = join(OUT, 'shots', `${shot.name}-${shot.mobile ? 'mobile' : 'desktop'}-${shot.dark ? 'dark' : 'light'}.png`);
  writeFileSync(file, Buffer.from(data, 'base64'));
  await cdp.send('Target.closeTarget', { targetId });
  return file;
}

const OPEN_PALETTE = `
  document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
  const input = document.getElementById('palette-input');
  input.value = 'booth';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));`;
const OPEN_DRAWER = `document.querySelector('.drawer-toggle').click();`;
const SOURCE_MODE = `
  await new Promise((r) => setTimeout(r, 600));
  document.querySelector('[data-editor-mode="source"]')?.click();`;
const WAIT_EDITOR = `await new Promise((r) => setTimeout(r, 900));`;
const HOVER_HEADING = `document.querySelector('.wiki h2')?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));`;

function shotList(): Shot[] {
  const all = (name: string, path: string, action?: string): Shot[] =>
    [false, true].flatMap((mobile) => [false, true].map((dark) => ({ name, path, mobile, dark, action })));
  const desk = (name: string, path: string, extra: Partial<Shot> = {}): Shot[] => [false, true].map((dark) => ({ name, path, mobile: false, dark, ...extra }));
  const mob = (name: string, path: string, extra: Partial<Shot> = {}): Shot[] => [false, true].map((dark) => ({ name, path, mobile: true, dark, ...extra }));
  return [
    ...all('page', '/preview/page.html', HOVER_HEADING),
    ...all('palette', '/preview/page.html', OPEN_PALETTE),
    ...all('revisions', '/preview/revisions.html'),
    ...all('diff', '/preview/diff.html'),
    ...all('diff-unified', '/preview/diff-unified.html'),
    ...all('edit', '/preview/edit.html', WAIT_EDITOR),
    ...all('edit-source', '/preview/edit.html', SOURCE_MODE),
    ...all('search', '/preview/search.html'),
    ...all('recent', '/preview/recent.html'),
    ...all('media', '/preview/media.html'),
    ...all('login', '/preview/login.html'),
    ...all('page-table', '/preview/page-table.html'),
    ...all('page-german', '/preview/page-german.html'),
    ...mob('drawer', '/preview/page-booths.html', { action: OPEN_DRAWER }),
    ...desk('page-syntax-full', '/preview/page-syntax.html', { full: true }),
    ...mob('page-syntax-full', '/preview/page-syntax.html', { full: true }),
    ...desk('page-start', '/preview/page-start.html'),
    ...desk('page-communication', '/preview/page-communication.html'),
    ...desk('page-booths', '/preview/page-booths.html'),
    ...desk('page-code', '/preview/page-code.html'),
    ...desk('page-cheatsheet', '/preview/page-cheatsheet.html'),
    ...desk('page-oldrev', '/preview/page-oldrev.html'),
    ...desk('page-readonly', '/preview/page-readonly.html'),
    ...all('page-missing', '/preview/page-missing.html'),
    ...desk('edit-preview', '/preview/edit-preview.html', { full: true }),
    ...desk('search-empty', '/preview/search-empty.html'),
    ...desk('index', '/preview/index.html'),
    ...all('rename', '/preview/rename.html'),
    ...desk('not-found', '/preview/not-found.html'),
    ...desk('denied', '/preview/denied.html'),
  ].filter((s) => !only || only.includes(s.name));
}

/* ---------- main ---------- */

execFileSync(process.execPath, [join(ROOT, 'scripts/build.ts')], { stdio: 'inherit' });
mkdirSync(join(OUT, 'shots'), { recursive: true });
const html = screens(renderAll());
for (const [name, doc] of Object.entries(html)) writeFileSync(join(OUT, `${name}.html`), doc);
console.log(`wrote ${Object.keys(html).length} views to ${OUT}`);

if (!noShots) {
  const origin = await serve();
  const { cdp, close } = await launch();
  const queue = shotList();
  const files: string[] = [];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let shot = queue.shift(); shot; shot = queue.shift()) files.push(await capture(cdp, origin, shot));
    }),
  );
  close();
  console.log(files.sort().join('\n'));
  process.exit(0);
}
