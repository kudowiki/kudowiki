// Disposable DokuWiki installs: code symlinked from the stock tarball tree,
// conf and data copied, gitbacked left out so nothing commits, pushes or mails.

import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DWREF, FIXTURES } from './corpus.ts';

export interface Scratch {
  root: string;
  cleanup(): void;
}

/** opts.plugins: extra plugins linked from the fixtures' plugin tree (not in dwref) */
export function makeScratch(opts: { data?: boolean; conf?: Record<string, string>; plugins?: string[] } = {}): Scratch {
  const root = mkdtempSync(join(tmpdir(), 'kudo-dw-'));
  for (const f of ['bin', 'inc', 'vendor', 'doku.php', 'feed.php', 'index.php', 'VERSION']) symlinkSync(join(DWREF, f), join(root, f));
  mkdirSync(join(root, 'lib/plugins'), { recursive: true });
  for (const f of readdirSync(join(DWREF, 'lib'))) if (f !== 'plugins') symlinkSync(join(DWREF, 'lib', f), join(root, 'lib', f));
  for (const p of readdirSync(join(DWREF, 'lib/plugins'))) {
    if (p !== 'gitbacked') symlinkSync(join(DWREF, 'lib/plugins', p), join(root, 'lib/plugins', p));
  }
  for (const p of opts.plugins ?? []) symlinkSync(join(FIXTURES, 'plugins/lib/plugins', p), join(root, 'lib/plugins', p));
  // the fixture's users.auth.php holds real accounts; tests write synthetic ones
  cpSync(join(DWREF, 'conf'), join(root, 'conf'), { recursive: true, filter: (src) => !src.endsWith('/users.auth.php') });
  writeFileSync(join(root, 'conf/users.auth.php'), '');
  // plain data layout unless the test wants the fixture's pages
  writeFileSync(
    join(root, 'conf/local.php'),
    "<?php\n$conf['title'] = 'scratch';\n$conf['useacl'] = 1;\n$conf['superuser'] = '@admin';\n$conf['userewrite'] = '1';\n$conf['useslash'] = 1;\n" +
      Object.entries(opts.conf ?? {}).map(([k, v]) => `$conf['${k}'] = ${v};\n`).join(''),
  );
  for (const d of ['pages', 'attic', 'meta', 'media', 'media_attic', 'media_meta', 'cache', 'index', 'locks', 'tmp', 'log']) mkdirSync(join(root, 'data', d), { recursive: true });
  if (opts.data) cpSync(join(DWREF, 'data/gitrepo/wiki/pages'), join(root, 'data/pages'), { recursive: true });
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
