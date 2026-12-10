// gitbacked plugin: commit every page and media write to the git repository
// holding the data directory, optionally push afterwards and pull periodically.
// Settings and commit messages follow lib/plugins/gitbacked.

import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { getNS, noNS } from '../wiki/ids.ts';
import type { Wiki } from '../wiki/wiki.ts';

export interface GitAuthor {
  name: string;
  mail: string;
}

/** Split a command line like PHP's shell would for the simple quoting addParams uses. */
export function shellWords(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let any = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      any = true;
    } else if (/\s/.test(c)) {
      if (cur || any) out.push(cur);
      cur = '';
      any = false;
    } else if (c === '\\' && i + 1 < s.length) cur += s[++i];
    else cur += c;
  }
  if (cur || any) out.push(cur);
  return out;
}

export class GitBacked {
  wiki: Wiki;
  conf: Record<string, any>;
  repo: string;
  private pushing: Promise<void> = Promise.resolve();
  private lastPull = 0;

  constructor(wiki: Wiki) {
    this.wiki = wiki;
    this.conf = wiki.plugin('gitbacked');
    const p = String(this.conf.repoPath || wiki.paths.savedir);
    this.repo = isAbsolute(p) ? p : join(wiki.root, p);
  }

  private args(author: GitAuthor): string[] {
    const pre: string[] = [];
    const work = String(this.conf.repoWorkDir ?? '');
    if (work) pre.push('--work-tree', isAbsolute(work) ? work : join(this.wiki.root, work));
    const params = String(this.conf.addParams ?? '').replaceAll('%mail%', author.mail).replaceAll('%user%', author.name);
    return [...pre, ...shellWords(params)];
  }

  // DokuWiki's gitbacked may run git on the same repository at the same time; wait out its index.lock.
  private git(author: GitAuthor, args: string[]): string {
    for (let attempt = 0; ; attempt++) {
      try {
        return execFileSync(String(this.conf.gitPath || 'git'), [...this.args(author), ...args], { cwd: this.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e: any) {
        if (attempt >= 20 || !String(e.stderr ?? '').includes('index.lock')) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      }
    }
  }

  private ignored(file: string): boolean {
    const paths = String(this.conf.ignorePaths ?? '').trim();
    return paths !== '' && paths.split(',').some((p) => p !== '' && file.includes(p));
  }

  private ensureRepo(author: GitAuthor) {
    if (!existsSync(this.repo)) mkdirSync(this.repo, { recursive: true });
    if (!existsSync(join(this.repo, '.git'))) this.git(author, ['init']);
  }

  commit(file: string, message: string, author: GitAuthor) {
    if (this.ignored(file)) return;
    message = message.replaceAll('%user%', author.name).replaceAll('%mail%', author.mail).replaceAll('\\n', '\n');
    try {
      this.ensureRepo(author);
      // a deleted file git never tracked cannot be added; staging its removal is a no-op then
      if (existsSync(file)) this.git(author, ['add', file, '-v']);
      else this.git(author, ['rm', '--cached', '--ignore-unmatch', '-q', '--', file]);
      this.git(author, ['commit', '--allow-empty', '-av', '-m', message]);
    } catch (e: any) {
      console.error(`gitbacked: commit failed: ${e.stderr || e.message}`);
      return;
    }
    if (Number(this.conf.pushAfterCommit)) this.push(author);
  }

  /** Pushes run in the background, one at a time, so saves do not wait on the remote. */
  push(author: GitAuthor) {
    this.pushing = this.pushing.then(
      () =>
        new Promise<void>((resolve) => {
          let branch = 'master';
          try {
            branch = this.git(author, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
          } catch {}
          execFile(String(this.conf.gitPath || 'git'), [...this.args(author), 'push', '--tags', 'origin', branch], { cwd: this.repo }, (err, _out, stderr) => {
            if (err) console.error(`gitbacked: push failed: ${stderr || err.message}`);
            resolve();
          });
        }),
    );
  }

  pageWritten(id: string, file: string, summary: string, deleted: boolean, author: GitAuthor) {
    const tpl = String(deleted ? this.conf.commitPageMsgDel : this.conf.commitPageMsg);
    const msg = tpl.replaceAll('%page%', noNS(id)).replaceAll('%summary%', summary).replaceAll('%ns%', String(getNS(id) || ''));
    this.commit(file, msg, author);
  }

  mediaWritten(id: string, file: string, deleted: boolean, author: GitAuthor) {
    const tpl = String(deleted ? this.conf.commitMediaMsgDel : this.conf.commitMediaMsg);
    this.commit(file, tpl.replaceAll('%media%', noNS(id)), author);
  }

  /** handlePeriodicPull(): called on requests, pulls at most every periodicMinutes. */
  maybePull() {
    if (!Number(this.conf.periodicPull)) return;
    const now = Date.now() / 1000;
    if (this.lastPull + Number(this.conf.periodicMinutes ?? 60) * 60 >= now) return;
    this.lastPull = now;
    const author = { name: '', mail: '' };
    this.pushing = this.pushing.then(
      () =>
        new Promise<void>((resolve) => {
          let branch = 'master';
          try {
            branch = this.git(author, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
          } catch {}
          execFile(String(this.conf.gitPath || 'git'), [...this.args(author), 'pull', 'origin', branch], { cwd: this.repo }, (err, _out, stderr) => {
            if (err) console.error(`gitbacked: pull failed: ${stderr || err.message}`);
            resolve();
          });
        }),
    );
  }
}
