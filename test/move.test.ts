import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dw, loadCorpus, syntaxConfig } from './support/corpus.ts';
import { makeScratch } from './support/scratch.ts';
import { rewriteLinks, Mover } from '../src/plugins/move.ts';
import { Wiki } from '../src/wiki/wiki.ts';
import { PageStore } from '../src/wiki/pages.ts';
import { PageList } from '../src/wiki/pagelist.ts';
import { hashPassword } from '../src/auth/passhash.ts';

const idConf = { sepchar: '_', useslash: true, deaccent: 1, fnencode: 'url' };
const conf = { start: 'start' };

test('link rewrites match the move plugin on every fixture page', () => {
  const corpus = [...loadCorpus({})].filter(([n]) => !n.startsWith('samples/'));
  const config = syntaxConfig();
  const pages: [string, string][] = [['40c3', 'events:40c3'], ['team:welcome', 'welcome'], ['tech:mumble_setup', 'team:tech:mumble'], ['start', 'home:start'], ['team:40c3:start', 'team:40c3:overview']];
  const media: [string, string][] = [['saal-1-1.jpeg', 'cch:saal-1-1.jpeg'], ['team:mumble-allowed-to-speak.png', 'tech:mumble-ok.png']];
  const jobs: any[] = [];
  for (const [name, text] of corpus) {
    const id = name.replace(/^.*\/pages\//, '').replace(/\.txt$/, '').replace(/\//g, ':');
    jobs.push({ id, origin: id, pages, media, text });
    jobs.push({ id: 'moved:deeper:' + id.split(':').pop(), origin: id, pages: [[id, 'moved:deeper:' + id.split(':').pop()], ...pages], media, text });
  }
  // a scratch install, so the plugin's metadata writes stay out of the shared fixture
  const s = makeScratch();
  const ref = dw('rewrite', jobs, s.root);
  s.cleanup();
  let changed = 0;
  jobs.forEach((j, i) => {
    const mine = rewriteLinks(j.text, { id: j.id, origID: j.origin, pageMoves: j.pages, mediaMoves: j.media, conf, idConf, exists: () => false }, config);
    if (mine !== j.text) changed++;
    assert.equal(mine, ref[i], `${j.id} (origin ${j.origin})`);
  });
  assert.ok(changed > 10, `only ${changed} pages changed`);
});

test('moving a page leaves the same files and history as DokuWiki', () => {
  const run = (useDw: boolean) => {
    const s = makeScratch();
    writeFileSync(join(s.root, 'conf/users.auth.php'), `ann:${hashPassword('x', 'smd5')}:Ann:a@example.org:admin,user\n`);
    writeFileSync(join(s.root, 'conf/acl.auth.php'), '*\t@ALL\t16\n');
    const wiki = new Wiki(s.root);
    const store = new PageStore(wiki);
    const ann = { user: 'ann', name: 'Ann', ip: '127.0.0.1' };
    store.save('a:page', '====== Page ======\nSee [[.:sibling]] and [[b:other]].\n', 'c', ann);
    store.save('a:sibling', 'Back to [[page]].\n', 'c', ann);
    store.save('b:other', 'Link [[a:page|the page]] and [[:a:page#sec]].\n', 'c', ann);
    if (useDw) dw('move', { src: 'a:page', dst: 'c:moved', user: 'ann', read: ['a:sibling', 'b:other', 'c:moved'] }, s.root);
    else new Mover(store).movePage('a:page', 'c:moved', ann, new PageList(wiki.paths.datadir, wiki.idConf).all());
    const out: Record<string, any> = {};
    for (const id of ['a:page', 'c:moved', 'a:sibling', 'b:other']) {
      const r = dw('revisions', [id], s.root)[id];
      out[id] = { exists: r.exists, text: r.text, sums: r.revisions.map((x: any) => `${x.type} ${x.sum}`) };
    }
    s.cleanup();
    return out;
  };
  assert.deepEqual(run(false), run(true));
});
