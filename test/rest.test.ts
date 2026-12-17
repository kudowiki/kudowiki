// kudowiki's REST API (/api/...), checked against stock DokuWiki through the PHP
// harness where data crosses over, plus auth, CSRF and the jsonrpc plugin switch.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dw } from './support/corpus.ts';
import { makeWiki, basic, kudoRpc, dokuRpc, rpc, PASSWORDS, type Wiki } from './support/api.ts';

const PNG = readFileSync(new URL('../public/lib/images/fileicons/32x32/png.png', import.meta.url));

let w: Wiki;

before(async () => {
  w = await makeWiki();
});

after(() => w.close());

async function api(path: string, init: RequestInit & { user?: string } = {}) {
  const headers = new Headers(init.headers);
  for (const [k, v] of Object.entries(basic(init.user ?? ''))) headers.set(k, v);
  if (typeof init.body === 'string' && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const res = await fetch(w.url + '/api' + path, { ...init, headers });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, json, headers: res.headers };
}

const put = (path: string, body: unknown, user = 'bob', headers: Record<string, string> = {}) => api(path, { method: 'PUT', body: JSON.stringify(body), user, headers });

test('pages saved through REST read back in DokuWiki, and the other way round', async () => {
  const r = await put('/pages/rest/one', { text: 'Hello\r\nfrom REST\n', summary: 'via rest' });
  assert.equal(r.status, 201);
  assert.equal(r.json.id, 'rest:one');
  assert.equal(r.json.author, 'bob');
  const d = dw('revisions', ['rest:one'], w.s.root)['rest:one'];
  assert.equal(d.text, 'Hello\nfrom REST\n');
  assert.equal(d.current.user, 'bob');
  assert.equal(d.current.sum, 'via rest');
  assert.equal(d.current.type, 'C');
  assert.equal(r.json.revision, d.current.date);

  dw('save', { id: 'rest:fromdw', text: '====== Title ======\nbody [[one]]\n', summary: 'dw', user: 'alice' }, w.s.root);
  const g = await api('/pages/rest:fromdw', { user: 'bob' });
  assert.equal(g.status, 200);
  assert.equal(g.json.text, '====== Title ======\nbody [[one]]\n');
  assert.equal(g.json.author, 'alice');
  assert.equal((await api('/pages/rest/fromdw?format=raw')).text, '====== Title ======\nbody [[one]]\n');
  const html = await api('/pages/rest/fromdw?format=html');
  assert.match(html.text, /<h1 class="sectionedit1" id="title">Title<\/h1>/);
  assert.doesNotMatch(html.text, /<!-- EDIT/);
  assert.deepEqual((await api('/pages/rest/one/backlinks')).json, ['rest:fromdw']);
  assert.equal((await api('/pages/rest/missing')).status, 404);
  assert.equal((await api('/pages/rest/missing')).json.error, 'notfound');
});

test('conflicts, locks and ACL denials', async () => {
  const first = await put('/pages/rest/conflict', { text: 'v1\n' });
  const base = first.json.revision;
  await new Promise((r) => setTimeout(r, 1100));
  const second = await put('/pages/rest/conflict', { text: 'v2\n', baseRev: base });
  assert.equal(second.status, 200);
  const stale = await put('/pages/rest/conflict', { text: 'v3\n', baseRev: base });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'conflict');
  assert.equal(dw('revisions', ['rest:conflict'], w.s.root)['rest:conflict'].text, 'v2\n');

  // a lock held by alice in DokuWiki blocks bob
  dokuRpc(w, [rpc('core.lockPages', [['rest:locked']], 'alice')]);
  const locked = await put('/pages/rest/locked', { text: 'x\n' });
  assert.equal(locked.status, 423);
  assert.equal((await put('/pages/rest/locked', { text: 'x\n' }, 'alice')).status, 201);

  assert.equal((await put('/pages/ro/x', { text: 'x\n' })).status, 403);
  const anon = await put('/pages/play/anon', { text: 'x\n' }, '');
  assert.equal(anon.status, 401);
  assert.equal(anon.json.error, 'unauthorized');
  assert.equal((await api('/pages/secret:x', { user: 'bob' })).status, 404);
  dw('save', { id: 'secret:x', text: 'hidden\n', summary: '', user: 'alice' }, w.s.root);
  assert.equal((await api('/pages/secret:x', { user: 'bob' })).status, 403);
  assert.equal((await api('/pages/secret:x', { user: 'carol' })).status, 200);
  assert.equal((await put('/pages/rest/empty', { text: '  ' })).status, 400);
  assert.equal((await api('/pages/rest/conflict', { method: 'PATCH', user: 'bob' })).status, 405);
});

test('delete, history and move', async () => {
  await put('/pages/rest/gone', { text: 'temp\n' });
  const del = await api('/pages/rest/gone?summary=bye', { method: 'DELETE', user: 'bob' });
  assert.equal(del.status, 204);
  const d = dw('revisions', ['rest:gone'], w.s.root)['rest:gone'];
  assert.equal(d.exists, false);
  assert.equal(d.current.type, 'D');
  assert.equal(d.current.sum, 'bye');
  const hist = await api('/pages/rest/conflict/revisions', { user: 'bob' });
  assert.deepEqual(hist.json.map((c: any) => c.type), ['E', 'C']);

  await put('/pages/rest/src', { text: 'moving\n' });
  const mv = await api('/pages/rest/src/move', { method: 'POST', body: JSON.stringify({ to: 'rest:dst' }), user: 'bob' });
  assert.equal(mv.status, 200);
  assert.deepEqual(mv.json, { id: 'rest:dst' });
  const r = dw('revisions', ['rest:src', 'rest:dst'], w.s.root);
  assert.equal(r['rest:src'].exists, false);
  assert.equal(r['rest:dst'].text, 'moving\n');
});

test('media upload, download and delete', async () => {
  const up = await api('/media/up/pic.png', { method: 'PUT', body: PNG, user: 'bob', headers: { 'content-type': 'image/png' } });
  assert.equal(up.status, 201);
  assert.equal(up.json.id, 'up:pic.png');
  assert.equal(up.json.size, PNG.length);
  // DokuWiki serves what kudowiki stored
  const viaDw = dokuRpc(w, [rpc('core.getMedia', ['up:pic.png'])])[0];
  assert.equal(viaDw.body.result, PNG.toString('base64'));
  assert.equal((await api('/media/up/pic.png', { method: 'PUT', body: PNG, user: 'bob' })).status, 409);
  const fd = new FormData();
  fd.append('upload', new Blob([new Uint8Array(PNG)]), 'pic.png');
  assert.equal((await api('/media/up/pic.png?overwrite=1', { method: 'PUT', body: fd, user: 'bob' })).status, 200);
  const get = await fetch(w.url + '/api/media/up:pic.png', { headers: basic('bob') });
  assert.equal(get.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), PNG);
  assert.equal((await api('/media/up/pic.png?format=json')).json.hash.length, 32);
  assert.deepEqual((await api('/media?ns=up')).json.map((m: any) => m.id), ['up:pic.png']);
  assert.equal((await api('/media/play/pic.png', { method: 'PUT', body: PNG, user: '' })).status, 401);
  assert.equal((await api('/media/up/pic.png', { method: 'DELETE', user: 'bob' })).status, 204);
  assert.equal(dokuRpc(w, [rpc('core.getMediaInfo', ['up:pic.png'])])[0].body.error.code, 221);
});

test('DokuWiki API tokens authenticate REST and JSON-RPC', async () => {
  const [token] = dw('jwt', ['carol'], w.s.root);
  const me = await api('/me', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(me.json.login, 'carol');
  assert.deepEqual(me.json.groups, ['user', 'team']);
  assert.equal((await api('/me', { headers: { 'x-dokuwiki-token': token } })).json.login, 'carol');
  assert.equal((await api('/me', { headers: { authorization: `Bearer ${token}x` } })).json, null);
  // token requests need no CSRF header
  assert.equal((await put('/pages/team/tok', { text: 'by token\n' }, '', { authorization: `Bearer ${token}` })).status, 201);
  const reqs = [rpc('core.whoAmI', [], '', { headers: { authorization: `Bearer ${token}` } }), rpc('core.whoAmI', [], '', { headers: { authorization: `Bearer ${token.slice(0, -2)}` } })];
  assert.deepEqual(await kudoRpc(w, reqs), dokuRpc(w, reqs));
  assert.equal((await api('/me', { user: 'alice' })).json.isadmin, true);
});

test('cookie sessions need the CSRF header for unsafe methods', async () => {
  const login = await fetch(w.url + '/lib/exe/jsonrpc.php', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'core.login', params: ['bob', PASSWORDS.bob] }) });
  assert.equal((await login.json()).result, true);
  const cookies = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const me = await api('/me', { headers: { cookie: cookies } });
  assert.equal(me.json.login, 'bob');
  const denied = await put('/pages/rest/csrf', { text: 'x\n' }, '', { cookie: cookies });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, 'forbidden');
  assert.equal((await put('/pages/rest/csrf', { text: 'x\n' }, '', { cookie: cookies, 'x-csrf-token': me.json.csrf })).status, 201);
  assert.equal((await api('/pages/rest/csrf', { headers: { cookie: cookies } })).status, 200);
});

test('helper endpoints', async () => {
  const tree = await api('/tree?ns=rest', { user: 'bob' });
  assert.ok(tree.json.some((n: any) => n.id === 'rest:one'));
  const syntax = await api('/syntax');
  assert.ok(Array.isArray(syntax.json.smileys));
  const render = await api('/render', { method: 'POST', body: JSON.stringify({ id: 'rest:x', text: '**bold** [[one]]' }), user: 'bob' });
  assert.match(render.json.html, /<strong>bold<\/strong> <a href="\/rest\/one"/);
  const search = await api('/search?q=moving&limit=5', { user: 'bob' });
  assert.deepEqual(search.json.map((h: any) => h.id), ['rest:dst']);
  const recent = await api('/recent', { user: 'bob' });
  assert.ok(recent.json.some((c: any) => c.id === 'rest:one'));
  assert.equal((await api('/nope')).status, 404);
});

test('a page next to a namespace of the same name appears once in the tree', async () => {
  await put('/pages/treetest/parent', { text: 'Parent\n' });
  await put('/pages/treetest/parent/child', { text: 'Child\n' });
  const tree = await api('/tree?ns=treetest', { user: 'bob' });
  assert.deepEqual(tree.json.map((n: any) => `${n.kind}:${n.id}`), ['ns:treetest:parent']);
});

test('display preferences are stored per user and rendered into the page', async () => {
  assert.equal((await api('/prefs', { user: 'bob' })).json, null);
  assert.equal((await put('/prefs', { theme: 'dark', accent: 'pink' })).status, 400);
  assert.deepEqual((await put('/prefs', { theme: 'dark', accent: 'teal' })).json, { theme: 'dark', accent: 'teal' });
  assert.deepEqual((await api('/prefs', { user: 'bob' })).json, { theme: 'dark', accent: 'teal' });
  assert.equal((await put('/prefs', { theme: 'dark', accent: 'teal' }, '')).status, 401);
  const login = await fetch(w.url + '/lib/exe/jsonrpc.php', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'core.login', params: ['bob', PASSWORDS.bob] }) });
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const html = await (await fetch(w.url + '/rest/one', { headers: { cookie } })).text();
  assert.match(html, /<html [^>]*data-prefs="user" data-theme="dark" data-accent="teal">/);
});

test('$plugins[jsonrpc] = 0 and $conf[remote] = 0 switch the JSON-RPC endpoint off', async () => {
  const off = await makeWiki({ plugins: "$plugins['jsonrpc'] = 0;" });
  const noRemote = await makeWiki({ conf: { remote: '0' } });
  try {
    const call = (x: Wiki) => fetch(x.url + '/lib/exe/jsonrpc.php', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'core.getAPIVersion' }) });
    const r = await call(off);
    assert.equal(r.status, 404);
    assert.doesNotMatch(r.headers.get('content-type') ?? '', /json/);
    assert.equal((await fetch(off.url + '/api/me')).status, 200);
    const r2 = await call(noRemote);
    assert.equal(r2.status, 404);
    assert.deepEqual(await r2.json(), { error: { code: -32605, message: 'JSON-RPC server not enabled.' } });
    assert.deepEqual((await kudoRpc(noRemote, [rpc('core.getAPIVersion')]))[0], dokuRpc(noRemote, [rpc('core.getAPIVersion')])[0]);
  } finally {
    await off.close();
    await noRemote.close();
  }
});

test('remoteuser restricts JSON-RPC like DokuWiki', async () => {
  const x = await makeWiki({ conf: { remoteuser: "'@team,alice'" } });
  const y = await makeWiki({ conf: { remoteuser: "'!!not set!!'" } });
  try {
    const reqs = [rpc('core.getPage', ['start'], 'bob'), rpc('core.getPage', ['start'], 'carol'), rpc('core.getPage', ['start'], 'alice'), rpc('core.getAPIVersion', [], 'bob'), rpc('core.getPage', ['start'], '')];
    assert.deepEqual(await kudoRpc(x, reqs), dokuRpc(x, reqs));
    assert.deepEqual(await kudoRpc(y, reqs), dokuRpc(y, reqs));
  } finally {
    await x.close();
    await y.close();
  }
});
