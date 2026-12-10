import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wiki } from '../src/wiki/wiki.ts';
import { PageStore } from '../src/wiki/pages.ts';
import { GitBacked, shellWords } from '../src/plugins/gitbacked.ts';

test('shellWords splits addParams like the shell', () => {
  assert.deepEqual(shellWords('-c user.name="Ann B" -c user.email="<a@b>"'), ['-c', 'user.name=Ann B', '-c', 'user.email=<a@b>']);
});

test('page saves are committed and pushed with the gitbacked message format', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kudo-git-'));
  try {
    const remote = join(root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    mkdirSync(join(root, 'conf'));
    writeFileSync(join(root, 'conf/local.php'), "<?php\n$conf['datadir'] = './data/gitrepo/pages';\n$conf['plugin']['gitbacked']['repoPath'] = './data/gitrepo';\n$conf['plugin']['gitbacked']['pushAfterCommit'] = 1;\n");
    mkdirSync(join(root, 'data/gitrepo/pages'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: join(root, 'data/gitrepo') });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: join(root, 'data/gitrepo') });
    const wiki = new Wiki(root);
    const pages = new PageStore(wiki);
    const git = new GitBacked(wiki);
    pages.onWrite = (id, file, e) => git.pageWritten(id, file, e.sum, e.type === 'D', { name: 'Ann B', mail: 'ann@example.org' });
    pages.save('ns:hello', 'Hi\n', 'first words', { user: 'ann', name: 'Ann B', ip: '127.0.0.1' });
    await (git as any).pushing;
    const log = execFileSync('git', ['log', '--format=%an <%ae>|%s', 'main'], { cwd: remote, encoding: 'utf8' }).trim();
    assert.equal(log, 'Ann B <ann@example.org>|Wiki page hello changed with summary [first words] by Ann B');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
