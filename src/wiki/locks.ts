// Page edit locks (data/locks/<md5(id)>.lock), compatible with DokuWiki's
// lock()/checklock()/unlock(): the file holds the user name, or the client IP
// and session id for anonymous editors; it is stale after conf locktime.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { saveFile, unlink } from './io.ts';
import type { Wiki } from './wiki.ts';

export interface Locker {
  user: string;
  ip: string;
  session: string;
}

function readLock(wiki: Wiki, id: string): { holder: string; session: string; age: number } | null {
  const file = wiki.lockFN(id);
  if (!existsSync(file)) return null;
  const age = Date.now() / 1000 - statSync(file).mtimeMs / 1000;
  const [holder, session = ''] = readFileSync(file, 'utf8').split('\n', 2);
  return { holder, session, age };
}

/** Returns the lock holder if someone else holds the lock, else false. */
export function checkLock(wiki: Wiki, id: string, me: Locker): string | false {
  const l = readLock(wiki, id);
  if (!l) return false;
  if (l.age > Number(wiki.conf.locktime ?? 900)) {
    unlink(wiki.lockFN(id));
    return false;
  }
  if ((me.user && l.holder === me.user) || (me.session && l.session === me.session)) return false;
  return l.holder;
}

export function lock(wiki: Wiki, id: string, me: Locker) {
  if (Number(wiki.conf.locktime) === 0) return;
  saveFile(wiki.io, wiki.lockFN(id), me.user ? me.user : `${me.ip}\n${me.session}`);
}

export function unlock(wiki: Wiki, id: string, me: Locker): boolean {
  const l = readLock(wiki, id);
  if (!l) return false;
  if ((me.user && l.holder === me.user) || l.session === me.session) {
    unlink(wiki.lockFN(id));
    return true;
  }
  return false;
}
