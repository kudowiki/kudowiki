// Port of DokuWiki's PassHash (inc/PassHash.php).
// Internally all strings are byte strings (one char per byte, latin1), so
// lengths, substr() and regexes behave like PHP's byte-oriented functions.

import { argon2Sync, createHash, getHashes, pbkdf2Sync, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import bcryptjs from 'bcryptjs';

type Salt = string | null;

const ITOA64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
/** PASSWORD_BCRYPT_DEFAULT_COST of PHP < 8.4, which hash_bcrypt() uses. */
const BCRYPT_COST = 10;

const bytes = (s: string) => Buffer.from(s, 'latin1');
const toBytestr = (s: string) => Buffer.from(s, 'utf8').toString('latin1');
const fromBytestr = (s: string) => Buffer.from(s, 'latin1').toString('utf8');

function digest(algo: string, data: string, enc: 'hex' | 'latin1' = 'hex'): string {
  return createHash(algo).update(bytes(data)).digest(enc);
}
const md5 = (s: string) => digest('md5', s);
const md5raw = (s: string) => digest('md5', s, 'latin1');
const sha1 = (s: string) => digest('sha1', s);
const base64 = (s: string) => bytes(s).toString('base64');
const base64Decode = (s: string) => Buffer.from(s, 'base64').toString('latin1');

function genSalt(len: number): string {
  let salt = '';
  for (let i = 0; i < len; i++) salt += ALNUM[randomInt(62)];
  return salt;
}

function initSalt(salt: Salt, len: number, cut = true): string {
  if (salt === null) return genSalt(len);
  return cut ? salt.slice(0, len) : salt;
}

// md5-crypt, as hash_apr1(); with magic '1' it equals crypt() with a $1$ salt.
function apr1(clear: string, salt: Salt, magic = 'apr1'): string {
  salt = initSalt(salt, 8);
  const len = clear.length;
  let text = `${clear}$${magic}$${salt}`;
  let bin = md5raw(clear + salt + clear);
  for (let i = len; i > 0; i -= 16) text += bin.slice(0, Math.min(16, i));
  for (let i = len; i > 0; i >>= 1) text += i & 1 ? '\0' : clear[0];
  bin = md5raw(text);
  for (let i = 0; i < 1000; i++) {
    let next = i & 1 ? clear : bin;
    if (i % 3) next += salt;
    if (i % 7) next += clear;
    next += i & 1 ? bin : clear;
    bin = md5raw(next);
  }
  let tmp = '';
  for (let i = 0; i < 5; i++) {
    const j = i + 12 === 16 ? 5 : i + 12;
    tmp = bin[i] + bin[i + 6] + bin[j] + tmp;
  }
  tmp = `\0\0${bin[11]}${tmp}`;
  const encoded = [...base64(tmp).slice(2)].reverse().map((c) => ITOA64[B64.indexOf(c)]).join('');
  return `$${magic}$${salt}$${encoded}`;
}

// Traditional DES crypt(3).
const DES = {
  IP: [58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
    57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7],
  FP: [40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29,
    36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25],
  E: [32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17,
    16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1],
  P: [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25],
  PC1: [57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
    63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4],
  PC2: [14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2,
    41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32],
  SHIFTS: [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1],
  S: [
    [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
      4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
    [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5,
      0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
    [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
      13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
    [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
      10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
    [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
      4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
    [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
      9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
    [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
      1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
    [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
      7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
  ],
};

function desCrypt(clear: string, salt: string): string | null {
  if (!/^[./0-9A-Za-z]{2}$/.test(salt)) return null;
  const key: number[] = [];
  const pw = clear.split('\0')[0];
  for (let i = 0; i < 8; i++) {
    const c = pw.charCodeAt(i) || 0;
    for (let j = 6; j >= 0; j--) key.push((c >> j) & 1);
    key.push(0);
  }
  const cd = DES.PC1.map((p) => key[p - 1]);
  const ks: number[][] = [];
  for (const shift of DES.SHIFTS) {
    for (let s = 0; s < shift; s++) {
      cd.splice(0, 28, ...cd.slice(1, 28), cd[0]);
      cd.splice(28, 28, ...cd.slice(29, 56), cd[28]);
    }
    ks.push(DES.PC2.map((p) => cd[p - 1]));
  }
  const e = [...DES.E];
  for (let i = 0; i < 2; i++) {
    const c = ITOA64.indexOf(salt[i]);
    for (let j = 0; j < 6; j++) {
      if ((c >> j) & 1) [e[6 * i + j], e[6 * i + j + 24]] = [e[6 * i + j + 24], e[6 * i + j]];
    }
  }
  let block = new Array<number>(64).fill(0);
  for (let n = 0; n < 25; n++) {
    const lr = DES.IP.map((p) => block[p - 1]);
    let l = lr.slice(0, 32);
    let r = lr.slice(32);
    for (let round = 0; round < 16; round++) {
      const x = e.map((p, j) => r[p - 1] ^ ks[round][j]);
      const f: number[] = [];
      for (let k = 0; k < 8; k++) {
        const b = x.slice(6 * k, 6 * k + 6);
        const v = DES.S[k][((b[0] << 1) | b[5]) * 16 + ((b[1] << 3) | (b[2] << 2) | (b[3] << 1) | b[4])];
        f.push((v >> 3) & 1, (v >> 2) & 1, (v >> 1) & 1, v & 1);
      }
      const next = DES.P.map((p, j) => l[j] ^ f[p - 1]);
      l = r;
      r = next;
    }
    const pre = [...r, ...l];
    block = DES.FP.map((p) => pre[p - 1]);
  }
  block.push(0, 0);
  let out = salt;
  for (let i = 0; i < 11; i++) {
    let c = 0;
    for (let j = 0; j < 6; j++) c = (c << 1) | block[6 * i + j];
    out += ITOA64[c];
  }
  return out;
}

// SHA-crypt ($5$ / $6$), Ulrich Drepper's specification as implemented by PHP's crypt().
const SHA_CRYPT = {
  '5': { algo: 'sha256', order: [0, 10, 20, 21, 1, 11, 12, 22, 2, 3, 13, 23, 24, 4, 14, 15, 25, 5, 6, 16, 26, 27, 7, 17, 18, 28, 8, 9, 19, 29], tail: [-1, 31, 30], tailChars: 3 },
  '6': { algo: 'sha512', order: [0, 21, 42, 22, 43, 1, 44, 2, 23, 3, 24, 45, 25, 46, 4, 47, 5, 26, 6, 27, 48, 28, 49, 7, 50, 8, 29, 9, 30, 51, 31, 52, 10, 53, 11, 32, 12, 33, 54, 34, 55, 13, 56, 14, 35, 15, 36, 57, 37, 58, 16, 59, 17, 38, 18, 39, 60, 40, 61, 19, 62, 20, 41], tail: [-1, -1, 63], tailChars: 2 },
};

function shaCrypt(prefix: '5' | '6', clear: string, saltIn: string, roundsSpec: string): string | null {
  const { algo, order, tail, tailChars } = SHA_CRYPT[prefix];
  let rounds = 5000;
  if (roundsSpec) {
    rounds = Number(roundsSpec.slice('rounds='.length));
    if (rounds < 1000 || rounds > 999999999) return null;
  }
  const salt = saltIn.slice(0, 16);
  const H = (...parts: string[]) => createHash(algo).update(bytes(parts.join(''))).digest('latin1');
  const repeat = (src: string, len: number) => src.repeat(Math.ceil(len / src.length) || 0).slice(0, len);
  const b = H(clear, salt, clear);
  let a = clear + salt + repeat(b, clear.length);
  for (let i = clear.length; i > 0; i >>= 1) a += i & 1 ? b : clear;
  let c = H(a);
  const p = repeat(H(clear.repeat(clear.length)), clear.length);
  const s = repeat(H(salt.repeat(16 + c.charCodeAt(0))), salt.length);
  const pb = bytes(p);
  const sb = bytes(s);
  let cb = bytes(c);
  for (let r = 0; r < rounds; r++) {
    const ctx = createHash(algo).update(r & 1 ? pb : cb);
    if (r % 3) ctx.update(sb);
    if (r % 7) ctx.update(pb);
    cb = ctx.update(r & 1 ? cb : pb).digest();
  }
  c = cb.toString('latin1');
  const byte = (i: number) => (i < 0 ? 0 : c.charCodeAt(i));
  const enc = (b2: number, b1: number, b0: number, n: number) => {
    let w = (byte(b2) << 16) | (byte(b1) << 8) | byte(b0);
    let out = '';
    for (let i = 0; i < n; i++, w >>= 6) out += ITOA64[w & 0x3f];
    return out;
  };
  let out = '';
  for (let i = 0; i < order.length; i += 3) out += enc(order[i], order[i + 1], order[i + 2], 4);
  out += enc(tail[0], tail[1], tail[2], tailChars);
  return `$${prefix}$${roundsSpec ? `rounds=${rounds}$` : ''}${salt}$${out}`;
}

function stretched(algo: string, clear: string, salt: Salt, magic: string, compute: number): string | null {
  if (salt === null) salt = ITOA64[compute] + genSalt(32);
  const iterc = salt[0] ?? '';
  const iter = Math.max(ITOA64.indexOf(iterc), 0);
  if (iter > 30) return null;
  let count = 2 ** iter;
  const salt8 = salt.slice(1, 9);
  const clearBuf = bytes(clear);
  let buf = createHash(algo).update(bytes(salt8)).update(clearBuf).digest();
  do {
    buf = createHash(algo).update(buf).update(clearBuf).digest();
  } while (--count);
  const hash = buf.toString('latin1');
  let output = '';
  const len = hash.length;
  let i = 0;
  do {
    let value = hash.charCodeAt(i++);
    output += ITOA64[value & 0x3f];
    if (i < len) value |= hash.charCodeAt(i) << 8;
    output += ITOA64[(value >> 6) & 0x3f];
    if (i++ >= len) break;
    if (i < len) value |= hash.charCodeAt(i) << 16;
    output += ITOA64[(value >> 12) & 0x3f];
    if (i++ >= len) break;
    output += ITOA64[(value >> 18) & 0x3f];
  } while (i < len);
  return `$${magic}$${iterc}${salt8}${output}`;
}

// PHP integer semantics for hash_mysql(): ints are int64 (bigint here) and
// overflow into floats (number); floats convert back to int modulo 2^64.
type PhpNum = bigint | number;
const INT_MIN = -(2n ** 63n);
const INT_MAX = 2n ** 63n - 1n;
function phpInt(v: PhpNum): bigint {
  if (typeof v === 'bigint') return v;
  return Number.isFinite(v) ? BigInt.asIntN(64, BigInt(Math.trunc(v))) : 0n;
}
function phpArith(a: PhpNum, b: PhpNum, op: '+' | '*'): PhpNum {
  if (typeof a === 'bigint' && typeof b === 'bigint') {
    const r = op === '+' ? a + b : a * b;
    if (r >= INT_MIN && r <= INT_MAX) return r;
  }
  return op === '+' ? Number(a) + Number(b) : Number(a) * Number(b);
}

function mysql(clear: string): string {
  let nr: PhpNum = 0x50305735n;
  let nr2: PhpNum = 0x12345671n;
  let add: PhpNum = 7n;
  for (const ch of clear) {
    if (ch === ' ') continue;
    const val = BigInt(ch.charCodeAt(0));
    const t = phpArith(phpArith(phpArith(phpInt(nr) & 63n, add, '+'), val, '*'), BigInt.asIntN(64, phpInt(nr) << 8n), '+');
    nr = phpInt(nr) ^ phpInt(t);
    nr2 = phpArith(nr2, BigInt.asIntN(64, phpInt(nr2) << 8n) ^ phpInt(nr), '+');
    add = phpArith(add, val, '+');
  }
  const hex = (v: PhpNum) => (phpInt(v) & 0x7fffffffn).toString(16).padStart(8, '0');
  return hex(nr) + hex(nr2);
}

function bcrypt(clear: string, salt: Salt): string {
  if (salt === null) salt = `$2y$${String(BCRYPT_COST).padStart(2, '0')}$${genSalt(22)}`;
  const password = fromBytestr(clear);
  if (salt.startsWith('$2x$')) {
    // $2x$ (crypt_blowfish's sign extension bug mode) only equals $2a$ for 7-bit input.
    if (/[^\x00-\x7f]/.test(clear)) throw new Error('$2x$ is only supported for ASCII passwords');
    return `$2x$${bcryptjs.hashSync(password, `$2a$${salt.slice(4)}`).slice(4)}`;
  }
  return bcryptjs.hashSync(password, salt);
}

function pbkdf2Algo(algo: string): string {
  if (!getHashes().includes(algo)) throw new Error(`unsupported hash algorithm ${algo}`);
  return algo;
}

function djangoPbkdf2(clear: string, salt: Salt, algoIn = '', iterIn = ''): string {
  salt = initSalt(salt, 12);
  const algo = pbkdf2Algo(algoIn || 'sha256');
  const iter = iterIn && iterIn !== '0' ? parseInt(iterIn, 10) : 24000;
  const len = createHash(algo).digest().length;
  const hash = pbkdf2Sync(bytes(clear), bytes(salt), iter, len, algo).toString('base64');
  return `pbkdf2_${algo}$${iter}$${salt}$${hash}`;
}

function seafilePbkdf2(clear: string, salt: Salt, prefixAlgo = '', iterIn = ''): string {
  salt = salt === null ? randomBytes(32).toString('hex') : salt.slice(0, 64);
  prefixAlgo ||= 'SHA256';
  const algo = pbkdf2Algo(prefixAlgo.toLowerCase());
  const iter = iterIn && iterIn !== '0' ? parseInt(iterIn, 10) : 10000;
  const len = createHash(algo).digest().length;
  const raw = salt.length % 2 ? Buffer.alloc(0) : Buffer.from(salt, 'hex');
  const hash = pbkdf2Sync(bytes(clear), raw, iter, len, algo).toString('hex');
  return `PBKDF2${prefixAlgo}$${iter}$${salt}$${hash}`;
}

const ARGON2_DEFAULTS = { memory: 65536, passes: 4, parallelism: 1 };

function argon2Hash(variant: 'argon2i' | 'argon2id', clear: string): string {
  const nonce = randomBytes(16);
  const { memory, passes, parallelism } = ARGON2_DEFAULTS;
  const tag = argon2Sync(variant, { message: bytes(clear), nonce, memory, passes, parallelism, tagLength: 32 });
  const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');
  return `$${variant}$v=19$m=${memory},t=${passes},p=${parallelism}$${b64(nonce)}$${b64(tag)}`;
}

// password_verify() for argon2 hashes. Node implements Argon2 version 0x13 only.
function argon2Verify(clear: string, hash: string): boolean {
  const m = /^\$(argon2id?)\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(hash);
  if (!m) return false;
  const expected = Buffer.from(m[6], 'base64');
  const tag = argon2Sync(m[1] as 'argon2i' | 'argon2id', {
    message: bytes(clear),
    nonce: Buffer.from(m[5], 'base64'),
    memory: Number(m[2]),
    passes: Number(m[3]),
    parallelism: Number(m[4]),
    tagLength: expected.length,
  });
  return timingSafeEqual(tag, expected);
}

const HASHERS: Record<string, (clear: string, salt: Salt) => string | null> = {
  smd5: (c, s) => apr1(c, s, '1'),
  lsmd5: (c, s) => {
    s = initSalt(s, 8);
    return `{SMD5}${base64(md5raw(c + s) + s)}`;
  },
  apr1: (c, s) => apr1(c, s, 'apr1'),
  md5: (c) => md5(c),
  sha1: (c) => sha1(c),
  ssha: (c, s) => {
    s = initSalt(s, 4);
    return `{SSHA}${base64(digest('sha1', c + s, 'latin1') + s)}`;
  },
  crypt: (c, s) => desCrypt(c, initSalt(s, 2)),
  mysql: (c) => mysql(c),
  my411: (c) => `*${sha1(Buffer.from(sha1(c), 'hex').toString('latin1')).toUpperCase()}`,
  kmd5: (c, s) => {
    const key = initSalt(s, 32).slice(16, 18);
    const h = md5(key + md5(c));
    return h.slice(0, 16) + key + h.slice(16);
  },
  pmd5: (c, s) => stretched('md5', c, s, 'P', 8),
  hmd5: (c, s) => stretched('md5', c, s, 'H', 8),
  drupal_sha512: (c, s) => stretched('sha512', c, s, 'S', 15)?.slice(0, 55) ?? null,
  djangosha1: (c, s) => {
    s = initSalt(s, 5);
    return `sha1$${s}$${sha1(s + c)}`;
  },
  djangomd5: (c, s) => {
    s = initSalt(s, 5);
    return `md5$${s}$${md5(s + c)}`;
  },
  djangopbkdf2: (c, s) => djangoPbkdf2(c, s),
  djangopbkdf2_sha256: (c, s) => djangoPbkdf2(c, s, 'sha256'),
  djangopbkdf2_sha1: (c, s) => djangoPbkdf2(c, s, 'sha1'),
  seafilepbkdf2: (c, s) => seafilePbkdf2(c, s),
  bcrypt: (c, s) => bcrypt(c, s),
  woltlab: (c, s) => `Bcrypt:${bcrypt(c, s)}`,
  sha2: (c, s) => shaCrypt('6', c, initSalt(s, 8, false), ''),
  sha512: (c, s) => shaCrypt('6', c, initSalt(s, 8, false), ''),
  sha256: (c, s) => shaCrypt('5', c, initSalt(s, 8, false), ''),
  mediawiki: (c, s) => {
    s = initSalt(s, 8, false);
    return `:B:${s}:${md5(`${s}-${md5(c)}`)}`;
  },
  argon2i: (c) => argon2Hash('argon2i', c),
  argon2id: (c) => argon2Hash('argon2id', c),
};

/**
 * Hashes like PassHash::hash_<method>($clear, $salt). The salt is optional and
 * random when omitted; for bcrypt it is a full "$2y$NN$..." setting, for
 * pmd5/hmd5/drupal_sha512 its first char encodes the iteration count.
 */
export function hashPassword(clear: string, method: string, salt?: string): string {
  const hasher = HASHERS[method];
  if (!hasher) throw new Error(`unknown password hash method ${method}`);
  const out = hasher(toBytestr(clear), salt === undefined ? null : toBytestr(salt));
  if (out === null) throw new Error(`cannot hash with ${method} and the given salt`);
  return fromBytestr(out);
}

// PHP's "$" also matches before a trailing newline, "." matches anything but "\n".
function compute(c: string, h: string): string | null {
  let m: RegExpExecArray | null;
  if ((m = /^\$1\$([^$]{0,8})\$/.exec(h))) return apr1(c, m[1], '1');
  if ((m = /^\$apr1\$([^$]{0,8})\$/.exec(h))) return apr1(c, m[1], 'apr1');
  if ((m = /^\$S\$([^\n]{52})\n?$/.exec(h))) return HASHERS.drupal_sha512(c, m[1]);
  if ((m = /^\$P\$([^\n]{31})\n?$/.exec(h))) return stretched('md5', c, m[1], 'P', 8);
  if ((m = /^\$H\$([^\n]{31})\n?$/.exec(h))) return stretched('md5', c, m[1], 'H', 8);
  if ((m = /^pbkdf2_(\w+?)\$(\d+)\$([^\n]{12})\$/.exec(h))) return djangoPbkdf2(c, m[3], m[1], m[2]);
  if ((m = /^PBKDF2(SHA\d+)\$(\d+)\$([0-9A-Fa-f]+)\$([0-9A-Fa-f]+)\n?$/.exec(h))) return seafilePbkdf2(c, m[3], m[1], m[2]);
  if ((m = /^sha1\$([^\n]{5})\$/.exec(h))) return HASHERS.djangosha1(c, m[1]);
  if ((m = /^md5\$([^\n]{5})\$/.exec(h))) return HASHERS.djangomd5(c, m[1]);
  if (/^\$2[abxy]\$[^\n]{2}\$/.test(h)) return bcrypt(c, h);
  if (h.startsWith('Bcrypt:$2')) return HASHERS.woltlab(c, h.slice(7));
  if (h.startsWith('{SSHA}')) return HASHERS.ssha(c, base64Decode(h.slice(6)).slice(20));
  if (h.startsWith('{SMD5}')) return HASHERS.lsmd5(c, base64Decode(h.slice(6)).slice(16));
  if ((m = /^:B:([^\n]+?):[^\n]{32}\n?$/.exec(h))) return HASHERS.mediawiki(c, m[1]);
  if ((m = /^\$(5|6)\$(rounds=\d+)?\$?([^\n]+?)\$/.exec(h))) return shaCrypt(m[1] as '5' | '6', c, m[3], m[2] ?? '');
  switch (h.length) {
    case 32: return md5(c);
    case 40: return sha1(c);
    case 16: return mysql(c);
    case 34: return HASHERS.kmd5(c, h);
  }
  if (h.length === 41 && h[0] === '*') return HASHERS.my411(c, null);
  return desCrypt(c, h.slice(0, 2));
}

/** PassHash::verify_hash(): detects the hash format and compares in constant time. */
export function verifyHash(clear: string, hash: string): boolean {
  let c = toBytestr(clear);
  let h = toBytestr(hash);
  if (h.startsWith('U$')) {
    h = h.slice(1);
    c = md5(c);
  }
  try {
    if (/^\$argon2id?/.test(h)) return argon2Verify(c, h);
    const computed = compute(c, h);
    if (computed === null || computed.length !== h.length) return false;
    return timingSafeEqual(bytes(computed), bytes(h));
  } catch {
    return false;
  }
}
