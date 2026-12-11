// kudowiki's REST API under ${base}api/, built on the operations in api.ts.
//
//   GET    /api/pages?ns=&depth=               page list (depth 0: all levels)
//   GET    /api/pages/{id}?rev=&format=        json (info and text), raw or html
//   PUT    /api/pages/{id}                     {text, summary, minor, baseRev}; 409 on conflict, 423 when locked
//   DELETE /api/pages/{id}?summary=
//   GET    /api/pages/{id}/revisions?first=    also /links and /backlinks
//   POST   /api/pages/{id}/move                {to}
//   GET    /api/media?ns=&depth=&pattern=
//   GET    /api/media/{id}?rev=&format=json    file contents, or info with format=json
//   PUT    /api/media/{id}?overwrite=1         raw body or multipart upload
//   DELETE /api/media/{id}
//   GET    /api/search?q=&limit=, /api/recent?since=&media=1, /api/tree?ns=, /api/syntax, /api/me
//   POST   /api/render                         {id, text} -> {html}
//
// Ids in paths use slashes or colons; a trailing revisions/links/backlinks/move
// segment addresses the sub-resource (use colons for pages with those names).
// Errors are {error, message} with the matching status. Authentication is a
// DokuWiki API token (Bearer or X-DokuWiki-Token), basic auth or the session
// cookie; with the cookie, unsafe methods need X-CSRF-Token.

import { existsSync } from 'node:fs';
import { readBody, HttpError, type App, type Req } from './app.ts';
import { ApiError, ERROR_STATUS, apiFor, authenticateApi, callerFor, type Api, type Caller } from './api.ts';
import { ACCENTS, readPrefs, THEMES, validPrefs, writePrefs } from './prefs.ts';

const SUBS = new Set(['revisions', 'links', 'backlinks', 'move']);
const UNSAFE = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);

const stripEdits = (html: string) => html.replace(/<!-- EDIT\d+ -->/g, '');
const int = (v: string | null) => Number(v ?? 0) || 0;

function pathId(api: Api, segments: string[]): string {
  return api.cleanID(
    segments
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      })
      .join(':'),
  );
}

async function readJson(req: Req): Promise<Record<string, any>> {
  const body = (await readBody(req.raw, 16 * 1024 * 1024)).toString('utf8');
  if (body.trim() === '') return {};
  try {
    const v = JSON.parse(body);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {}
  throw new ApiError('badrequest', 'json', 'The request body must be a JSON object');
}

async function readUploadBody(req: Req): Promise<{ data: Buffer; fields: Map<string, string> }> {
  const fields = new Map<string, string>();
  if (req.upload) {
    for (const [k, v] of req.upload.fields) fields.set(k, v);
    return { data: req.upload.data, fields };
  }
  const body = await readBody(req.raw);
  const type = String(req.raw.headers['content-type'] ?? '');
  if (!type.startsWith('multipart/form-data')) return { data: body, fields };
  const fd = await new Request(req.url, { method: 'POST', headers: { 'content-type': type }, body: new Uint8Array(body) }).formData();
  let data = Buffer.alloc(0);
  for (const [k, v] of fd) {
    if (typeof v === 'string') fields.set(k, v);
    else if (!data.length) data = Buffer.from(await v.arrayBuffer());
  }
  return { data, fields };
}

export async function serveRest(app: App, req: Req, path: string) {
  const via = authenticateApi(app, req);
  const api = apiFor(app);
  const c = callerFor(app, req);
  const method = req.raw.method ?? 'GET';
  try {
    if (UNSAFE.has(method) && via === 'cookie' && req.raw.headers['x-csrf-token'] !== app.signer.csrf(req.sid)) {
      throw new ApiError('forbidden', 'csrf', 'Missing or invalid X-CSRF-Token header');
    }
    await route(app, api, c, req, method, path.split('/').filter((s) => s !== ''));
  } catch (e) {
    if (e instanceof ApiError) {
      const kind = e.kind === 'forbidden' && !c.who.user && e.reason !== 'csrf' ? 'unauthorized' : e.kind;
      return app.json(req, { error: kind, message: e.message }, ERROR_STATUS[kind]);
    }
    if (e instanceof HttpError) return app.json(req, { error: e.status === 413 ? 'toolarge' : 'error', message: e.message }, e.status);
    throw e;
  }
}

async function route(app: App, api: Api, c: Caller, req: Req, method: string, seg: string[]) {
  const q = req.query;
  const only = (...methods: string[]) => {
    if (!methods.includes(method)) throw new ApiError('notallowed', 'method', `Method ${method} is not allowed here`);
  };
  const [head, ...rest] = seg;
  const send = (data: unknown, status = 200) => app.json(req, data, status);
  const noContent = () => app.send(req, 204, 'application/json; charset=utf-8', '');

  switch (head) {
    case 'pages': {
      if (!rest.length) {
        only('GET');
        return send(api.listPages(c, q.get('ns') ?? '', int(q.get('depth'))));
      }
      let sub = '';
      if (rest.length > 1 && SUBS.has(rest[rest.length - 1])) sub = rest.pop()!;
      const id = pathId(api, rest);
      if (sub && sub !== 'move') {
        only('GET');
        if (sub === 'revisions') return send(api.history(c, id, int(q.get('first'))));
        return send(sub === 'links' ? api.links(c, id) : api.backlinks(c, id));
      }
      if (sub === 'move') {
        only('POST');
        const body = await readJson(req);
        return send({ id: api.move(c, id, body.to) });
      }
      if (method === 'GET' || method === 'HEAD') {
        const rev = int(q.get('rev'));
        const info = api.info(c, id, rev);
        const format = q.get('format') ?? 'json';
        if (format === 'raw') return app.send(req, 200, 'text/plain; charset=utf-8', app.pages.raw(info.id, rev));
        if (format === 'html') return app.send(req, 200, 'text/html; charset=utf-8', stripEdits(api.html(c, id, rev).html));
        if (format !== 'json') throw new ApiError('badrequest', 'format', 'format must be json, raw or html');
        return send({ ...info, text: app.pages.raw(info.id, rev) });
      }
      if (method === 'PUT') {
        const body = await readJson(req);
        if (typeof body.text !== 'string') throw new ApiError('badrequest', 'text', 'text must be a string');
        const existed = app.pages.exists(id);
        api.save(c, id, body.text, { summary: String(body.summary ?? ''), minor: !!body.minor, baseRev: body.baseRev ?? null });
        if (!app.pages.exists(id)) return noContent();
        return send(api.info(c, id), existed ? 200 : 201);
      }
      if (method === 'DELETE') {
        api.deletePage(c, id, q.get('summary') ?? '');
        return noContent();
      }
      return only('GET', 'PUT', 'DELETE');
    }
    case 'media': {
      if (!rest.length) {
        only('GET');
        return send(api.listMedia(c, q.get('ns') ?? '', q.get('pattern') ?? '', int(q.get('depth'))));
      }
      const id = pathId(api, rest);
      if (method === 'GET' || method === 'HEAD') {
        const info = api.mediaInfo(c, id, int(q.get('rev')));
        if (q.get('format') === 'json') return send(info);
        return app.mediaFile(req, info.id);
      }
      if (method === 'PUT') {
        const { data, fields } = await readUploadBody(req);
        const flag = q.get('overwrite') ?? fields.get('overwrite') ?? fields.get('ow') ?? '';
        const existed = id !== '' && existsSync(app.wiki.mediaFN(id));
        const saved = api.saveMedia(c, id, data, flag === '1' || flag === 'true');
        return send(api.mediaInfo(c, saved), existed ? 200 : 201);
      }
      if (method === 'DELETE') {
        api.deleteMedia(c, id);
        return noContent();
      }
      return only('GET', 'PUT', 'DELETE');
    }
    case 'search':
      only('GET');
      return send(app.search.search(q.get('q') ?? '', app.canRead(c.who), Math.min(int(q.get('limit')) || 50, 500)));
    case 'recent':
      only('GET');
      return send(api.recent(c, int(q.get('since')), q.get('media') === '1'));
    case 'tree':
      only('GET');
      return send(app.treeLevel(api.cleanID(q.get('ns') ?? ''), c.who));
    case 'syntax': {
      only('GET');
      const y = app.wiki.syntax;
      return send({ smileys: y.smileys, entities: y.entities, acronyms: y.acronyms, schemes: y.schemes, typography: y.typography, camelcase: y.camelcase, plugins: y.plugins.map((p) => p.name), base: app.baseUrl });
    }
    case 'render': {
      only('POST');
      const body = await readJson(req);
      const id = api.checkPage(c, body.id, 0, false);
      return send({ html: stripEdits(api.renderText(c, id, String(body.text ?? '')).html) });
    }
    case 'prefs': {
      only('GET', 'PUT');
      if (!c.who.user) throw new ApiError('forbidden', 'user', 'Preferences need a signed-in user');
      const { metadir } = app.wiki.paths;
      if (method === 'GET') return send(readPrefs(metadir, c.who.user));
      const prefs = validPrefs(await readJson(req));
      if (!prefs) throw new ApiError('badrequest', 'prefs', `theme must be one of ${THEMES.join(', ')}; accent one of ${ACCENTS.join(', ')}`);
      writePrefs(app.wiki.io, metadir, c.who.user, prefs);
      return send(prefs);
    }
    case 'me':
      only('GET');
      if (!c.who.user) return send(null);
      return send({ ...api.user(c), csrf: app.signer.csrf(req.sid) });
  }
  throw new ApiError('notfound', 'route', 'No such API endpoint');
}
