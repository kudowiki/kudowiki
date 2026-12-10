// Account actions (register with the preregister plugin, profile, resendpwd) and the captcha
// plugin, two ways against stock DokuWiki on throwaway installs. Mail from both sides goes
// through a sendmail stand-in that writes each message to a directory.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dw } from './support/corpus.ts';
import { makeScratch, type Scratch } from './support/scratch.ts';
import { hashPassword } from '../src/auth/passhash.ts';
import { App } from '../src/server/app.ts';
import { PhpArray, phpUnserialize } from '../src/php/serialize.ts';
import { Captcha, SVG_FONTS, captchaConf, captchaServer, svgLetter } from '../src/plugins/captcha.ts';

const DWPHP = new URL('../compat/dw.php', import.meta.url).pathname;
const MAILDIR = mkdtempSync(join(tmpdir(), 'kudo-mail-'));
const SENDMAIL = join(MAILDIR, 'sendmail.sh');
writeFileSync(SENDMAIL, '#!/bin/sh\ncat > "$(dirname "$0")/$(date +%s%N)-$$.eml"\n');
chmodSync(SENDMAIL, 0o755);
process.env.KUDO_SENDMAIL = SENDMAIL;

interface Env {
  s: Scratch;
  app: App;
  url: string;
  close(): Promise<void>;
}

const envs: Env[] = [];

async function makeEnv(opts: { conf?: Record<string, string>; plugins?: string; extra?: string[]; acl?: string } = {}): Promise<Env> {
  const s = makeScratch({ plugins: opts.extra, conf: { basedir: "'/'", baseurl: "'http://kudo.test'", dnslookups: '0', ...opts.conf } });
  writeFileSync(
    join(s.root, 'conf/users.auth.php'),
    `alice:${hashPassword('wonderland', 'bcrypt')}:Alice A:alice@example.org:admin,user\nbob:${hashPassword('builder', 'smd5')}:Bob B:bob@example.org:user\n`,
  );
  writeFileSync(join(s.root, 'conf/acl.auth.php'), opts.acl ?? '*\t@ALL\t1\n*\t@user\t8\n');
  writeFileSync(join(s.root, 'conf/plugins.local.php'), `<?php\n${opts.plugins ?? ''}\n`);
  const app = new App({ root: s.root, plugins: [captchaServer] });
  const srv: Server = createServer((q, r) => void app.handle(q, r));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const env: Env = {
    s,
    app,
    url: `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`,
    close: async () => {
      await new Promise((r) => srv.close(r));
      s.cleanup();
    },
  };
  envs.push(env);
  return env;
}

after(async () => {
  for (const e of envs) await e.close();
  rmSync(MAILDIR, { recursive: true, force: true });
});

/** One request through compat/dw.php's account command, with PHP's mail() captured. */
function dwa(e: Env, input: Record<string, unknown>): { ok: boolean | null; res: any; out: string; msg: string[] } {
  const out = execFileSync('php', ['-d', `sendmail_path=${SENDMAIL}`, DWPHP, e.s.root, 'account'], { input: JSON.stringify(input) });
  return JSON.parse(out.toString('utf8'));
}

interface Msg {
  headers: Map<string, string>;
  text: string;
}

function parseMail(raw: string): Msg {
  const [head, ...rest] = raw.split(/\r?\n\r?\n/);
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    headers.set(line.slice(0, i).toLowerCase(), line.slice(i + 1).trim());
  }
  let body = rest.join('\n\n');
  const type = headers.get('content-type') ?? '';
  const boundary = /boundary="([^"]+)"/.exec(type);
  if (boundary) {
    const part = body.split('--' + boundary[1]).find((p) => /Content-Type: text\/plain/i.test(p))!;
    body = part.split(/\r?\n\r?\n/).slice(1).join('');
  }
  return { headers, text: Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8') };
}

/** Mails sent since the last call, oldest first. */
function takeMails(): Msg[] {
  const files = readdirSync(MAILDIR).filter((f) => f.endsWith('.eml')).sort();
  return files.map((f) => {
    const raw = readFileSync(join(MAILDIR, f), 'utf8');
    unlinkSync(join(MAILDIR, f));
    return parseMail(raw);
  });
}

/** A browser: cookies kept, redirects not followed. */
class Client {
  url: string;
  cookies = new Map<string, string>();
  constructor(url: string) {
    this.url = url;
  }
  async req(path: string, form?: [string, string][]) {
    const res = await fetch(this.url + path, {
      method: form ? 'POST' : 'GET',
      redirect: 'manual',
      headers: {
        cookie: [...this.cookies].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; '),
        'user-agent': 'AccountTest/1.0',
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const m = /^(\w+)=([^;]*)/.exec(c)!;
      if (m[2] === '') this.cookies.delete(m[1]);
      else this.cookies.set(m[1], decodeURIComponent(m[2]));
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, text: Buffer.from(bytes).toString('utf8'), bytes, headers: res.headers };
  }
  get(path: string) {
    return this.req(path);
  }
  post(path: string, form: [string, string][] | Record<string, string>) {
    return this.req(path, Array.isArray(form) ? form : Object.entries(form));
  }
}

const sectok = (html: string) => /name="sectok" value="([^"]+)"/.exec(html)![1];
const hiddenValue = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? null;
const unesc = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const userLine = (e: Env, login: string) => readFileSync(join(e.s.root, 'conf/users.auth.php'), 'utf8').split('\n').find((l) => l.startsWith(login + ':'));
const passwordIn = (m: Msg) => /^Password : (.*)$/m.exec(m.text)![1];
const dbEntries = (e: Env): PhpArray => {
  const f = join(e.s.root, 'data/meta/preregister/db.ser');
  return existsSync(f) ? (phpUnserialize(readFileSync(f)) as PhpArray) : new PhpArray();
};

async function login(c: Client, user: string, pass: string) {
  const form = await c.get('/start?do=login');
  return c.post('/start', { do: 'login', sectok: sectok(form.text), id: 'start', u: user, p: pass });
}

// --- preregister ---

let pre: Env;
before(async () => {
  pre = await makeEnv();
});

test('a preregistration started in kudowiki is confirmed by DokuWiki', async () => {
  takeMails();
  const c = new Client(pre.url);
  const form = await c.get('/start?do=register');
  assert.equal(form.status, 200);
  assert.equal(hiddenValue(form.text, 'do'), 'preregistercheck');
  const sel = hiddenValue(form.text, 'sel')!;
  const cards = [...form.text.matchAll(/name="card\[\]" value="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(cards.length, 10);
  const matching = cards.filter((x) => sel.includes(x));
  assert.ok(matching.length >= 3);
  const base: [string, string][] = [['sectok', sectok(form.text)], ['do', 'preregistercheck'], ['save', '0'], ['sel', sel], ['login', 'newbie'], ['fullname', 'New Bie'], ['email', 'newbie@example.org']];

  const wrong = cards.filter((x) => !sel.includes(x)).slice(0, 1);
  const bad = await c.post('/start', [...base, ...wrong.map((x): [string, string] => ['card[]', x]), ['preregister', 'Submit']]);
  assert.match(bad.text, /Your selections do not match the cards/);
  assert.equal(dbEntries(pre).size, 0);

  const ok = await c.post('/start', [...base, ...matching.map((x): [string, string] => ['card[]', x]), ['preregister', 'Submit']]);
  assert.equal(ok.status, 200);
  assert.match(ok.text, /An email with a confirmation link has been sent/);
  const [m] = takeMails();
  assert.equal(m.headers.get('to'), 'newbie@example.org');
  assert.equal(m.headers.get('subject'), '[scratch] Confirm Your Registration');
  const link = /http:\/\/kudo\.test\/start\?do=preregistercheck&prereg=([a-f0-9]{32})/.exec(m.text)!;
  assert.ok(link, m.text);
  const db = dbEntries(pre);
  const entry = db.get(link[1]) as PhpArray;
  assert.deepEqual([...entry.keys()], ['sectok', 'do', 'save', 'sel', 'login', 'fullname', 'email', 'card', 'preregister', 'savetime']);
  assert.ok(entry.get('card') instanceof PhpArray);

  const r = dwa(pre, { act: 'prereg_confirm', prereg: link[1] });
  assert.deepEqual(r.msg, ['The user has been created and the password was sent by email.']);
  assert.equal(dbEntries(pre).has(link[1]), false);
  assert.match(userLine(pre, 'newbie')!, /^newbie:\$2y\$10\$[^:]+:New Bie:newbie@example\.org:user$/);
  const [pw] = takeMails();
  assert.equal(pw.headers.get('to'), 'New Bie <newbie@example.org>');
  assert.equal(pw.headers.get('subject'), '[scratch] Your DokuWiki password');
  const pass = passwordIn(pw);
  assert.deepEqual(dw('login', [['newbie', pass]], pre.s.root), [true]);
  assert.equal((await login(c, 'newbie', pass)).status, 303);
});

test('a preregistration made in DokuWiki is confirmed by kudowiki', async () => {
  takeMails();
  const post = { sectok: 'x', do: 'preregistercheck', save: '0', sel: 'AH10C3D', login: 'fromdw', fullname: 'From Dw', email: 'fromdw@example.org', card: ['10C'], preregister: 'Submit' };
  const r = dwa(pre, { act: 'preregister', post, id: 'start' });
  assert.match(r.out, /An email with a confirmation link has been sent/);
  const [m] = takeMails();
  const link = /http:\/\/kudo\.test(\/start\?do=preregistercheck&prereg=[a-f0-9]{32})/.exec(m.text)!;
  assert.ok(link, m.text);

  const c = new Client(pre.url);
  const res = await c.get(link[1]);
  assert.equal(res.status, 200);
  assert.match(res.text, /The user has been created and the password was sent by email\./);
  assert.match(userLine(pre, 'fromdw')!, /^fromdw:\$2y\$10\$[^:]+:From Dw:fromdw@example\.org:user$/);
  assert.equal(dbEntries(pre).size, 0);
  const [pw] = takeMails();
  assert.equal(pw.headers.get('to'), 'From Dw <fromdw@example.org>');
  assert.deepEqual(dw('login', [['fromdw', passwordIn(pw)]], pre.s.root), [true]);

  const again = await c.get(link[1]);
  assert.match(again.text, /This confirmation id is no longer valid/);
});

// --- plain registration, profile and resendpwd ---

let plain: Env;
before(async () => {
  plain = await makeEnv({ plugins: "$plugins['preregister'] = 0;", conf: { autopasswd: '0', htmlmail: '0', registernotify: "'admins@example.org'" } });
});

test('registration writes the users.auth.php line DokuWiki writes, and both notify alike', async () => {
  takeMails();
  const c = new Client(plain.url);
  const form = await c.get('/start?do=register');
  assert.equal(hiddenValue(form.text, 'do'), 'register');
  assert.match(form.text, /name="passchk"/);
  const res = await c.post('/start', { sectok: sectok(form.text), do: 'register', save: '1', login: 'Kudo User', pass: 'kudo pass 1', passchk: 'kudo pass 1', fullname: 'Kudo <User>', email: 'kudo@example.org' });
  assert.equal(res.status, 200);
  assert.match(res.text, /The user has been created\./);
  const dr = dwa(plain, { act: 'register', post: { save: '1', login: 'Doku User', pass: 'doku pass 1', passchk: 'doku pass 1', fullname: 'Doku <User>', email: 'doku@example.org' } });
  assert.equal(dr.ok, true);

  const k = userLine(plain, 'kudo_user')!.split(':');
  const d = userLine(plain, 'doku_user')!.split(':');
  assert.deepEqual([k[2], k[3], k[4]], ['Kudo User', 'kudo@example.org', 'user']);
  assert.deepEqual([d[2], d[3], d[4]], ['Doku User', 'doku@example.org', 'user']);
  assert.equal(k[1].slice(0, 7), d[1].slice(0, 7));
  assert.deepEqual(dw('login', [['kudo_user', 'kudo pass 1'], ['doku_user', 'doku pass 1']], plain.s.root), [true, true]);
  assert.equal(plain.app.users.checkPass('doku_user', 'doku pass 1'), true);

  const [km, dm] = takeMails();
  for (const m of [km, dm]) {
    assert.equal(m.headers.get('to'), '(undisclosed-recipients)');
    assert.equal(m.headers.get('bcc'), 'admins@example.org');
  }
  assert.equal(km.headers.get('subject'), '[scratch] new user: kudo_user');
  assert.equal(dm.headers.get('subject'), '[scratch] new user: doku_user');
  const same = ['from', 'x-mailer', 'x-dokuwiki-title', 'x-dokuwiki-server', 'x-auto-response-suppress', 'list-id', 'mime-version', 'content-type', 'content-transfer-encoding'];
  for (const h of same) assert.equal(km.headers.get(h), dm.headers.get(h), h);
  assert.deepEqual([...km.headers.keys()].sort(), [...dm.headers.keys()].sort());
  const norm = (t: string) => t.replace(/(kudo|doku)/gi, 'X').replace(/^(Date|Browser) +: .*$/gm, '$1');
  assert.equal(norm(km.text), norm(dm.text));
  assert.match(km.text, /^User name   : kudo_user$/m);
  assert.match(km.text, /\n-- \nThis mail was generated by DokuWiki at\nhttp:\/\/kudo\.test\/\n$/);

  const dup = await c.post('/start', { sectok: sectok(form.text), do: 'register', save: '1', login: 'alice', pass: 'x', passchk: 'x', fullname: 'A', email: 'a@example.org' });
  assert.match(dup.text, /Sorry, a user with this login already exists\./);
  const badpass = await c.post('/start', { sectok: sectok(form.text), do: 'register', save: '1', login: 'carl', pass: 'x', passchk: 'y', fullname: 'C', email: 'c@example.org' });
  assert.match(badpass.text, /The two given passwords are not identical/);
  assert.equal((await c.post('/start', { do: 'register', save: '1', login: 'z', pass: 'x', passchk: 'x', fullname: 'Z', email: 'z@example.org' })).status, 403);
});

test('a password changed in the profile works in DokuWiki and keeps the session', async () => {
  const c = new Client(plain.url);
  assert.equal((await login(c, 'bob', 'builder')).status, 303);
  const page = await c.get('/start');
  assert.match(page.text, /do=profile/);
  const form = await c.get('/start?do=profile');
  assert.equal(form.status, 200);
  assert.match(form.text, /value="Bob B"/);
  const fields = { sectok: sectok(form.text), do: 'profile', save: '1', fullname: 'Bob Builder', email: 'bob@example.org', newpass: 'new bob', passchk: 'new bob' };
  const wrong = await c.post('/start', { ...fields, oldpass: 'nope' });
  assert.match(wrong.text, /Sorry, the password was wrong/);
  const ok = await c.post('/start', { ...fields, oldpass: 'builder' });
  assert.match(ok.text, /User profile successfully updated\./);
  assert.match(ok.headers.get('set-cookie') ?? '', /KUDOAUTH=/);
  assert.match((await c.get('/start')).text, /class="[^"]*signed-in/);
  assert.deepEqual(dw('login', [['bob', 'new bob'], ['bob', 'builder']], plain.s.root), [true, false]);
  assert.match(userLine(plain, 'bob')!, /^bob:[^:]+:Bob Builder:bob@example\.org:user$/);
});

test('profile deletion follows disableactions', async () => {
  const c = new Client(plain.url);
  plain.app.users.create({ login: 'gone', pass: 'bye bye', name: 'Gone', mail: 'gone@example.org', grps: ['user'] });
  assert.equal((await login(c, 'gone', 'bye bye')).status, 303);
  const form = await c.get('/start?do=profile');
  assert.match(form.text, /name="do" value="profile_delete"/);
  const res = await c.post('/start', { sectok: sectok(form.text), do: 'profile_delete', delete: '1', confirm_delete: '1', oldpass: 'bye bye' });
  assert.match(res.text, /Your user account has been deleted/);
  assert.equal(userLine(plain, 'gone'), undefined);
  assert.equal(c.cookies.has('KUDOAUTH'), false);

  const off = await makeEnv({ conf: { disableactions: "'profile_delete,register'" } });
  const c2 = new Client(off.url);
  assert.equal((await login(c2, 'bob', 'builder')).status, 303);
  const f2 = await c2.get('/start?do=profile');
  assert.doesNotMatch(f2.text, /profile_delete/);
  const del = await c2.post('/start', { sectok: sectok(f2.text), do: 'profile_delete', delete: '1', confirm_delete: '1', oldpass: 'builder' });
  assert.match(del.text, /This wiki does not support deleting users/);
  assert.ok(userLine(off, 'bob'));
  const anon = new Client(off.url);
  const lf = await anon.get('/start?do=login');
  assert.doesNotMatch(lf.text, /do=register/);
  assert.match(lf.text, /do=resendpwd/);
});

test('a resendpwd token from kudowiki is redeemed by DokuWiki, and the other way round', async () => {
  takeMails();
  const c = new Client(pre.url);
  const form = await c.get('/start?do=resendpwd');
  const res = await c.post('/start', { sectok: sectok(form.text), do: 'resendpwd', save: '1', login: 'alice' });
  assert.match(res.text, /A confirmation link has been sent by email\./);
  const [m] = takeMails();
  assert.equal(m.headers.get('to'), 'Alice A <alice@example.org>');
  const token = /http:\/\/kudo\.test\/start\?do=resendpwd&pwauth=([a-f0-9]{32})/.exec(m.text)![1];
  const tfile = join(pre.s.root, 'data/cache', token[0], `${token}.pwauth`);
  assert.equal(readFileSync(tfile, 'utf8'), 'alice');
  const r = dwa(pre, { act: 'resendpwd', get: { do: 'resendpwd', pwauth: token } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.msg, ['Your new password has been sent by email.']);
  assert.equal(existsSync(tfile), false);
  const [pw] = takeMails();
  assert.equal(pre.app.users.checkPass('alice', passwordIn(pw)), true);

  const d = dwa(pre, { act: 'resendpwd', post: { do: 'resendpwd', save: '1', login: 'bob' } });
  assert.equal(d.ok, true);
  const [dm] = takeMails();
  const link = /http:\/\/kudo\.test(\/start\?do=resendpwd&pwauth=[a-f0-9]{32})/.exec(dm.text)![1];
  const done = await new Client(pre.url).get(link);
  assert.match(done.text, /Your new password has been sent by email\./);
  const [kpw] = takeMails();
  assert.equal(kpw.headers.get('subject'), '[scratch] Your DokuWiki password');
  assert.deepEqual(dw('login', [['bob', passwordIn(kpw)]], pre.s.root), [true]);
  assert.match((await new Client(pre.url).get(link)).text, /this auth code is not valid/);
});

test('without autopasswd the reset link asks for the new password', async () => {
  takeMails();
  dwa(plain, { act: 'resendpwd', post: { do: 'resendpwd', save: '1', login: 'alice' } });
  const [m] = takeMails();
  const link = /http:\/\/kudo\.test(\/start\?do=resendpwd&pwauth=([a-f0-9]{32}))/.exec(m.text)!;
  const c = new Client(plain.url);
  const form = await c.get(link[1]);
  assert.match(form.text, /name="passchk"/);
  const res = await c.post(link[1], { sectok: sectok(form.text), do: 'resendpwd', pwauth: link[2], pass: 'chosen one', passchk: 'chosen one' });
  assert.equal(res.status, 200);
  assert.deepEqual(dw('login', [['alice', 'chosen one']], plain.s.root), [true]);
  assert.equal(takeMails().length, 0);
});

// --- captcha plugin ---

let cap: Env;
before(async () => {
  cap = await makeEnv({
    extra: ['captcha'],
    conf: { "plugin']['captcha']['mode": "'svgaudio'", "plugin']['preregister']['captcha": "'captcha plugin'" },
    acl: '*\t@ALL\t8\n',
  });
});

const helper = (id = 'start') => new Captcha(cap.app.wiki, captchaConf(cap.app.wiki)!, id, '127.0.0.1', '/');

function captchaFields(html: string, h: Captcha): { secret: string } {
  const secret = hiddenValue(html, h.fieldSec);
  assert.ok(secret, 'captcha secret field');
  assert.match(html, new RegExp(`name="${h.fieldIn}"`));
  assert.match(html, new RegExp(`name="${h.fieldHp}"`));
  return { secret: unesc(secret) };
}

test('captcha challenges from either side are answered on the other', async () => {
  takeMails();
  const h = helper();
  const c = new Client(cap.url);
  const form = await c.get('/start?do=register');
  assert.doesNotMatch(form.text, /card\[\]/);
  assert.match(form.text, /<svg width="[\d.]+px" height="100px" viewBox="0 0 [\d.]+ 100"><path d="M/);
  const { secret } = captchaFields(form.text, h);
  const code = dwa(cap, { act: 'captcha_code', secret }).res;
  assert.match(code, /^[A-Z]{5}$/);
  assert.equal(h.code(h.decrypt(secret)), code);
  const answer = { [h.fieldSec]: secret, [h.fieldIn]: code.toLowerCase(), [h.fieldHp]: '' };
  assert.equal(dwa(cap, { act: 'captcha_check', post: answer }).ok, true);
  assert.equal(dwa(cap, { act: 'captcha_check', post: answer }).ok, false, 'one-time cookie consumed');

  const wav = await c.get(`/lib/plugins/captcha/wav.php?${new URLSearchParams({ secret, id: 'start' })}`);
  assert.equal(wav.status, 200);
  assert.equal(wav.headers.get('content-type'), 'audio/x-wav');
  const phpWav = Buffer.from(dwa(cap, { act: 'captcha_audio', secret }).res, 'base64');
  assert.ok(Buffer.from(wav.bytes).equals(phpWav), 'same wav as the plugin');

  const html = dwa(cap, { act: 'captcha_html' }).res as string;
  const d = captchaFields(html, h);
  const dcode = h.code(h.decrypt(d.secret));
  const fields: [string, string][] = [['sectok', sectok(form.text)], ['do', 'preregistercheck'], ['save', '0'], ['login', 'capper'], ['fullname', 'Cap Per'], ['email', 'capper@example.org']];
  const bad = await c.post('/start', [...fields, [h.fieldSec, d.secret], [h.fieldIn, 'WRONG'], [h.fieldHp, ''], ['preregister', 'Submit']]);
  assert.match(bad.text, /the CAPTCHA wasn&#39;t answered correctly/);
  const ok = await c.post('/start', [...fields, [h.fieldSec, d.secret], [h.fieldIn, dcode], [h.fieldHp, ''], ['preregister', 'Submit']]);
  assert.match(ok.text, /An email with a confirmation link has been sent/);
  assert.equal(takeMails().length, 1);
  assert.equal(dbEntries(cap).size, 1);
});

test('login protection counts failures per IP on both sides', async () => {
  const c = new Client(cap.url);
  const h = helper();
  for (let i = 0; i < 2; i++) assert.equal((await login(c, 'alice', 'bad')).status, 401);
  assert.equal(dwa(cap, { act: 'ipcount' }).res, 2);
  assert.doesNotMatch((await c.get('/start?do=login')).text, new RegExp(h.fieldIn));
  assert.equal(dwa(cap, { act: 'login', post: { u: 'alice', p: 'bad' } }).ok, false);
  const form = await c.get('/start?do=login');
  const { secret } = captchaFields(form.text, h);
  const plainTry = await c.post('/start', { do: 'login', sectok: sectok(form.text), id: 'start', u: 'alice', p: 'wonderland' });
  assert.equal(plainTry.status, 401);
  assert.match(plainTry.text, /the CAPTCHA wasn&#39;t answered correctly/);
  const r = await c.post('/start', { do: 'login', sectok: sectok(form.text), id: 'start', u: 'alice', p: 'wonderland', [h.fieldSec]: secret, [h.fieldIn]: h.code(h.decrypt(secret)), [h.fieldHp]: '' });
  assert.equal(r.status, 303);
  assert.equal(dwa(cap, { act: 'ipcount' }).res, 0);
});

test('anonymous saves need the captcha', async () => {
  const c = new Client(cap.url);
  const h = helper('anon:page');
  const form = await c.get('/anon/page?do=edit');
  const { secret } = captchaFields(form.text, h);
  const base = { sectok: sectok(form.text), id: 'anon:page', do: 'save', wikitext: 'hello\n', summary: '' };
  const bad = await c.post('/anon/page', base);
  assert.equal(bad.status, 200);
  assert.match(bad.text, /Preview/);
  assert.equal(cap.app.pages.exists('anon:page'), false);
  const ok = await c.post('/anon/page', { ...base, [h.fieldSec]: secret, [h.fieldIn]: h.code(h.decrypt(secret)), [h.fieldHp]: '' });
  assert.equal(ok.status, 303);
  assert.equal(cap.app.pages.exists('anon:page'), true);
});

test('captcha letters are drawn as the plugin draws them', () => {
  for (const font of SVG_FONTS) {
    for (const [char, size, spacing, x, y] of [['A', 50, 0.1, 0, 0], ['Q', 73, 0.3, 41.25, 17], ['W', 90, 0.4, 120.5, 3]] as const) {
      const php = dwa(cap, { act: 'svg_letter', font, char, size, spacing, x, y }).res;
      const ts = svgLetter(font, char, size, spacing, x, y);
      assert.equal(ts.d, /<path d="([^"]*)"/.exec(php.xml)![1], `${font} ${char}`);
      assert.ok(Math.abs(ts.width - php.width) < 1e-9);
    }
  }
});
