// Builds a fictional demo wiki for the website screenshots and serves it with kudowiki.
// Usage: node site/tools/demo.mjs <dir> [port]. Pages come from site/demo/pages and are saved
// through the REST API by the demo users, so history and authors look like a real wiki.
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import bcrypt from 'bcryptjs';

const repo = new URL('../..', import.meta.url).pathname;
const dir = process.argv[2];
const port = Number(process.argv[3] ?? 8399);
if (!dir) throw new Error('usage: demo.mjs <dir> [port]');
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, 'conf'), { recursive: true });
mkdirSync(join(dir, 'data/pages'), { recursive: true });

const users = [
  ['mara', 'Mara Lindqvist', 'mara@example.org', 'admin,user'],
  ['tobi', 'Tobi Okafor', 'tobi@example.org', 'user'],
  ['jun', 'Jun Park', 'jun@example.org', 'user'],
];
writeFileSync(join(dir, 'conf/users.auth.php'), '# users\n' + users.map(([u, n, m, g]) => `${u}:${bcrypt.hashSync('demo', 10)}:${n}:${m}:${g}\n`).join(''));
writeFileSync(join(dir, 'conf/acl.auth.php'), '*\t@ALL\t1\n*\t@user\t16\n');
writeFileSync(join(dir, 'conf/local.php'), `<?php
$conf['title'] = 'Northside Radio';
$conf['useacl'] = 1;
$conf['superuser'] = '@admin';
$conf['userewrite'] = 1;
$conf['useslash'] = 1;
$conf['basedir'] = '/';
`);
for (const f of ['acronyms.conf', 'entities.conf', 'interwiki.conf', 'mime.conf', 'scheme.conf', 'smileys.conf']) cpSync(join(repo, 'defaults/conf', f), join(dir, 'conf', f));

const server = spawn(process.execPath, [join(repo, 'src/server/main.ts')], { env: { ...process.env, KUDO_ROOT: dir, PORT: String(port), HOST: '127.0.0.1' }, stdio: 'inherit' });
const url = `http://127.0.0.1:${port}`;
for (let i = 0; i < 50; i++) {
  try { await fetch(url); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
}

const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
const src = join(repo, 'site/demo/pages');
const put = (user, id, text, summary) =>
  fetch(`${url}/api/pages/${id.replace(/:/g, '/')}`, {
    method: 'PUT',
    headers: { authorization: 'Basic ' + Buffer.from(`${user}:demo`).toString('base64'), 'content-type': 'application/json' },
    body: JSON.stringify({ text, summary }),
  }).then((r) => { if (!r.ok) throw new Error(`${id}: ${r.status}`); });
const pages = walk(src).map((f) => [relative(src, f).replace(/\.txt$/, '').replace(/\//g, ':'), readFileSync(f, 'utf8')]);
for (const [id, text] of pages) await put('mara', id, text.split('\n').slice(0, 4).join('\n') + '\n', 'first draft');
await new Promise((r) => setTimeout(r, 1100));
for (const [i, [id, text]] of pages.entries()) await put(users[i % 3][0], id, text, i % 2 ? 'levels table and after-shift steps' : 'full version');
console.log(`demo wiki at ${url} (users mara, tobi, jun; password demo)`);
process.on('SIGINT', () => { server.kill(); process.exit(0); });
