// Page and media IDs: cleanID(), namespaces and filename encoding, ported
// from inc/pageutils.php and inc/Utf8/Clean.php.

import { readFileSync } from 'node:fs';

const TABLES = JSON.parse(readFileSync(new URL('../../defaults/utf8-tables.json', import.meta.url), 'utf8')) as {
  lower: Record<string, string>;
  upper: Record<string, string>;
  roman: Record<string, string>;
  specials: string;
};

export interface IdConfig {
  sepchar: string;
  useslash: boolean;
  deaccent: number;
  fnencode: string;
}

function strtr(s: string, table: Record<string, string>, keys: string[]): string {
  // PHP strtr with an array tries the longest keys first at each position
  let out = '';
  let i = 0;
  outer: while (i < s.length) {
    for (const k of keys) {
      if (k && s.startsWith(k, i)) {
        out += table[k];
        i += k.length;
        continue outer;
      }
    }
    out += s[i++];
  }
  return out;
}

const byLength = (t: Record<string, string>) => Object.keys(t).sort((a, b) => b.length - a.length);
const LOWER_KEYS = byLength(TABLES.lower);
const ROMAN_KEYS = byLength(TABLES.roman);

export function deaccentLower(s: string): string {
  return strtr(s, TABLES.lower, LOWER_KEYS);
}

export function romanize(s: string): string {
  if (/^[\x00-\x7f]*$/.test(s)) return s;
  return strtr(s, TABLES.roman, ROMAN_KEYS);
}

const SPECIALS = new Set(Array.from(TABLES.specials));

function stripspecials(s: string, repl: string, additional: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (additional.includes(ch) || c <= 0x19 || SPECIALS.has(ch)) out += repl;
    else out += ch;
  }
  return out;
}

function trimChars(s: string, chars: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && chars.includes(s[a])) a++;
  while (b > a && chars.includes(s[b - 1])) b--;
  return s.slice(a, b);
}

const cache = new WeakMap<IdConfig, Map<string, string>>();

export function cleanID(raw: string, conf: IdConfig, ascii = false): string {
  let c = cache.get(conf);
  if (!c) cache.set(conf, (c = new Map()));
  if (!ascii) {
    const hit = c.get(raw);
    if (hit !== undefined) return hit;
  }
  const sep = conf.sepchar;
  let id = trimChars(String(raw), ' \t\n\r\0\x0B').toLowerCase();
  id = conf.useslash ? id.replace(/[;/]/g, ':') : id.replace(/;/g, ':').replace(/\//g, sep);
  if (conf.deaccent === 2 || ascii) id = romanize(id);
  if (conf.deaccent || ascii) id = deaccentLower(id);
  id = stripspecials(id, sep, '*');
  if (ascii) id = id.replace(/[^\x00-\x7f]/g, '');
  id = id.replace(new RegExp(`\\${sep}+`, 'g'), sep);
  id = id.replace(/:+/g, ':');
  id = trimChars(id, ':._-');
  id = id.replace(/:[:._-]+/g, ':');
  id = id.replace(/[:._-]+:/g, ':');
  if (!ascii) c.set(raw, id);
  return id;
}

export function getNS(id: string): string | false {
  const p = id.lastIndexOf(':');
  return p >= 0 ? id.slice(0, p) : false;
}

export function noNS(id: string): string {
  const p = id.lastIndexOf(':');
  return p >= 0 ? id.slice(p + 1) : id;
}

/** PHP urlencode(): spaces become +, unreserved characters are kept. */
export function phpUrlencode(s: string): string {
  return encodeURIComponent(s)
    .replace(/[!'()*~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+');
}

export function phpUrldecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

export function encodeFN(file: string, conf: IdConfig): string {
  if (conf.fnencode === 'utf-8') return file;
  if (/^[a-zA-Z0-9/_\-.%]+$/.test(file)) return file;
  if (conf.fnencode === 'safe') return safeEncode(file);
  return phpUrlencode(file).replace(/%2F/g, '/');
}

export function decodeFN(file: string, conf: IdConfig): string {
  if (conf.fnencode === 'utf-8') return file;
  if (conf.fnencode === 'safe') return safeDecode(file);
  return phpUrldecode(file);
}

// SafeFN (inc/SafeFN.class.php)
const PLAIN = '-./[_0123456789abcdefghijklmnopqrstuvwxyz';
function safeEncode(s: string): string {
  let out = '';
  let converted = false;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp < 127 && (PLAIN + ']').includes(ch)) {
      if (converted) {
        out += ']';
        converted = false;
      }
      out += ch;
    } else if (ch === '%') {
      out += '%';
      converted = true;
    } else {
      out += '%' + (cp - 32).toString(36);
      converted = true;
    }
  }
  if (converted) out += ']';
  return out;
}
function safeDecode(s: string): string {
  const parts = s.toLowerCase().split(/(?=[\]%])/).filter((x) => x !== '');
  let out = '';
  let converted = false;
  for (const sub of parts) {
    if (sub[0] !== '%') {
      out += sub.slice(converted ? 1 : 0);
      converted = false;
    } else if (sub.length === 1) {
      out += '%';
      converted = true;
    } else {
      out += String.fromCodePoint(32 + parseInt(sub.slice(1), 36));
      converted = true;
    }
  }
  return out;
}

export function sectionID(title: string, conf: IdConfig, check?: string[]): string {
  let t = cleanID(title, conf).replace(/[:.]/g, '');
  const stripped = t.replace(/^[0-9_-]+/, '');
  t = stripped === '' ? 'section' + t.replace(/[^0-9]+/g, '') : stripped;
  if (check) {
    let suffix = 0;
    let candidate = t;
    while (check.includes(candidate)) candidate = t + ++suffix;
    check.push(candidate);
    return candidate;
  }
  return t;
}
