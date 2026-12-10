// Bundles client code and styles into public/assets.
import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const outdir = `${root}public/assets`;
const watch = process.argv.includes('--watch');

const scripts = ['src/client/shell.ts', 'src/client/editor.ts'].filter((f) => existsSync(`${root}${f}`));

const shared: esbuild.BuildOptions = {
  absWorkingDir: root,
  bundle: true,
  minify: !watch,
  sourcemap: true,
  outdir,
  logLevel: 'info',
  target: ['es2022', 'chrome111', 'firefox115', 'safari16.4'],
};

mkdirSync(outdir, { recursive: true });

const contexts = await Promise.all([
  esbuild.context({ ...shared, entryPoints: scripts, format: 'iife' }),
  esbuild.context({
    ...shared,
    entryPoints: { app: 'src/client/styles/app.css' },
    // Fonts and DokuWiki images are served from public/ as-is.
    external: ['../fonts/*', '../lib/*'],
  }),
]);

if (watch) {
  await Promise.all(contexts.map((c) => c.watch()));
} else {
  await Promise.all(contexts.map((c) => c.rebuild()));
  await Promise.all(contexts.map((c) => c.dispose()));
}
