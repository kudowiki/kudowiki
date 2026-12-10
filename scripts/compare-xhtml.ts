// Compare kudowiki's rendered XHTML with stock DokuWiki for every page of a wiki.
// Usage: node scripts/compare-xhtml.ts <wiki-root> <dokuwiki-root> [--show N] [--only id]

import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Wiki } from '../src/wiki/wiki.ts';
import { renderPage, firstHeading } from '../src/render/page.ts';
import { PageList } from '../src/wiki/pagelist.ts';
import { Acl, ANONYMOUS, AUTH } from '../src/auth/acl.ts';

const [root, dwroot] = process.argv.slice(2);
const showIdx = process.argv.indexOf('--show');
const show = showIdx > 0 ? Number(process.argv[showIdx + 1]) : 3;
const onlyIdx = process.argv.indexOf('--only');
const only = onlyIdx > 0 ? process.argv[onlyIdx + 1] : null;

const wiki = new Wiki(root);
const ids: string[] = [];
(function walk(dir: string) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.txt')) ids.push(relative(wiki.paths.datadir, p).slice(0, -4).replace(/\//g, ':'));
  }
})(wiki.paths.datadir);
const acl = new Acl(wiki.paths.conf, wiki.conf, wiki.idConf);
const list = new PageList(wiki.paths.datadir, wiki.idConf);
const lister = {
  pagesUnder: (ns: string) => list.under(ns).filter((id) => acl.check(id, ANONYMOUS) >= AUTH.READ),
  title: (id: string) => firstHeading(wiki, id),
  start: wiki.start,
};
const pages = only ? [only] : ids.map((id) => decodeURIComponent(id)).sort();

const ref = JSON.parse(
  execFileSync('php', [join(import.meta.dirname, '../compat/dw.php'), dwroot, 'xhtml'], {
    input: JSON.stringify(Object.fromEntries(pages.map((id) => [id, null]))),
    maxBuffer: 1 << 28,
  }).toString(),
);

function norm(html: string): string {
  return html
    .replace(/<!-- EDIT[^>]*-->/g, '<!-- EDIT -->')
    .replace(/([?&](?:amp;)?)tok=[0-9a-f]+(&amp;)?/g, (_m, pre, post) => (post ? pre : ''))
    .replace(/\?(?=")/g, '')
    .replace(/(<pre class="code [^"]+">)([\s\S]*?)(<\/pre>)/g, (_m, a, body, c) => a + body.replace(/<[^>]+>/g, '').replace(/&#(\d+);/g, (_e: string, n: string) => String.fromCharCode(Number(n))) + c);
}

let fail = 0;
let shown = 0;
for (const id of pages) {
  const mine = norm(renderPage(wiki, id, '/', lister).html);
  const theirs = norm(ref[id]);
  if (mine === theirs) continue;
  fail++;
  if (shown++ >= show) continue;
  let i = 0;
  while (i < mine.length && mine[i] === theirs[i]) i++;
  console.log(`--- ${id} differs at ${i}`);
  console.log('mine:   ' + JSON.stringify(mine.slice(Math.max(0, i - 120), i + 200)));
  console.log('theirs: ' + JSON.stringify(theirs.slice(Math.max(0, i - 120), i + 200)));
}
console.log(`${pages.length - fail}/${pages.length} pages identical`);
process.exitCode = fail ? 1 : 0;
