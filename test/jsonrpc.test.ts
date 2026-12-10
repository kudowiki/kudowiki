// DokuWiki JSON-RPC (lib/exe/jsonrpc.php) compared against stock DokuWiki's
// JsonRpcServer through the PHP harness, on throwaway installs.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dw } from './support/corpus.ts';
import { makeWiki, kudoRpc, dokuRpc, rpc, type Wiki, type RpcReq, type RpcRes } from './support/api.ts';

const PNG = readFileSync(new URL('../public/lib/images/fileicons/32x32/png.png', import.meta.url));
const author = (user: string) => ({ user, name: null, ip: '127.0.0.1' });

async function compare(w: Wiki, reqs: RpcReq[], index = false) {
  const ref = dokuRpc(w, reqs, index);
  const got = await kudoRpc(w, reqs);
  for (let i = 0; i < reqs.length; i++) assert.deepEqual(got[i], ref[i], `request ${i}: ${JSON.stringify(reqs[i].body)}`);
}

let w: Wiki;
let rev1 = 0;

before(async () => {
  w = await makeWiki();
  const root = w.s.root;
  dw('save', { id: 'wiki:one', text: '====== One ======\nfirst [[two]] [[http://x.org|x]] [[wp>Foo]] {{pic.png}}\n\n===== Second =====\nmore((see [[wiki:three]]))\n\n^ a ^ b ^\n| c | d |\n', summary: 'one', user: 'bob' }, root);
  rev1 = dw('revisions', ['wiki:one'], root)['wiki:one'].current.date;
  w.app.pages.save('wiki:one', '====== One ======\nfirst [[two]] [[http://x.org|x]] [[wp>Foo]] {{pic.png}} [[:start#top]]\n\n===== Second =====\nmore((see [[wiki:three]]))\n\n^ a ^ b ^\n| c | d |\n', 'kudo edit', author('alice'));
  w.app.pages.save('wiki:two', 'Two links [[one]] and [[.:sub:a|a]] {{wiki:pic.png?20}}\n', '', author('bob'));
  w.app.pages.save('start', '====== Welcome ======\n[[wiki:two]] [[secret:x]]\n', 'start', author('alice'));
  dw('save', { id: 'secret:x', text: 'hidden [[wiki:two]]\n', summary: '', user: 'alice' }, root);
  dw('save', { id: 'wiki:sub:a', text: 'A\n', summary: '', user: 'carol' }, root);
  w.app.pages.save('wiki:page10', 'ten\n', '', author('bob'));
  w.app.pages.save('wiki:page2', 'two\n', '', author('bob'));
  w.app.pages.save('ns:sub:deep', 'deep\n', '', author('bob'));
  w.app.pages.save('team:plan', 'plan\n', '', author('carol'));
  mkdirSync(join(root, 'data/pages/tpl'), { recursive: true });
  writeFileSync(join(root, 'data/pages/tpl/_template.txt'), 'Template for @ID@ (@!PAGE@) by @USER@\n');
  // media: one upload through each side
  dokuRpc(w, [rpc('core.saveMedia', ['wiki:pic.png', PNG.toString('base64')], 'alice')]);
  await kudoRpc(w, [rpc('core.saveMedia', ['up:icon.png', PNG.toString('base64')], 'bob')]);
});

after(() => w.close());

test('envelopes, request forms and protocol errors', async () => {
  await compare(w, [
    rpc('core.getAPIVersion', [], ''),
    { body: { method: 'core.getWikiTitle', id: 7 }, user: '' },
    { body: { method: 'core.getAPIVersion', version: '1.1' } },
    { body: { method: 'core.getAPIVersion', jsonrpc: '1.0', id: 'x' } },
    { body: ['wiki:one'], path: '/core.getPage', user: 'bob' },
    { body: { page: 'wiki:one' }, path: '/core.getPageInfo', user: 'bob' },
    { body: '', path: '/core.getAPIVersion' },
    { body: '', path: '' },
    { body: '{broken' },
    { body: rpc('core.getAPIVersion').body, ctype: 'text/plain' },
    { body: rpc('core.getAPIVersion').body, ctype: 'application/json; charset=utf-8' },
    { body: '', method: 'GET' },
    rpc('core.nope'),
    rpc('core.getPage', []),
    rpc('core.getPage', {}),
    rpc('core.savePage', ['x']),
    rpc('core.getPage', { rev: 0 }),
    rpc('wiki.getAttachmentInfo', []),
    rpc('core.getWikiVersion'),
    rpc('dokuwiki.getXMLRPCAPIVersion', [], ''),
    rpc('wiki.getRPCVersionSupported', [], ''),
    rpc('dokuwiki.getTitle', [], ''),
  ]);
});

test('users and ACL checks', async () => {
  await compare(w, [
    rpc('core.whoAmI'),
    rpc('core.whoAmI', [], 'alice'),
    rpc('core.whoAmI', [], ''),
    rpc('core.aclCheck', ['wiki:one']),
    rpc('core.aclCheck', ['secret:x'], 'carol'),
    rpc('core.aclCheck', ['wiki:one', 'alice']),
    rpc('core.aclCheck', ['wiki:one', 'bob']),
    rpc('core.aclCheck', ['secret:x', 'carol'], 'alice'),
    rpc('core.aclCheck', ['team:x', 'bob', ['team']], 'alice'),
    rpc('core.aclCheck', [''], 'alice'),
    rpc('wiki.aclCheck', ['team:plan'], 'carol'),
    rpc('core.login', ['bob', 'wrong'], ''),
  ]);
});

test('page reads match on pages written by both sides', async () => {
  await compare(
    w,
    [
      rpc('core.listPages', ['', 0]),
      rpc('core.listPages', ['', 0], 'carol'),
      rpc('core.listPages', ['', 1]),
      rpc('core.listPages', ['wiki', 1]),
      rpc('core.listPages', ['wiki', 0, true]),
      rpc('core.listPages', ['ns', 2]),
      rpc('core.listPages', { namespace: 'wiki', depth: 2 }),
      rpc('core.listPages', ['secret']),
      rpc('core.getRecentPageChanges'),
      rpc('core.getRecentPageChanges', [rev1 + 1]),
      rpc('core.getRecentPageChanges', [], ''),
      rpc('core.getPage', ['wiki:one']),
      rpc('core.getPage', ['wiki:one', rev1]),
      rpc('core.getPage', ['WIKI:One']),
      rpc('core.getPage', ['wiki:missing']),
      rpc('core.getPage', ['tpl:new_page']),
      rpc('core.getPage', ['']),
      rpc('core.getPage', ['secret:x']),
      rpc('core.getPage', ['secret:x'], 'carol'),
      rpc('core.getPage', ['secret:x'], ''),
      rpc('core.getPageHTML', ['wiki:one']),
      rpc('core.getPageHTML', ['wiki:two']),
      rpc('core.getPageHTML', ['wiki:missing']),
      rpc('core.getPageInfo', ['wiki:one']),
      rpc('core.getPageInfo', ['wiki:one', rev1, true, true]),
      rpc('core.getPageInfo', ['wiki:one', 0, true, true]),
      rpc('core.getPageInfo', ['wiki:one', 12345]),
      rpc('core.getPageInfo', { page: 'start', author: true }),
      rpc('core.getPageHistory', ['wiki:one']),
      rpc('core.getPageHistory', ['wiki:one', 1]),
      rpc('core.getPageHistory', ['wiki:missing']),
      rpc('core.getPageLinks', ['wiki:one']),
      rpc('core.getPageLinks', ['wiki:two']),
      rpc('core.getPageBackLinks', ['wiki:two']),
      rpc('core.getPageBackLinks', ['wiki:two'], 'carol'),
      rpc('core.getPageBackLinks', ['wiki:one']),
      rpc('wiki.getPage', ['wiki:missing']),
      rpc('wiki.getPageVersion', ['wiki:one', rev1]),
      rpc('wiki.getPageHTML', ['wiki:missing']),
      rpc('wiki.getPageInfo', ['wiki:one']),
      rpc('wiki.getPageInfoVersion', ['wiki:one', rev1]),
      rpc('wiki.getAllPages'),
      rpc('dokuwiki.getPagelist', ['wiki', { depth: 2, hash: true }]),
      rpc('dokuwiki.getPagelist', ['']),
      rpc('wiki.getRecentChanges', [0]),
      rpc('wiki.getPageVersions', ['wiki:one']),
      rpc('wiki.getBackLinks', ['wiki:two']),
    ],
    true,
  );
});

test('html of an old revision', async () => {
  // separate harness process: DokuWiki numbers footnotes per PHP process
  await compare(w, [rpc('core.getPageHTML', ['wiki:one', rev1])]);
});

test('media reads', async () => {
  await compare(
    w,
    [
      rpc('core.listMedia'),
      rpc('core.listMedia', ['', '', 0, true]),
      rpc('core.listMedia', ['wiki', '/\\.png$/']),
      rpc('core.listMedia', ['', '/^up:/', 0]),
      rpc('core.listMedia', ['', 'not a regex', 0]),
      rpc('core.getRecentMediaChanges'),
      rpc('core.getMedia', ['wiki:pic.png']),
      rpc('core.getMedia', ['wiki:none.png']),
      rpc('core.getMediaInfo', ['wiki:pic.png']),
      rpc('core.getMediaInfo', ['up:icon.png', 0, true, true]),
      rpc('core.getMediaInfo', ['secret:a.png']),
      rpc('core.getMediaUsage', ['wiki:pic.png']),
      rpc('core.getMediaUsage', ['up:icon.png']),
      rpc('core.getMediaHistory', ['wiki:pic.png']),
      rpc('wiki.getAttachments', ['', { depth: 0, hash: true }]),
      rpc('wiki.getAttachmentInfo', ['wiki:pic.png']),
      rpc('wiki.getAttachment', ['wiki:pic.png']),
      rpc('wiki.getRecentMediaChanges', [0]),
    ],
    true,
  );
});

// timestamps of fresh saves differ between the two installs
function normTimes(v: any, key = ''): any {
  if (Array.isArray(v)) return v.map((x) => normTimes(x));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normTimes(x, k)]));
  if (typeof v === 'number' && v > 1e9 && ['revision', 'version', 'rev', 'mtime', 'date', 'result'].includes(key)) return 'T';
  return v;
}

test('writes, locks and media uploads behave the same on two fresh installs', async () => {
  const a = await makeWiki();
  const b = await makeWiki();
  try {
    const spam = 'buy now zoosex';
    // 'pause' splits the batch a second apart: DokuWiki lists two media uploads within the
    // same second twice in the history, kudowiki once
    const steps: (RpcReq | 'pause')[] = [
      rpc('core.savePage', ['play:new', 'Hello\r\n']),
      rpc('core.appendPage', ['play:new', 'more\n', 'appended', true]),
      rpc('core.savePage', { page: 'play:new', text: 'Hello\nmore\n' }),
      rpc('core.savePage', ['play:empty', '  \n']),
      rpc('core.savePage', ['', 'x']),
      rpc('core.savePage', ['ro:page', 'x']),
      rpc('core.savePage', ['play:anon', 'x'], ''),
      rpc('core.savePage', ['play:spam', spam]),
      rpc('core.savePage', ['play:minor', 'a\n', 'one']),
      rpc('core.savePage', ['play:minor', 'ab\n', 'two', true]),
      rpc('core.lockPages', [['play:locked', 'ro:x', 'secret:y', '']], 'alice'),
      rpc('core.savePage', ['play:locked', 'x']),
      rpc('core.unlockPages', [['play:locked']]),
      rpc('core.lockPages', [['play:locked', 'play:mine']]),
      rpc('core.unlockPages', [['play:locked', 'ro:x']], 'alice'),
      rpc('core.savePage', ['play:locked', 'now\n']),
      rpc('dokuwiki.setLocks', [{ lock: ['play:a', 'ro:b', 'play:c'], unlock: ['play:mine', 'play:z'] }]),
      rpc('wiki.putPage', ['play:legacy', 'legacy\n', { sum: 'via putPage', minor: false }]),
      rpc('dokuwiki.appendPage', ['Play:Legacy', 'tail\n', { sum: 'append' }]),
      rpc('core.savePage', ['play:new', '']),
      rpc('core.getPageHistory', ['play:new']),
      rpc('core.getPageHistory', ['play:minor']),
      rpc('core.getRecentPageChanges'),
      rpc('core.getPage', ['play:legacy']),
      rpc('core.saveMedia', ['play:pic.png', PNG.toString('base64')]),
      rpc('core.saveMedia', ['play:pic.png', PNG.toString('base64')]),
      'pause',
      rpc('core.saveMedia', ['play:pic.png', PNG.toString('base64url').replace(/(.{60})/g, '$1\n'), true]),
      rpc('core.saveMedia', ['play:x.zzz', PNG.toString('base64')]),
      rpc('core.saveMedia', ['play:bad.png', Buffer.from('not a png').toString('base64')]),
      rpc('core.saveMedia', ['play:xss.png', Buffer.from('<script>alert(1)</script>').toString('base64')]),
      rpc('core.saveMedia', ['play:y.png', '!!!']),
      rpc('core.saveMedia', ['play:y.png', '']),
      rpc('core.saveMedia', ['', 'AAAA']),
      rpc('core.saveMedia', ['ro:y.png', PNG.toString('base64')]),
      rpc('wiki.putAttachment', ['play:t.png', 'text is no png']),
      rpc('core.getMedia', ['play:pic.png']),
      rpc('core.getMediaInfo', ['play:pic.png', 0, true, true]),
      rpc('core.getMediaHistory', ['play:pic.png']),
      rpc('core.savePage', ['up:page', 'uses {{up:ref.png}}\n']),
      rpc('core.saveMedia', ['up:ref.png', PNG.toString('base64')]),
      rpc('core.deleteMedia', ['up:ref.png']),
      rpc('core.getMediaUsage', ['up:ref.png']),
      rpc('core.deleteMedia', ['play:pic.png']),
      rpc('core.deleteMedia', ['play:pic.png'], 'alice'),
      rpc('core.deleteMedia', ['play:pic.png'], 'alice'),
      rpc('wiki.deleteAttachment', ['play:none.png'], 'alice'),
      rpc('core.getRecentMediaChanges'),
      rpc('core.getMediaHistory', ['play:pic.png']),
    ];
    const batches: RpcReq[][] = [[]];
    for (const st of steps) st === 'pause' ? batches.push([]) : batches.at(-1)!.push(st);
    const reqs = batches.flat();
    const ref: RpcRes[] = [];
    const got: RpcRes[] = [];
    for (const [i, batch] of batches.entries()) {
      if (i) await new Promise((r) => setTimeout(r, 1100));
      ref.push(...dokuRpc(a, batch).map((r) => normTimes(r)));
      got.push(...(await kudoRpc(b, batch)).map((r) => normTimes(r)));
    }
    for (let i = 0; i < reqs.length; i++) assert.deepEqual(got[i], ref[i], `request ${i}: ${JSON.stringify(reqs[i].body)}\n${JSON.stringify(got[i])}\n${JSON.stringify(ref[i])}`);
    const ids = ['play:new', 'play:minor', 'play:locked', 'play:legacy', 'up:page'];
    const state = (x: Wiki) =>
      Object.entries(dw('revisions', ids, x.s.root) as Record<string, any>).map(([id, r]) => ({
        id,
        text: r.text,
        exists: r.exists,
        log: r.revisions.map((e: any) => ({ type: e.type, user: e.user, sum: e.sum, ip: e.ip, sizechange: e.sizechange })),
      }));
    assert.deepEqual(state(b), state(a));
  } finally {
    await a.close();
    await b.close();
  }
});

test('titles follow useheading', async () => {
  const x = await makeWiki({ conf: { useheading: "'navigation'" } });
  try {
    x.app.pages.save('h:one', '====== First Heading ======\ntext\n', '', author('bob'));
    dw('save', { id: 'h:two', text: 'no heading [[one]]\n', summary: '', user: 'bob' }, x.s.root);
    const reqs = [rpc('core.listPages', ['h']), rpc('core.getPageInfo', ['h:one']), rpc('core.listPages', ['', 0])];
    assert.deepEqual(await kudoRpc(x, reqs), dokuRpc(x, reqs, true));
  } finally {
    await x.close();
  }
});
