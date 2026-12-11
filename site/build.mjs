// Builds the kudowiki.org site into <out> (default _site): copies site/public, adds the fonts from
// public/fonts, converts screenshots to WebP and appends content hashes to asset URLs.
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import sharp from 'sharp';

const repo = new URL('..', import.meta.url).pathname;
const out = process.argv[2] ?? join(repo, '_site');
rmSync(out, { recursive: true, force: true });
cpSync(join(repo, 'site/public'), out, { recursive: true, filter: (f) => !f.endsWith('.png') || !f.includes('/shots/') });
mkdirSync(join(out, 'fonts'), { recursive: true });
for (const f of readdirSync(join(repo, 'public/fonts'))) cpSync(join(repo, 'public/fonts', f), join(out, 'fonts', f));
cpSync(join(repo, 'public/fonts/OFL.txt'), join(out, 'credits/OFL.txt'));

for (const f of readdirSync(join(repo, 'site/public/shots')).filter((f) => f.endsWith('.png'))) {
  const src = join(repo, 'site/public/shots', f);
  const { width } = await sharp(src).metadata();
  await sharp(src).resize({ width: Math.min(width, 2160) }).webp({ quality: 82 }).toFile(join(out, 'shots', f.replace(/\.png$/, '.webp')));
}
await sharp(join(repo, 'site/public/favicon.svg'), { density: 600 }).resize(180, 180).png().toFile(join(out, 'apple-touch-icon.png'));

const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 10);
for (const page of walk(out).filter((f) => f.endsWith('.html'))) {
  const html = readFileSync(page, 'utf8').replace(/(href|src)="(\/(?:site\.css|favicon\.svg|starflower\.svg|shots\/[^"]+))"/g, (_, attr, url) => `${attr}="${url}?v=${hash(join(out, url))}"`);
  writeFileSync(page, html);
}
console.log(`built ${relative(process.cwd(), out) || out}`);
