// conf/acl.auth.php evaluation, ported from auth_loadACL / auth_aclcheck_cb (authplain: case-sensitive).

import { existsSync, readFileSync, statSync } from 'node:fs';
import { cleanID, getNS, type IdConfig } from '../wiki/ids.ts';

export const AUTH = { NONE: 0, READ: 1, EDIT: 2, CREATE: 4, UPLOAD: 8, DELETE: 16, ADMIN: 255 } as const;

export interface Identity {
  user: string; // '' when anonymous
  groups: string[];
}

export const ANONYMOUS: Identity = { user: '', groups: [] };

export function authNameencode(name: string, skipGroup = false): string {
  if (name === '%USER%' || name === '%GROUP%') return name;
  const enc = (s: string) => s.replace(/[\x00-\x2f\x3a-\x40\x5b-\x60\x7b-\x7f]/g, (c) => '%' + c.charCodeAt(0).toString(16));
  if (skipGroup && name[0] === '@') return '@' + enc(name.slice(1));
  return enc(name);
}

export class Acl {
  file: string;
  conf: Record<string, any>;
  idConf: IdConfig;
  private raw: { mtime: number; lines: string[] } | null = null;

  constructor(confDir: string, conf: Record<string, any>, idConf: IdConfig) {
    this.file = `${confDir}/acl.auth.php`;
    this.conf = conf;
    this.idConf = idConf;
  }

  private rawLines(): string[] {
    if (!existsSync(this.file)) return [];
    const mtime = statSync(this.file).mtimeMs;
    if (this.raw?.mtime !== mtime) this.raw = { mtime, lines: readFileSync(this.file, 'utf8').split('\n') };
    return this.raw.lines;
  }

  clean(name: string): string {
    return cleanID(name.replace(/[:/;]/g, this.idConf.sepchar), this.idConf);
  }

  /** auth_loadACL() for the given identity */
  rules(who: Identity): string[] {
    const out: string[] = [];
    for (let line of this.rawLines()) {
      line = line.trim();
      if (!line || line[0] === '#') continue;
      const m = /^(\S+)[ \t]+([\s\S]*)$/.exec(line);
      let id = m ? m[1] : line;
      let rest = m ? m[2] : '';
      if (line.includes('%USER%')) {
        if (!who.user) continue;
        id = id.replaceAll('%USER%', cleanID(who.user, this.idConf));
        rest = rest.replaceAll('%USER%', authNameencode(who.user));
      }
      if (line.includes('%GROUP%')) {
        for (const g of who.groups) out.push(`${id.replaceAll('%GROUP%', cleanID(g, this.idConf))}\t${rest.replaceAll('%GROUP%', '@' + authNameencode(g))}`);
      } else out.push(`${id}\t${rest}`);
    }
    return out;
  }

  isMember(memberlist: string, user: string, groups: string[]): boolean {
    const u = this.clean(user);
    const gs = groups.map((g) => this.clean(g));
    for (const raw of new Set(String(memberlist ?? '').split(',').map((s) => s.trim()).filter(Boolean))) {
      if (raw === '@ALL') return true;
      if (raw[0] === '@') {
        if (gs.includes(this.clean(raw.slice(1)))) return true;
      } else if (this.clean(raw) === u) return true;
    }
    return false;
  }

  isAdmin(who: Identity): boolean {
    return !!who.user && this.isMember(this.conf.superuser ?? '', who.user, who.groups);
  }

  isManager(who: Identity): boolean {
    return !!who.user && (this.isAdmin(who) || this.isMember(this.conf.manager ?? '', who.user, who.groups));
  }

  /** auth_aclcheck() */
  check(id: string, who: Identity): number {
    if (!Number(this.conf.useacl)) return AUTH.UPLOAD;
    if (this.isAdmin(who)) return AUTH.ADMIN;
    const user = who.user ? authNameencode(this.clean(who.user)) : '';
    const groups = who.groups.map((g) => '@' + authNameencode(this.clean(g)));
    groups.push('@ALL');
    if (user) groups.push(user);
    const rules = this.rules(who);
    const best = (path: string): number => {
      let perm = -1;
      for (const r of rules) {
        const line = r.replace(/#.*$/, '');
        const acl = line.split(/[ \t]+/);
        if (acl[0] !== path || acl.length < 3) continue;
        if (!groups.includes(acl[1])) continue;
        const p = Math.min(Number(acl[2]) || 0, AUTH.DELETE);
        if (p > perm) perm = p;
      }
      return perm;
    };
    let perm = best(id);
    if (perm > -1) return perm;
    let ns = getNS(id);
    let path = ns ? ns + ':*' : '*';
    for (;;) {
      perm = best(path);
      if (perm !== -1) return perm;
      if (path === '*') return AUTH.NONE;
      ns = getNS(ns || '');
      path = ns ? ns + ':*' : '*';
    }
  }
}
