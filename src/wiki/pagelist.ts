import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { decodeFN, type IdConfig } from './ids.ts';

/** All page ids under dir, sorted. DokuWiki may change files behind our back, so callers rescan with a short TTL. */
export function scanPages(datadir: string, idConf: IdConfig): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('_')) continue;
      if (e.isDirectory()) walk(join(dir, e.name), prefix + decodeFN(e.name, idConf) + ':');
      else if (e.name.endsWith('.txt')) out.push(prefix + decodeFN(e.name.slice(0, -4), idConf));
    }
  };
  walk(datadir, '');
  return out.sort();
}

export class PageList {
  datadir: string;
  idConf: IdConfig;
  ttl: number;
  private cache: { at: number; ids: string[] } | null = null;

  constructor(datadir: string, idConf: IdConfig, ttl = 2000) {
    this.datadir = datadir;
    this.idConf = idConf;
    this.ttl = ttl;
  }

  all(): string[] {
    const now = Date.now();
    if (!this.cache || now - this.cache.at > this.ttl) this.cache = { at: now, ids: scanPages(this.datadir, this.idConf) };
    return this.cache.ids;
  }

  invalidate() {
    this.cache = null;
  }

  under(ns: string): string[] {
    if (!ns) return this.all();
    const p = ns + ':';
    return this.all().filter((id) => id.startsWith(p));
  }
}
