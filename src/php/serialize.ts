// PHP serialize()/unserialize() for the value types DokuWiki metadata uses.
// Strings are UTF-8 byte strings in PHP; lengths count bytes.

export type PhpKey = number | bigint | string;
export type PhpValue = null | boolean | number | bigint | string | Uint8Array | PhpFloat | PhpArray;

/** A PHP float. Kept distinct from ints so d:1; and i:1; survive a round trip. */
export class PhpFloat {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}

const INT64_LIMIT = 2 ** 63;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const NUMERIC_KEY = /^(0|-?[1-9][0-9]*)$/;

/**
 * PHP array key coercion: canonical decimal strings become int keys. Int keys
 * are numbers, or bigints outside the safe integer range.
 */
export function phpKey(key: PhpKey): PhpKey {
  if (typeof key === 'number') return Math.trunc(key);
  if (typeof key === 'bigint') return toInt(key);
  if (NUMERIC_KEY.test(key)) {
    const b = BigInt(key);
    if (b >= INT64_MIN && b <= INT64_MAX) return toInt(b);
  }
  return key;
}

function toInt(b: bigint): number | bigint {
  const n = Number(b);
  return Number.isSafeInteger(n) ? n : b;
}

/** Ordered PHP array with typed keys (1 and "x" are distinct; "1" is coerced to 1). */
export class PhpArray extends Map<PhpKey, PhpValue> {
  override get(key: PhpKey): PhpValue | undefined {
    return super.get(phpKey(key));
  }
  override has(key: PhpKey): boolean {
    return super.has(phpKey(key));
  }
  override delete(key: PhpKey): boolean {
    return super.delete(phpKey(key));
  }
  override set(key: PhpKey, value: PhpValue): this {
    return super.set(phpKey(key), value);
  }
  /** $a[] = value */
  push(value: PhpValue): this {
    let next = 0;
    for (const k of this.keys()) if (typeof k !== 'string' && k >= next) next = Number(k) + 1;
    return this.set(next, value);
  }
  /** array_is_list() */
  isList(): boolean {
    let i = 0;
    for (const k of this.keys()) if (k !== i++) return false;
    return true;
  }
}

/**
 * PHP float to string. precision -1 is serialize_precision=-1 (shortest
 * round-trip, used by serialize/json_encode/var_export); 14 is the default
 * `precision` used for echo and string conversion.
 */
export function formatPhpFloat(n: number, precision = -1): string {
  if (Number.isNaN(n)) return 'NAN';
  if (!Number.isFinite(n)) return n > 0 ? 'INF' : '-INF';
  if (n === 0) return Object.is(n, -0) ? '-0' : '0';
  const limit = precision < 1 ? 17 : precision;
  const [mant, e] = (precision < 1 ? n.toExponential() : n.toExponential(precision - 1)).split('e');
  const neg = mant.startsWith('-');
  const digits = mant.replace(/^-/, '').replace('.', '').replace(/0+$/, '');
  const decpt = Number(e) + 1;
  let out: string;
  if (decpt < 0 ? decpt < -3 : decpt > limit) {
    const x = decpt - 1;
    out = `${digits[0]}.${digits.length > 1 ? digits.slice(1) : '0'}E${x < 0 ? '-' : '+'}${Math.abs(x)}`;
  } else if (decpt <= 0) {
    out = `0.${'0'.repeat(-decpt)}${digits}`;
  } else if (digits.length <= decpt) {
    out = digits + '0'.repeat(decpt - digits.length);
  } else {
    out = `${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
  }
  return neg ? `-${out}` : out;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeBytes(bytes: Uint8Array): string | Uint8Array {
  try {
    return utf8.decode(bytes);
  } catch {
    return Buffer.from(bytes);
  }
}


class Reader {
  readonly buf: Uint8Array;
  pos = 0;
  constructor(buf: Uint8Array) {
    this.buf = buf;
  }

  fail(msg: string): never {
    throw new Error(`unserialize: ${msg} at offset ${this.pos}`);
  }

  expect(ch: string): void {
    if (this.buf[this.pos] !== ch.charCodeAt(0)) this.fail(`expected '${ch}'`);
    this.pos++;
  }

  until(ch: string): string {
    const end = this.buf.indexOf(ch.charCodeAt(0), this.pos);
    if (end < 0) this.fail(`missing '${ch}'`);
    const s = Buffer.from(this.buf.subarray(this.pos, end)).toString('latin1');
    this.pos = end + 1;
    return s;
  }

  int(term: string): number | bigint {
    const s = this.until(term);
    if (!/^[+-]?[0-9]+$/.test(s)) this.fail(`bad integer '${s}'`);
    const b = BigInt(s);
    if (b < INT64_MIN || b > INT64_MAX) this.fail(`integer out of range '${s}'`);
    return toInt(b);
  }

  string(): string | Uint8Array {
    const len = this.int(':');
    if (typeof len !== 'number' || len < 0) this.fail('bad string length');
    this.expect('"');
    if (this.pos + len > this.buf.length) this.fail('string past end of input');
    const bytes = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    this.expect('"');
    this.expect(';');
    return decodeBytes(bytes);
  }

  value(): PhpValue {
    const type = String.fromCharCode(this.buf[this.pos] ?? 0);
    this.pos++;
    if (type === 'N') {
      this.expect(';');
      return null;
    }
    this.expect(':');
    switch (type) {
      case 'b': {
        const s = this.until(';');
        if (s !== '0' && s !== '1') this.fail(`bad bool '${s}'`);
        return s === '1';
      }
      case 'i':
        return this.int(';');
      case 'd': {
        const s = this.until(';');
        const special: Record<string, number> = { INF: Infinity, '-INF': -Infinity, NAN: NaN };
        if (s in special) return new PhpFloat(special[s]);
        if (!/^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$/.test(s)) this.fail(`bad float '${s}'`);
        return new PhpFloat(Number(s));
      }
      case 's':
        return this.string();
      case 'a': {
        const count = this.int(':');
        if (typeof count !== 'number' || count < 0) this.fail('bad array size');
        this.expect('{');
        const arr = new PhpArray();
        for (let i = 0; i < count; i++) {
          const kt = String.fromCharCode(this.buf[this.pos] ?? 0);
          let key: PhpKey;
          if (kt === 'i') {
            this.pos += 2;
            key = this.int(';');
          } else if (kt === 's') {
            this.pos += 2;
            const k = this.string();
            if (typeof k !== 'string') this.fail('array key is not valid UTF-8');
            key = k;
          } else {
            this.fail('bad array key');
          }
          arr.set(key, this.value());
        }
        this.expect('}');
        return arr;
      }
      default:
        this.pos--;
        this.fail(`unsupported type '${type}'`);
    }
  }
}

/** unserialize(): strings that are not valid UTF-8 come back as Buffers. Throws on malformed input or objects. */
export function phpUnserialize(input: string | Uint8Array): PhpValue {
  const r = new Reader(typeof input === 'string' ? Buffer.from(input, 'utf8') : input);
  const v = r.value();
  if (r.pos !== r.buf.length) r.fail('trailing data');
  return v;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** serialize(), returning raw bytes. Accepts PhpValues and plain JS values (see fromPlain). */
export function phpSerializeBytes(v: unknown): Buffer {
  const out: (string | Uint8Array)[] = [];
  const write = (v: unknown): void => {
    if (v === null || v === undefined) out.push('N;');
    else if (typeof v === 'boolean') out.push(v ? 'b:1;' : 'b:0;');
    else if (typeof v === 'bigint') out.push(`i:${v};`);
    else if (typeof v === 'number') {
      if (Number.isInteger(v) && Math.abs(v) < INT64_LIMIT) out.push(`i:${BigInt(v)};`);
      else out.push(`d:${formatPhpFloat(v)};`);
    } else if (v instanceof PhpFloat) out.push(`d:${formatPhpFloat(v.value)};`);
    else if (typeof v === 'string') out.push(`s:${Buffer.byteLength(v)}:"`, v, '";');
    else if (v instanceof Uint8Array) out.push(`s:${v.length}:"`, v, '";');
    else if (v instanceof PhpArray) {
      out.push(`a:${v.size}:{`);
      for (const [k, val] of v) {
        write(k);
        write(val);
      }
      out.push('}');
    } else if (Array.isArray(v) || v instanceof Map || isPlainObject(v)) write(fromPlain(v));
    else throw new Error(`serialize: unsupported value ${Object.prototype.toString.call(v)}`);
  };
  write(v);
  return Buffer.concat(out.map((p) => (typeof p === 'string' ? Buffer.from(p, 'utf8') : p)));
}

/** serialize() as a JS string (binary string values are decoded lossily). */
export function phpSerialize(v: unknown): string {
  return phpSerializeBytes(v).toString('utf8');
}

/** PhpValue -> plain JS: list arrays -> arrays, other arrays -> objects, floats -> numbers. */
export function toPlain(v: PhpValue): any {
  if (v instanceof PhpFloat) return v.value;
  if (v instanceof PhpArray) {
    if (v.isList()) return [...v.values()].map(toPlain);
    return Object.fromEntries([...v].map(([k, val]) => [String(k), toPlain(val)]));
  }
  return v;
}

/**
 * Plain JS -> PhpValue: arrays become lists, objects and Maps become arrays with
 * PHP key coercion. Integral numbers become ints, others floats. Note that JS
 * objects enumerate integer-like keys first; use PhpArray when order matters.
 */
export function fromPlain(v: unknown): PhpValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) < INT64_LIMIT ? v : new PhpFloat(v);
  if (typeof v === 'boolean' || typeof v === 'bigint' || typeof v === 'string') return v;
  if (v instanceof PhpFloat || v instanceof PhpArray || v instanceof Uint8Array) return v;
  const arr = new PhpArray();
  if (Array.isArray(v)) v.forEach((item, i) => arr.set(i, fromPlain(item)));
  else if (v instanceof Map) for (const [k, item] of v) arr.set(k, fromPlain(item));
  else if (isPlainObject(v)) for (const [k, item] of Object.entries(v)) arr.set(k, fromPlain(item));
  else throw new Error(`fromPlain: unsupported value ${Object.prototype.toString.call(v)}`);
  return arr;
}
