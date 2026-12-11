// Test corpus: wiki pages and attic revisions from the fixtures plus repo samples.
// KUDO_FIXTURES defaults to .fixtures/, built by scripts/fixtures.sh. A fixture dir
// that also holds c3lingo/ (the private production wiki) tests against that data.
// test/samples/dokuwiki holds the wiki text passed to ->parse() in DokuWiki's
// parser tests (GPL-2.0, _test/ in dokuwiki/dokuwiki at 47e4d6995f99d0f1bc55b408c8cbc794381d0ebe).

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { readConfHash, readSchemes } from '../../src/config/conffile.ts';
import type { SyntaxConfig } from '../../src/markup/modes.ts';
import { nspagesSyntax } from '../../src/plugins/nspages.ts';
import { infoSyntax } from '../../src/plugins/info.ts';

const REPO = new URL('../..', import.meta.url).pathname;
export const FIXTURES = process.env.KUDO_FIXTURES ?? join(REPO, '.fixtures');
export const DWREF = join(FIXTURES, 'dwref');
const PRIVATE = join(FIXTURES, 'c3lingo');
/** DokuWiki root whose data/ and conf/ the corpus tests read */
export const WIKI = existsSync(PRIVATE) ? PRIVATE : DWREF;
const SAMPLES = join(REPO, 'test/samples');

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/**
 * name -> wiki text for all fixture pages, attic revisions and DokuWiki samples.
 * Wiki pages are named <wiki>/data/.../pages/<path>.txt, samples samples/dokuwiki/<file>.txt.
 */
export function loadCorpus(opts: { attic?: boolean } = {}): Map<string, string> {
  const out = new Map<string, string>();
  const name = (f: string) => f.slice(FIXTURES.length + 1);
  for (const root of [join(WIKI, 'data/gitrepo/wiki/pages'), join(WIKI, 'data/pages')]) {
    for (const f of walk(root)) if (f.endsWith('.txt')) out.set(name(f), readFileSync(f, 'utf8'));
  }
  if (opts.attic) {
    for (const f of walk(join(WIKI, 'data/attic'))) {
      if (f.endsWith('.txt.gz')) out.set(name(f), gunzipSync(readFileSync(f)).toString('utf8'));
    }
  }
  for (const f of walk(join(SAMPLES, 'dokuwiki'))) if (f.endsWith('.txt')) out.set('samples/' + f.slice(SAMPLES.length + 1), readFileSync(f, 'utf8'));
  return out;
}

export function syntaxConfig(confDir = join(DWREF, 'conf')): SyntaxConfig {
  return {
    smileys: [...readConfHash(confDir, 'smileys').keys()],
    entities: [...readConfHash(confDir, 'entities').keys()],
    acronyms: [...readConfHash(confDir, 'acronyms').keys()],
    schemes: readSchemes(confDir),
    typography: 1,
    camelcase: false,
    plugins: [nspagesSyntax, infoSyntax],
  };
}

/** Run the PHP reference harness. */
export function dw(command: string, input: unknown, root = DWREF): any {
  const out = execFileSync('php', [new URL('../../compat/dw.php', import.meta.url).pathname, root, command], {
    input: JSON.stringify(input),
    maxBuffer: 1 << 30,
  });
  return JSON.parse(out.toString('utf8'));
}
