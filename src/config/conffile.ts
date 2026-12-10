// DokuWiki's simple key/value .conf files (entities, smileys, interwiki, ...),
// read with the default -> local cascade like retrieveConfig().

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULTS = new URL('../../defaults/conf/', import.meta.url).pathname;

export function linesToHash(lines: string[], lower = false): Map<string, string> {
  const conf = new Map<string, string>();
  if (lines[0]?.startsWith('﻿')) lines[0] = lines[0].slice(1);
  for (let line of lines) {
    line = line.replace(/(?<![&\\])#.*$/, '').replace(/\\#/g, '#').trim();
    if (line === '') continue;
    const m = /[ \t\n\r\f\v]+/.exec(line);
    const key = m ? line.slice(0, m.index) : line;
    const value = m ? line.slice(m.index + m[0].length) : '';
    conf.set(lower ? key.toLowerCase() : key, value);
  }
  return conf;
}

/** Files for a cascade type: default (conf dir, else bundled default), then local. */
function cascade(confDir: string, name: string): string[] {
  const files: string[] = [];
  const def = join(confDir, `${name}.conf`);
  files.push(existsSync(def) ? def : join(DEFAULTS, `${name}.conf`));
  const local = join(confDir, `${name}.local.conf`);
  if (existsSync(local)) files.push(local);
  return files;
}

export function readConfHash(confDir: string, name: string, lower = false): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of cascade(confDir, name)) {
    if (!existsSync(f)) continue;
    for (const [k, v] of linesToHash(readFileSync(f, 'utf8').split('\n'), lower)) out.set(k, v);
  }
  return out;
}

/** scheme.conf: one scheme per line; local lines starting with ! remove one. */
export function readSchemes(confDir: string): string[] {
  let schemes: string[] = [];
  for (const f of cascade(confDir, 'scheme')) {
    if (!existsSync(f)) continue;
    for (let line of readFileSync(f, 'utf8').split('\n')) {
      line = line.replace(/#.*$/, '').trim();
      if (!line) continue;
      if (line.startsWith('!')) schemes = schemes.filter((s) => s !== line.slice(1));
      else if (!schemes.includes(line)) schemes.push(line);
    }
  }
  return schemes;
}
