// Test corpus: wiki pages and attic revisions from local fixtures.
// Fixtures live outside the repo (KUDO_FIXTURES, default ~/src/kudowiki-fixtures).

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { readConfHash, readSchemes } from '../../src/config/conffile.ts';
import type { SyntaxConfig } from '../../src/markup/modes.ts';
import { nspagesSyntax } from '../../src/plugins/nspages.ts';
import { infoSyntax } from '../../src/plugins/info.ts';

export const FIXTURES = process.env.KUDO_FIXTURES ?? join(homedir(), 'src/kudowiki-fixtures');
export const DWREF = join(FIXTURES, 'dwref');

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/** name -> wiki text for all fixture pages, attic revisions and extra samples. */
export function loadCorpus(opts: { attic?: boolean } = {}): Map<string, string> {
  const out = new Map<string, string>();
  const roots = [join(FIXTURES, 'c3lingo/data/gitrepo/wiki/pages'), join(FIXTURES, 'c3lingo/data/pages')];
  for (const root of roots) {
    for (const f of walk(root)) if (f.endsWith('.txt')) out.set(f.slice(FIXTURES.length + 1), readFileSync(f, 'utf8'));
  }
  if (opts.attic) {
    for (const f of walk(join(FIXTURES, 'c3lingo/data/attic'))) {
      if (f.endsWith('.txt.gz')) out.set(f.slice(FIXTURES.length + 1), gunzipSync(readFileSync(f)).toString('utf8'));
    }
  }
  for (const f of walk(join(FIXTURES, 'samples'))) if (f.endsWith('.txt')) out.set(f.slice(FIXTURES.length + 1), readFileSync(f, 'utf8'));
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
