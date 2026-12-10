// conf/users.auth.php, read and written like DokuWiki's authplain plugin.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { saveFile, replaceLines, type IoContext } from '../wiki/io.ts';
import { phpUrldecode } from '../wiki/ids.ts';
import { verifyHash, hashPassword } from './passhash.ts';

export interface User {
  login: string;
  pass: string;
  name: string;
  mail: string;
  grps: string[];
  protected?: boolean;
}

/** preg_split('/(?<![^\\\\]\\\\)\:/', $line, 5): split on colons unless escaped as \: (but \\: splits) */
function splitUserLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const escaped = i >= 2 && line[i - 1] === '\\' && line[i - 2] !== '\\';
    if (line[i] === ':' && !escaped && out.length < 4) {
      out.push(cur);
      cur = '';
    } else cur += line[i];
  }
  out.push(cur);
  while (out.length < 5) out.push('');
  return out;
}

const unescape = (s: string) => s.replace(/\\:/g, ':').replace(/\\\\/g, '\\').replace(/\\#/g, '#');
const escape = (s: string) => s.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/#/g, '\\#');

export function parseUsers(text: string): Map<string, User> {
  const users = new Map<string, User>();
  for (let line of text.split('\n')) {
    line = line.replace(/(?<!\\)#.*$/, '').trim();
    if (!line) continue;
    const row = splitUserLine(line).map(unescape);
    users.set(row[0], {
      login: row[0],
      pass: row[1],
      name: phpUrldecode(row[2]),
      mail: row[3],
      grps: row[4].split(',').filter(Boolean),
    });
  }
  return users;
}

export function userLine(u: { login: string; pass: string; name: string; mail: string; grps: string[] }): string {
  return [u.login, u.pass, u.name, u.mail, u.grps.join(',')].map(escape).join(':') + '\n';
}

const HEADER = `# users.auth.php
# <?php exit()?>
# Don't modify the lines above
#
# Userfile
#
# Format:
#
# login:passwordhash:Real Name:email:groups,comma,separated

`;

export class UserStore {
  file: string;
  protectedFile: string;
  io: IoContext;
  passcrypt: string;
  private cache: { key: string; users: Map<string, User> } | null = null;

  constructor(confDir: string, io: IoContext, passcrypt = 'bcrypt') {
    this.file = join(confDir, 'users.auth.php');
    this.protectedFile = join(confDir, 'users.auth.protected.php');
    this.io = io;
    this.passcrypt = passcrypt;
  }

  all(): Map<string, User> {
    const key = [this.file, this.protectedFile].map((f) => (existsSync(f) ? String(statSync(f).mtimeMs) : '-')).join('|');
    if (this.cache?.key === key) return this.cache.users;
    const users = existsSync(this.file) ? parseUsers(readFileSync(this.file, 'utf8')) : new Map<string, User>();
    if (existsSync(this.protectedFile)) {
      for (const [k, u] of parseUsers(readFileSync(this.protectedFile, 'utf8'))) users.set(k, { ...u, protected: true });
    }
    this.cache = { key, users };
    return users;
  }

  get(login: string): User | undefined {
    return this.all().get(login);
  }

  checkPass(login: string, pass: string): boolean {
    const u = this.get(login);
    if (!u) {
      hashPassword('dummy', 'bcrypt');
      return false;
    }
    return verifyHash(pass, u.pass);
  }

  create(u: { login: string; pass: string; name: string; mail: string; grps: string[] }): boolean {
    if (this.get(u.login)) return false;
    const line = userLine({ ...u, pass: hashPassword(u.pass, this.passcrypt) });
    if (!existsSync(this.file)) saveFile(this.io, this.file, HEADER);
    saveFile(this.io, this.file, line, true);
    this.cache = null;
    return true;
  }

  modify(login: string, changes: Partial<{ login: string; pass: string; name: string; mail: string; grps: string[] }>): boolean {
    const u = this.get(login);
    if (!u || u.protected) return false;
    const next = { ...u, ...changes };
    if (changes.pass !== undefined) next.pass = hashPassword(changes.pass, this.passcrypt);
    const ok = replaceLines(this.io, this.file, (l) => l.startsWith(`${login}:`), userLine(next));
    this.cache = null;
    return ok;
  }

  delete(login: string): boolean {
    const u = this.get(login);
    if (!u || u.protected) return false;
    const ok = replaceLines(this.io, this.file, (l) => l.startsWith(`${login}:`), null);
    this.cache = null;
    return ok;
  }
}
