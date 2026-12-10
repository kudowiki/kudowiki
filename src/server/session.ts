// Stateless sessions: a signed login cookie (invalidated by password changes)
// and a random session id for anonymous lock ownership and CSRF tokens.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { saveFile, type IoContext } from '../wiki/io.ts';

/** DokuWiki's cookie salt file (data/meta/_htcookiesalt2), created the same way if missing. */
export function loadSecret(metadir: string, io: IoContext): string {
  const f = join(metadir, '_htcookiesalt2');
  if (existsSync(f)) {
    const s = readFileSync(f, 'utf8').trim();
    if (s) return s;
  }
  const s = randomBytes(32).toString('base64url');
  saveFile(io, f, s);
  return s;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {}
  }
  return out;
}

export class Signer {
  private secret: string;

  constructor(secret: string) {
    this.secret = secret;
  }

  mac(data: string): string {
    return createHmac('sha256', this.secret).update(data).digest('base64url');
  }

  verify(data: string, mac: string): boolean {
    const a = Buffer.from(this.mac(data));
    const b = Buffer.from(mac);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** login cookie value: user.expires.mac(user, expires, password hash) */
  loginToken(user: string, passHash: string, days: number): string {
    const exp = Math.floor(Date.now() / 1000) + days * 86400;
    const u = Buffer.from(user).toString('base64url');
    return `${u}.${exp}.${this.mac(`${user}\n${exp}\n${passHash}`)}`;
  }

  /** Returns the user name if the token is valid for the current hash. */
  checkLogin(token: string, passHashOf: (user: string) => string | undefined): string | null {
    const [u, exp, mac] = token.split('.');
    if (!u || !exp || !mac) return null;
    if (Number(exp) < Date.now() / 1000) return null;
    const user = Buffer.from(u, 'base64url').toString();
    const hash = passHashOf(user);
    if (hash === undefined) return null;
    return this.verify(`${user}\n${exp}\n${hash}`, mac) ? user : null;
  }

  csrf(sid: string): string {
    return this.mac('csrf\n' + sid).slice(0, 32);
  }
}

export function newSid(): string {
  return randomBytes(18).toString('base64url');
}
