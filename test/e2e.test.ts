// Two-way test over HTTP: a stock DokuWiki container and a kudowiki container share
// one conf/ and data/ directory; every change made through one is checked through the other.
// Runs only with KUDO_E2E=1 (needs docker and the fixtures' DokuWiki tarball).

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hashPassword } from '../src/auth/passhash.ts';
import { FIXTURES } from './support/corpus.ts';

const ENABLED = process.env.KUDO_E2E === '1';
const REPO = resolve(import.meta.dirname, '..');
let DW = '';
let KW = '';
const PNG = readFileSync(join(REPO, 'public/lib/images/fileicons/32x32/png.png'));

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', env: { ...process.env, DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? '/tmp/kudo-e2e-docker' } });
}

/** Minimal browser: cookie jar, no redirect following, form scraping. */
class Client {
  jar = new Map<string, string>();
  base: string;
  constructor(base: string) {
    this.base = base;
  }

  async req(path: string, init: RequestInit = {}): Promise<{ status: number; text: string; location: string | null; body: Buffer }> {
    const headers = new Headers(init.headers);
    if (this.jar.size) headers.set('Cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const res = await fetch(this.base + path, { ...init, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      const v = kv.slice(i + 1);
      if (v === '' || v === 'deleted') this.jar.delete(kv.slice(0, i));
      else this.jar.set(kv.slice(0, i), v);
    }
    const body = Buffer.from(await res.arrayBuffer());
    return { status: res.status, text: body.toString('utf8'), location: res.headers.get('location'), body };
  }

  get(path: string) {
    return this.req(path);
  }

  post(path: string, fields: Record<string, string>) {
    return this.req(path, { method: 'POST', body: new URLSearchParams(fields) });
  }

  upload(path: string, fields: Record<string, string>, fileField: string, name: string, data: Buffer) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    fd.append(fileField, new Blob([new Uint8Array(data)]), name);
    return this.req(path, { method: 'POST', body: fd });
  }
}

/** Hidden and text inputs of the first form containing `marker`. */
function formFields(html: string, marker: string): Record<string, string> {
  const forms = html.match(/<form[\s\S]*?<\/form>/g) ?? [];
  const form = forms.find((f) => f.includes(marker));
  assert.ok(form, `no form with ${marker}`);
  const out: Record<string, string> = {};
  for (const m of form.matchAll(/<input\b[^>]*>/g)) {
    const name = /\bname="([^"]*)"/.exec(m[0])?.[1];
    const type = /\btype="([^"]*)"/.exec(m[0])?.[1] ?? 'text';
    if (!name || type === 'checkbox' || type === 'submit') continue;
    out[name] = decode(/\bvalue="([^"]*)"/.exec(m[0])?.[1] ?? '');
  }
  const ta = /<textarea\b[^>]*name="wikitext"[^>]*>([\s\S]*?)<\/textarea>/.exec(form);
  if (ta) out.wikitext = decode(ta[1]).replace(/^\r?\n/, '');
  return out;
}

function decode(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

async function dwLogin(c: Client, user: string) {
  const f = formFields((await c.get('/doku.php?id=start&do=login')).text, 'name="u"');
  const r = await c.post('/doku.php', { ...f, do: 'login', id: 'start', u: user, p: `${user}-pw` });
  assert.ok(r.status === 302 || r.status === 303, `DokuWiki login for ${user}: ${r.status}`);
}

async function kwLogin(c: Client, user: string, pass = `${user}-pw`) {
  const f = formFields((await c.get('/start?do=login')).text, 'name="u"');
  const r = await c.post('/start?do=login', { ...f, u: user, p: pass });
  assert.equal(r.status, 303, `kudowiki login for ${user}`);
}

async function dwSave(c: Client, id: string, text: string, summary: string) {
  const page = await c.get(`/doku.php?id=${id}&do=edit`);
  const f = formFields(page.text, 'name="wikitext"');
  const r = await c.post('/doku.php', { ...f, id, wikitext: text, summary, 'do[save]': '1' });
  assert.ok(r.status === 302 || r.status === 303, `DokuWiki save ${id}: ${r.status}`);
}

async function kwSave(c: Client, id: string, text: string, summary: string) {
  const page = await c.get(`/${id.replace(/:/g, '/')}?do=edit`);
  const f = formFields(page.text, 'name="wikitext"');
  const r = await c.post(`/${id.replace(/:/g, '/')}`, { ...f, wikitext: text, summary, do: 'save' });
  assert.equal(r.status, 303, `kudowiki save ${id}`);
}

const raw = async (c: Client, id: string) => (await c.get(`/_export/raw/${id.replace(/:/g, '/')}`)).text;

describe('DokuWiki <-> kudowiki over HTTP', { skip: !ENABLED && 'set KUDO_E2E=1' }, () => {
  let site = '';
  const names = { dw: `kudo-e2e-dw-${process.pid}`, kw: `kudo-e2e-kw-${process.pid}` };

  before(async () => {
    const cfg = process.env.DOCKER_CONFIG ?? '/tmp/kudo-e2e-docker';
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, 'config.json'), '{}');
    docker('build', '-q', '-t', 'kudowiki-e2e-dokuwiki', '--build-arg', `UID=${process.getuid!()}`, '--build-arg', `GID=${process.getgid!()}`, '-f', join(REPO, 'test/e2e/dokuwiki.Dockerfile'), FIXTURES);
    docker('build', '-q', '-t', 'kudowiki-e2e', REPO);

    site = mkdtempSync(join(tmpdir(), 'kudo-e2e-'));
    const dist = join(FIXTURES, 'dw-dl/dokuwiki-2026-07-14d');
    cpSync(join(dist, 'conf'), join(site, 'conf'), { recursive: true });
    cpSync(join(dist, 'data'), join(site, 'data'), { recursive: true });
    const users = ['alice', 'bob'].map((u) => `${u}:${hashPassword(`${u}-pw`, 'bcrypt')}:${u[0].toUpperCase() + u.slice(1)}:${u}@example.org:user`);
    writeFileSync(join(site, 'conf/users.auth.php'), `# users\n${users.join('\n')}\n`);
    writeFileSync(join(site, 'conf/acl.auth.php'), '# acl\n*\t@ALL\t1\n*\t@user\t16\nprivate:*\t@ALL\t0\nprivate:*\talice\t16\n');
    writeFileSync(join(site, 'conf/local.php'), [
      '<?php',
      "$conf['title'] = 'e2e';",
      "$conf['useacl'] = 1;",
      "$conf['authtype'] = 'authplain';",
      "$conf['superuser'] = '@admin';",
      "$conf['userewrite'] = 1;",
      "$conf['useslash'] = 1;",
      "$conf['passcrypt'] = 'bcrypt';",
      "$conf['allowrename'] = '@user';",
      "$conf['plugin']['move']['allowrename'] = '@user';",
      '',
    ].join('\n'));
    const uid = `${process.getuid!()}:${process.getgid!()}`;
    docker('run', '-d', '--name', names.dw, '-p', '127.0.0.1::80',
      '-v', `${site}/conf:/var/www/html/conf`, '-v', `${site}/data:/var/www/html/data`, 'kudowiki-e2e-dokuwiki');
    docker('run', '-d', '--name', names.kw, '--user', uid, '-p', '127.0.0.1::8080', '-e', 'KUDO_TRUST_PROXY=0',
      '-v', `${site}/conf:/var/www/html/conf`, '-v', `${site}/data:/var/www/html/data`, 'kudowiki-e2e');
    DW = 'http://' + docker('port', names.dw, '80/tcp').trim().split('\n')[0];
    KW = 'http://' + docker('port', names.kw, '8080/tcp').trim().split('\n')[0];
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(DW + '/doku.php')).status < 500 && (await fetch(KW + '/')).status < 500) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('containers did not come up:\n' + docker('logs', names.dw) + docker('logs', names.kw));
  });

  after(() => {
    if (process.env.KUDO_E2E_KEEP) return console.log(`kept ${names.dw} (${DW}), ${names.kw} (${KW}), site ${site}`);
    for (const n of Object.values(names)) {
      try { docker('rm', '-f', n); } catch {}
    }
    if (site) rmSync(site, { recursive: true, force: true });
  });

  it('page saved in kudowiki is served by DokuWiki with its revision', async () => {
    const k = new Client(KW);
    await kwLogin(k, 'alice');
    const text = '====== From kudowiki ======\n\nSome **bold** text and a [[e2e:fromdw|link]].\n';
    await kwSave(k, 'e2e:fromkudo', text, 'created in kudowiki');
    const d = new Client(DW);
    assert.equal(await raw(d, 'e2e:fromkudo'), text);
    const revs = (await d.get('/e2e/fromkudo?do=revisions')).text;
    assert.match(revs, /created in kudowiki/);
    const shown = (await d.get('/e2e/fromkudo')).text;
    assert.match(shown, /<strong>bold<\/strong>/);
  });

  it('page saved in DokuWiki is served by kudowiki, then edited there', async () => {
    const d = new Client(DW);
    await dwLogin(d, 'bob');
    const text = '===== From DokuWiki =====\n\n  * one\n  * two\n';
    await dwSave(d, 'e2e:fromdw', text, 'created in DokuWiki');
    const k = new Client(KW);
    assert.equal(await raw(k, 'e2e:fromdw'), text);
    assert.match((await k.get('/e2e/fromdw?do=revisions')).text, /created in DokuWiki/);

    await kwLogin(k, 'alice');
    await kwSave(k, 'e2e:fromdw', text + '  * three\n', 'third item');
    assert.equal(await raw(d, 'e2e:fromdw'), text + '  * three\n');
    const revs = (await d.get('/e2e/fromdw?do=revisions')).text;
    assert.match(revs, /third item/);
    assert.match(revs, /created in DokuWiki/);
    assert.match((await d.get('/e2e/fromdw?do=diff')).text, /three/);
  });

  it('locks are honored in both directions', async () => {
    const k = new Client(KW);
    const d = new Client(DW);
    await kwLogin(k, 'alice');
    await dwLogin(d, 'bob');
    await k.get('/e2e/fromkudo?do=edit');
    assert.match((await d.get('/doku.php?id=e2e:fromkudo&do=edit')).text, /Currently locked by/);
    await k.post('/e2e/fromkudo', { ...formFields((await k.get('/e2e/fromkudo?do=edit')).text, 'name="wikitext"'), do: 'cancel' });

    await d.get('/doku.php?id=e2e:fromdw&do=edit');
    assert.match((await k.get('/e2e/fromdw?do=edit')).text, /currently being edited by Bob/);
    await d.get('/doku.php?id=e2e:fromdw&do=cancel');
  });

  it('move in kudowiki is consistent for DokuWiki', async () => {
    const k = new Client(KW);
    await kwLogin(k, 'alice');
    const page = await k.get('/e2e/fromdw?do=move');
    const r = await k.post('/e2e/fromdw?do=move', { ...formFields(page.text, 'name="newid"'), newid: 'e2e:moved' });
    assert.equal(r.status, 303);
    const d = new Client(DW);
    assert.match(await raw(d, 'e2e:moved'), /From DokuWiki/);
    assert.match((await d.get('/e2e/fromdw')).text, /does not exist (yet|anymore)/);
    assert.match(await raw(d, 'e2e:fromkudo'), /\[\[e2e:moved\|link\]\]/);
    assert.match((await d.get('/e2e/moved?do=revisions')).text, /e2e:fromdw/);
  });

  it('media uploaded on either side is served by the other', async () => {
    const k = new Client(KW);
    await kwLogin(k, 'alice');
    const mp = await k.get('/start?do=media&ns=e2e');
    const kf = formFields(mp.text, 'name="upload"');
    await k.upload('/start?do=media&ns=e2e', { ...kf, ns: 'e2e' }, 'upload', 'fromkudo.png', PNG);
    const d = new Client(DW);
    assert.deepEqual((await d.get('/lib/exe/fetch.php?media=e2e:fromkudo.png')).body, PNG);

    await dwLogin(d, 'bob');
    const sectok = formFields((await d.get('/doku.php?id=start&do=edit')).text, 'name="wikitext"').sectok;
    const up = await d.upload('/lib/exe/mediamanager.php', { sectok, ns: 'e2e', mediaid: 'fromdw.png' }, 'Filedata', 'fromdw.png', PNG);
    assert.match(up.text, /ok/);
    assert.deepEqual((await k.get('/_media/e2e/fromdw.png')).body, PNG);
    assert.match((await k.get('/start?do=recent&show_changes=media')).text, /fromdw\.png/);

    // a resized image URL rendered by DokuWiki (with its fetch token) works on kudowiki
    await dwSave(d, 'e2e:gallery', '{{e2e:fromdw.png?16}}\n', 'image');
    const src = /<img src="(\/_media\/[^"]+)"/.exec((await d.get('/e2e/gallery')).text)![1].replace(/&amp;/g, '&');
    assert.match(src, /w=16&tok=[0-9a-f]{6}/);
    const thumb = await k.get(src);
    assert.equal(thumb.status, 200);
    assert.equal(thumb.body.readUInt32BE(16), 16);
    assert.equal((await k.get(src.replace(/tok=\w+/, 'tok=000000'))).status, 412);
  });

  it('a password changed in DokuWiki works for a kudowiki login', async () => {
    const d = new Client(DW);
    await dwLogin(d, 'bob');
    const f = formFields((await d.get('/doku.php?id=start&do=profile')).text, 'name="newpass"');
    const r = await d.post('/doku.php', { ...f, do: 'profile', id: 'start', newpass: 'bob-new', passchk: 'bob-new', oldpass: 'bob-pw', save: '1' });
    assert.ok(r.status < 400);
    await kwLogin(new Client(KW), 'bob', 'bob-new');
  });

  it('ACL denials match', async () => {
    const d = new Client(DW);
    await dwLogin(d, 'alice');
    await dwSave(d, 'private:note', 'secret\n', 'private');
    const anon = new Client(KW);
    assert.doesNotMatch((await anon.get('/private/note')).text, /secret/);
    assert.notEqual((await anon.get('/_export/raw/private/note')).text, 'secret\n');
    const k = new Client(KW);
    await kwLogin(k, 'alice');
    assert.equal(await raw(k, 'private:note'), 'secret\n');
  });
});
