// Two-way storage compatibility with stock DokuWiki, checked through the PHP harness
// on throwaway installs.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dw } from './support/corpus.ts';
import { makeScratch, type Scratch } from './support/scratch.ts';
import { Wiki } from '../src/wiki/wiki.ts';
import { PageStore } from '../src/wiki/pages.ts';
import { UserStore } from '../src/auth/users.ts';
import { Acl } from '../src/auth/acl.ts';
import { checkLock, lock } from '../src/wiki/locks.ts';
import { hashPassword } from '../src/auth/passhash.ts';

let s: Scratch;
let wiki: Wiki;
let pages: PageStore;
const alice = { user: 'alice', name: 'Alice A', ip: '127.0.0.1' };

before(() => {
  s = makeScratch();
  writeFileSync(
    join(s.root, 'conf/users.auth.php'),
    `# users\nalice:${hashPassword('wonderland', 'bcrypt')}:Alice A:alice@example.org:admin,user\nbob:${hashPassword('builder', 'smd5')}:Bob B:bob@example.org:user,team\n`,
  );
  writeFileSync(join(s.root, 'conf/acl.auth.php'), '*\t@ALL\t1\n*\t@user\t8\nteam:*\t@ALL\t0\nteam:*\t@team\t16\nteam:secret\tbob\t0\nusers:%USER%:*\t%USER%\t16\n');
  wiki = new Wiki(s.root);
  pages = new PageStore(wiki);
});

after(() => s.cleanup());

const revs = (id: string) => dw('revisions', [id], s.root)[id];
const strip = (r: any) => ({ type: r.type, user: r.user, sum: r.sum, extra: r.extra, sizechange: r.sizechange });

test('pages saved by kudowiki read back identically in DokuWiki', () => {
  const r1 = pages.save('play:one', 'Hello\n', 'first', alice)!;
  utimesSync(wiki.wikiFN('play:one'), r1.rev - 5, r1.rev - 5);
  // backdate so the next save gets a distinct revision
  pages.changelog('play:one').reset();
  const r2 = pages.save('play:one', 'Hello world\n', 'second', alice)!;
  const d = revs('play:one');
  assert.equal(d.text, 'Hello world\n');
  assert.equal(d.current.date, r2.rev);
  assert.deepEqual(strip(d.current), { type: 'E', user: 'alice', sum: 'second', extra: '', sizechange: 6 });
  const all = d.revisions.map(strip);
  assert.equal(all.length >= 2, true);
  assert.deepEqual(all.at(-1), { type: 'C', user: 'alice', sum: 'first', extra: '', sizechange: 6 });
  const raw = dw('rawrev', d.revisions.map((r: any) => ['play:one', r.date]), s.root);
  assert.ok(raw.includes('Hello world\n'));
});

test('DokuWiki saves are read by kudowiki', () => {
  dw('save', { id: 'play:two', text: 'From DokuWiki\n', summary: 'dw made this', user: 'bob' }, s.root);
  const log = pages.changelog('play:two');
  const cur = log.currentRevisionInfo();
  assert.ok(cur);
  assert.equal(cur.type, 'C');
  assert.equal(cur.user, 'bob');
  assert.equal(cur.sum, 'dw made this');
  assert.equal(pages.raw('play:two'), 'From DokuWiki\n');
  assert.equal(pages.raw('play:two', cur.date), 'From DokuWiki\n');
});

test('external edits are recorded once, by whoever sees them first', () => {
  const r = pages.save('play:ext', 'v1\n', '', alice)!;
  writeFileSync(wiki.wikiFN('play:ext'), 'v2 edited on disk\n');
  utimesSync(wiki.wikiFN('play:ext'), r.rev + 10, r.rev + 10);
  const cur = pages.changelog('play:ext').currentRevisionInfo();
  assert.ok(cur);
  assert.equal(cur.sum, 'external edit');
  assert.equal(cur.date, r.rev + 10);
  const d = revs('play:ext');
  assert.equal(d.current.date, r.rev + 10);
  assert.equal(d.revisions.filter((x: any) => x.sum === 'external edit').length, 1);
});

test('metadata written by kudowiki matches DokuWiki', () => {
  dw('save', { id: 'meta:dw', text: 'Same text\n', summary: 's', user: 'alice' }, s.root);
  pages.save('meta:kudo', 'Same text\n', 's', { ...alice, name: null });
  const m = dw('meta', ['meta:dw', 'meta:kudo'], s.root);
  const norm = (x: any) => {
    const p = structuredClone(x.persistent);
    for (const k of Object.keys(p.date ?? {})) p.date[k] = 0;
    p.last_change.date = 0;
    p.last_change.id = '';
    return p;
  };
  assert.deepEqual(norm(m['meta:kudo']), norm(m['meta:dw']));
});

test('deletions show up in DokuWiki', () => {
  const r = pages.save('play:gone', 'temp\n', '', alice)!;
  utimesSync(wiki.wikiFN('play:gone'), r.rev - 5, r.rev - 5);
  pages.changelog('play:gone').reset();
  pages.save('play:gone', '', '', alice);
  const d = revs('play:gone');
  assert.equal(d.exists, false);
  assert.equal(d.current.type, 'D');
  assert.equal(d.current.sum, 'removed');
});

test('logins work both ways', () => {
  const users = new UserStore(wiki.paths.conf, wiki.io);
  assert.equal(users.checkPass('alice', 'wonderland'), true);
  assert.equal(users.checkPass('bob', 'builder'), true);
  assert.equal(users.checkPass('bob', 'wrong'), false);
  users.create({ login: 'carol', pass: 'se:cret#1', name: 'Carol: C', mail: 'c@example.org', grps: ['user'] });
  users.modify('bob', { pass: 'newpass' });
  assert.deepEqual(dw('login', [['carol', 'se:cret#1'], ['bob', 'newpass'], ['bob', 'builder'], ['alice', 'wonderland']], s.root), [true, true, false, true]);
  assert.equal(new UserStore(wiki.paths.conf, wiki.io).get('carol')?.name, 'Carol: C');
});

test('ACL decisions match DokuWiki', () => {
  const acl = new Acl(wiki.paths.conf, wiki.conf, wiki.idConf);
  const cases: [string, string, string[]][] = [];
  for (const id of ['start', 'team:x', 'team:secret', 'team:sub:y', 'users:bob:notes', 'users:alice:x', 'other:ns:page'])
    for (const [u, g] of [['', []], ['bob', ['user', 'team']], ['alice', ['admin', 'user']], ['eve', ['user']]] as [string, string[]][]) cases.push([id, u, g]);
  const ref = dw('acl', cases, s.root);
  assert.deepEqual(cases.map(([id, user, groups]) => acl.check(id, { user, groups })), ref);
});

test('locks are honored both ways', () => {
  lock(wiki, 'play:locked', { user: 'alice', ip: '1.2.3.4', session: 'x' });
  assert.deepEqual(dw('lock', [['play:locked', 'bob'], ['play:locked', 'alice']], s.root), ['alice', false]);
  assert.equal(checkLock(wiki, 'play:locked', { user: 'bob', ip: '', session: '' }), 'alice');
});
