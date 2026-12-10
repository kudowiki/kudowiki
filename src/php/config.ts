// Evaluates the assignment subset of PHP used by DokuWiki's conf/*.php files
// and writes local.php the way the config manager does.

import { PhpArray, formatPhpFloat, phpKey, toPlain, type PhpKey } from './serialize.ts';

type Value = null | boolean | number | string | PhpArray;

type Token =
  | { t: 'var' | 'id' | 'op'; v: string }
  | { t: 'num'; v: number }
  | { t: 'str'; v: string; interpolated?: boolean }
  | { t: 'end' };

const IDENT = /[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*/y;
const NUMBER = /0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:[0-9][0-9_]*)?\.[0-9][0-9_]*(?:[eE][+-]?[0-9]+)?|[0-9][0-9_]*(?:\.(?![.=])[0-9_]*)?(?:[eE][+-]?[0-9]+)?/y;
const OPS = ['**=', '...', '<<=', '>>=', '=>', '**', '<<', '>>', '.=', '+=', '-=', '*=', '/=', '==', '!=', '<=', '>=', '::', '->', '??', '++', '--', '&&', '||'];
const decoder = new TextDecoder();

function parseNumber(raw: string): number {
  const s = raw.replace(/_/g, '');
  if (/^0[xX]/.test(s)) return parseInt(s.slice(2), 16);
  if (/^0[bB]/.test(s)) return parseInt(s.slice(2), 2);
  if (/^0[oO]/.test(s)) return parseInt(s.slice(2), 8);
  if (/^0[0-7]+$/.test(s)) return parseInt(s, 8);
  if (/^0[0-9]+$/.test(s)) throw new Error(`invalid octal literal ${raw}`);
  return Number(s);
}

function singleQuoted(body: string): string {
  return body.replace(/\\([\\'])/g, '$1');
}

function doubleQuoted(body: string): { v: string; interpolated: boolean } {
  const bytes: number[] = [];
  const text = (s: string) => bytes.push(...Buffer.from(s, 'utf8'));
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, v: 11, e: 27, f: 12, '\\': 92, $: 36, '"': 34 };
  let interpolated = false;
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '$' && /[A-Za-z_\u0080-￿{]/.test(body[i + 1] ?? '')) interpolated = true;
    if (c === '{' && body[i + 1] === '$') interpolated = true;
    if (c !== '\\') {
      text(c);
      i++;
      continue;
    }
    const rest = body.slice(i + 1);
    let m: RegExpMatchArray | null;
    if (rest[0] in simple) {
      bytes.push(simple[rest[0]]);
      i += 2;
    } else if ((m = rest.match(/^[0-7]{1,3}/))) {
      bytes.push(parseInt(m[0], 8) & 0xff);
      i += 1 + m[0].length;
    } else if ((m = rest.match(/^x([0-9A-Fa-f]{1,2})/))) {
      bytes.push(parseInt(m[1], 16));
      i += 1 + m[0].length;
    } else if ((m = rest.match(/^u\{([0-9A-Fa-f]+)\}/))) {
      text(String.fromCodePoint(parseInt(m[1], 16)));
      i += 1 + m[0].length;
    } else {
      text('\\');
      i++;
    }
  }
  return { v: decoder.decode(new Uint8Array(bytes)), interpolated };
}

function tokenize(src: string): Token[] {
  const toks: Token[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const open = src.indexOf('<?', i);
    if (open < 0) break;
    i = open + 2;
    if (src.startsWith('php', i)) i += 3;
    else if (src[i] === '=') i++;
    while (i < n) {
      const c = src[i];
      if (/\s/.test(c)) {
        i++;
      } else if (src.startsWith('?>', i)) {
        toks.push({ t: 'op', v: ';' });
        i += 2;
        break;
      } else if (c === '#' && src[i + 1] !== '[' || src.startsWith('//', i)) {
        while (i < n && src[i] !== '\n' && !src.startsWith('?>', i)) i++;
      } else if (src.startsWith('/*', i)) {
        const end = src.indexOf('*/', i + 2);
        i = end < 0 ? n : end + 2;
      } else if (c === '$' && (IDENT.lastIndex = i + 1, IDENT.test(src))) {
        toks.push({ t: 'var', v: src.slice(i + 1, IDENT.lastIndex) });
        i = IDENT.lastIndex;
      } else if ((IDENT.lastIndex = i, IDENT.test(src))) {
        toks.push({ t: 'id', v: src.slice(i, IDENT.lastIndex) });
        i = IDENT.lastIndex;
      } else if (/[0-9.]/.test(c) && (NUMBER.lastIndex = i, NUMBER.test(src))) {
        toks.push({ t: 'num', v: parseNumber(src.slice(i, NUMBER.lastIndex)) });
        i = NUMBER.lastIndex;
      } else if (c === "'" || c === '"') {
        let j = i + 1;
        while (j < n && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
        const body = src.slice(i + 1, j);
        toks.push(c === "'" ? { t: 'str', v: singleQuoted(body) } : { t: 'str', ...doubleQuoted(body) });
        i = j + 1;
      } else {
        const op = OPS.find((o) => src.startsWith(o, i)) ?? c;
        toks.push({ t: 'op', v: op });
        i += op.length;
      }
    }
  }
  toks.push({ t: 'end' });
  return toks;
}

function isInt(n: number): boolean {
  return Number.isInteger(n) && Math.abs(n) < 2 ** 63;
}

function toStr(v: Value): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return isInt(v) ? String(v) : formatPhpFloat(v, 14);
  if (v === true) return '1';
  if (v instanceof PhpArray) return 'Array';
  return '';
}

function toNum(v: Value): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null) return 0;
  if (typeof v === 'string') {
    const m = /^[ \t\n\r\v\f]*[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?/.exec(v);
    if (m) return Number(m[0].trim());
  }
  throw new Error('unsupported operand');
}

function toInt64(v: Value): bigint {
  const n = Math.trunc(toNum(v));
  return BigInt.asIntN(64, BigInt(Number.isFinite(n) ? n : 0));
}

function keyOf(v: Value): PhpKey {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return Math.trunc(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null) return '';
  throw new Error('illegal offset type');
}

function clone(v: Value): Value {
  if (!(v instanceof PhpArray)) return v;
  const copy = new PhpArray();
  for (const [k, item] of v) copy.set(k, clone(item as Value));
  return copy;
}

const BINARY: Record<string, number> = { '|': 1, '^': 2, '&': 3, '.': 4, '<<': 5, '>>': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7 };

function binary(op: string, a: Value, b: Value): Value {
  switch (op) {
    case '.': return toStr(a) + toStr(b);
    case '+': return toNum(a) + toNum(b);
    case '-': return toNum(a) - toNum(b);
    case '*': return toNum(a) * toNum(b);
    case '/': {
      if (toNum(b) === 0) throw new Error('division by zero');
      return toNum(a) / toNum(b);
    }
    case '%': {
      const d = toInt64(b);
      if (d === 0n) throw new Error('modulo by zero');
      return Number(toInt64(a) % d);
    }
    case '**': return toNum(a) ** toNum(b);
    case '|': return Number(toInt64(a) | toInt64(b));
    case '^': return Number(toInt64(a) ^ toInt64(b));
    case '&': return Number(toInt64(a) & toInt64(b));
    case '<<': return Number(BigInt.asIntN(64, toInt64(a) << toInt64(b)));
    case '>>': return Number(toInt64(a) >> toInt64(b));
  }
  throw new Error(`unsupported operator ${op}`);
}

class Evaluator {
  readonly toks: Token[];
  readonly variable: string;
  root = new PhpArray();
  pos = 0;

  constructor(source: string, variable: string) {
    this.toks = tokenize(source);
    this.variable = variable;
  }

  peek(): Token {
    return this.toks[this.pos];
  }

  isOp(v: string): boolean {
    const t = this.peek();
    return t.t === 'op' && t.v === v;
  }

  expect(v: string): void {
    if (!this.isOp(v)) throw new Error(`expected ${v}`);
    this.pos++;
  }

  run(): PhpArray {
    while (this.peek().t !== 'end') {
      const start = this.pos;
      try {
        if (this.assignment()) continue;
      } catch {
        // not a statement we understand
      }
      this.pos = start;
      this.skipStatement();
    }
    return this.root;
  }

  skipStatement(): void {
    let depth = 0;
    for (;;) {
      const t = this.toks[this.pos];
      if (t.t === 'end') return;
      this.pos++;
      if (t.t !== 'op') continue;
      if ('([{'.includes(t.v)) depth++;
      else if (')]'.includes(t.v)) depth--;
      else if (t.v === '}' && --depth <= 0) return;
      else if (t.v === ';' && depth <= 0) return;
    }
  }

  assignment(): boolean {
    const t = this.peek();
    if (t.t !== 'var' || t.v !== this.variable) return false;
    this.pos++;
    const path: (PhpKey | null)[] = [];
    while (this.isOp('[')) {
      this.pos++;
      if (this.isOp(']')) path.push(null);
      else path.push(keyOf(this.expr(0)));
      this.expect(']');
    }
    this.expect('=');
    const value = this.expr(0);
    this.expect(';');
    if (path.length === 0) {
      if (!(value instanceof PhpArray)) throw new Error('scalar assigned to config variable');
      this.root = value;
      return true;
    }
    let cur = this.root;
    for (const key of path.slice(0, -1)) {
      let next = key === null ? undefined : cur.get(key);
      if (!(next instanceof PhpArray)) {
        next = new PhpArray();
        if (key === null) cur.push(next);
        else cur.set(key, next);
      }
      cur = next;
    }
    const last = path[path.length - 1];
    if (last === null) cur.push(value);
    else cur.set(last, value);
    return true;
  }

  expr(minPrec: number): Value {
    let left = this.unary();
    for (;;) {
      const t = this.peek();
      if (t.t !== 'op' || !(t.v in BINARY) || BINARY[t.v] < minPrec) return left;
      this.pos++;
      left = binary(t.v, left, this.expr(BINARY[t.v] + 1));
    }
  }

  unary(): Value {
    const t = this.peek();
    if (t.t === 'op' && '-+!~'.includes(t.v)) {
      this.pos++;
      const v = this.unary();
      if (t.v === '-') return -toNum(v);
      if (t.v === '+') return toNum(v);
      if (t.v === '!') return !v || v === '0' || (v instanceof PhpArray && v.size === 0);
      return Number(~toInt64(v));
    }
    return this.power();
  }

  power(): Value {
    const base = this.primary();
    if (!this.isOp('**')) return base;
    this.pos++;
    return binary('**', base, this.unary());
  }

  primary(): Value {
    const t = this.toks[this.pos++];
    switch (t.t) {
      case 'num':
        return t.v;
      case 'str':
        if (t.interpolated) throw new Error('string interpolation is not supported');
        return t.v;
      case 'var': {
        if (t.v !== this.variable) throw new Error(`unknown variable $${t.v}`);
        let cur: Value = this.root;
        while (this.isOp('[')) {
          this.pos++;
          const key = keyOf(this.expr(0));
          this.expect(']');
          cur = cur instanceof PhpArray ? ((cur.get(key) as Value | undefined) ?? null) : null;
        }
        return clone(cur);
      }
      case 'id': {
        const id = t.v.toLowerCase();
        if (id === 'true') return true;
        if (id === 'false') return false;
        if (id === 'null') return null;
        if (id === 'array' && this.isOp('(')) {
          this.pos++;
          return this.arrayLiteral(')');
        }
        throw new Error(`unknown constant ${t.v}`);
      }
      case 'op':
        if (t.v === '(') {
          const v = this.expr(0);
          this.expect(')');
          return v;
        }
        if (t.v === '[') return this.arrayLiteral(']');
    }
    throw new Error('unexpected token');
  }

  arrayLiteral(close: string): PhpArray {
    const arr = new PhpArray();
    while (!this.isOp(close)) {
      const first = this.expr(0);
      if (this.isOp('=>')) {
        this.pos++;
        arr.set(keyOf(first), this.expr(0));
      } else {
        arr.push(first);
      }
      if (!this.isOp(close)) this.expect(',');
    }
    this.pos++;
    return arr;
  }
}

/**
 * Evaluates the `$variable[...] = expr;` statements of a PHP config file and
 * returns the variable as a plain object (PHP lists become arrays). Statements
 * outside the supported subset are skipped.
 */
export function parsePhpAssignments(source: string, variable: string): Record<string, any> {
  const result = toPlain(new Evaluator(source, variable).run());
  return Array.isArray(result) ? { ...result } : result;
}

/** The header DokuWiki's config manager puts on local.php. */
export function localPhpHeader(user = 'Unknown', date = new Date()): string {
  return [
    '<?php',
    '/*',
    " * Dokuwiki's Main Configuration File - Local Settings",
    ' * Auto-generated by config plugin',
    ` * Run for user: ${user}`,
    ` * Date: ${date.toUTCString().replace(/GMT$/, '+0000')}`,
    ' */',
    '',
    '',
  ].join('\n');
}

function escape(v: Value): string {
  return `'${toStr(v).replace(/\r\n?/g, '\n').replace(/[\\']/g, '\\$&')}'`;
}

function literal(v: unknown): string {
  if (typeof v === 'number') return isInt(v) ? String(v) : formatPhpFloat(v, 14);
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (Array.isArray(v)) return `array(${v.map((item) => escape(item)).join(', ')})`;
  return escape(v as Value);
}

/**
 * Serializes settings like the config manager's Writer: numbers and booleans
 * bare, strings single-quoted, arrays as array('a', 'b'), nested objects
 * flattened to $conf['a']['b']. Null values are omitted.
 */
export function writeLocalPhp(conf: Record<string, any>, header = localPhpHeader()): string {
  let out = header;
  const walk = (keys: string[], obj: Record<string, any>) => {
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || v === undefined) continue;
      if (typeof v === 'object' && !Array.isArray(v)) walk([...keys, k], v);
      else out += `$conf['${[...keys, k].join("']['")}'] = ${literal(v)};\n`;
    }
  };
  walk([], conf);
  return out;
}
