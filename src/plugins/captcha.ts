// Port of DokuWiki's captcha plugin (helper.php, FileCookie.php, IpCounter.php, EasySVG.php, wav.php).
// Secrets, field names, the one-time cookie files and the login failure counters are the
// plugin's, so a challenge issued by one side can be answered on the other.

import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomInt } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { dirname, join } from 'node:path';
import type { App, Req, ServerPlugin } from '../server/app.ts';
import type { CaptchaView } from '../server/views/types.ts';
import { formatPhpFloat } from '../php/serialize.ts';
import { mkdirP, mtime, readFile, saveFile } from '../wiki/io.ts';
import type { Wiki } from '../wiki/wiki.ts';

const ASSETS = new URL('../../defaults/captcha/', import.meta.url).pathname;

export interface CaptchaConf {
  mode: string;
  forusers: number;
  loginprotect: number;
  lettercount: number;
  width: number;
  height: number;
  question: string;
  answer: string;
  logindenial: number;
  logindenial_max: number;
}

const DEFAULTS: CaptchaConf = {
  mode: 'js',
  forusers: 0,
  loginprotect: 2,
  lettercount: 5,
  width: 125,
  height: 30,
  question: "What's the answer to life, the universe and everything?",
  answer: '42',
  logindenial: 0,
  logindenial_max: 3600,
};

export const LANG = {
  testfailed: "Sorry, but the CAPTCHA wasn't answered correctly. Maybe you're not human at all?",
  fillcaptcha: "Please fill all the letters into the box to prove you're human.",
  fillmath: "Please solve the following equation to prove you're human.",
  soundlink: "If you can't read the letters on the image, download this .wav file to get them read to you.",
  honeypot: 'Please keep this field empty: ',
  logindenial: 'Too many failed attempts. Please wait %s before trying again.',
};

/** Active when installed or configured, and not disabled in conf/plugins*.php. */
export function captchaConf(wiki: Wiki): CaptchaConf | null {
  if (!wiki.pluginEnabled('captcha')) return null;
  const local = wiki.conf.plugin?.captcha;
  const configured = local && typeof local === 'object' && Object.keys(local).length > 0;
  if (!configured && !existsSync(join(wiki.root, 'lib/plugins/captcha'))) return null;
  const c = { ...DEFAULTS, ...(configured ? local : {}) };
  for (const k of ['forusers', 'loginprotect', 'lettercount', 'width', 'height', 'logindenial', 'logindenial_max'] as const) c[k] = Number(c[k]) || 0;
  c.mode = String(c.mode);
  c.question = String(c.question);
  c.answer = String(c.answer);
  return c;
}

/** auth_cookiesalt(): the legacy salt file wins when it exists. */
export function cookieSalt(wiki: Wiki): string {
  const legacy = join(wiki.paths.metadir, '_htcookiesalt');
  return readFile(existsSync(legacy) ? legacy : join(wiki.paths.metadir, '_htcookiesalt2'));
}

// auth_encrypt()/auth_decrypt(): phpseclib AES-128-CBC, key = PBKDF2-SHA1(secret, 'phpseclib', 1000).
// The random IV is encrypted as the first block, so the ciphertext starts with the IV for the rest.
const aesKey = (secret: string) => pbkdf2Sync(Buffer.from(secret, 'utf8'), 'phpseclib', 1000, 16, 'sha1');

export function authEncrypt(data: string, secret: string): Buffer {
  const iv = Buffer.from(Array.from({ length: 16 }, () => randomInt(256)));
  const c = createCipheriv('aes-128-cbc', aesKey(secret), iv);
  return Buffer.concat([c.update(Buffer.concat([iv, Buffer.from(data, 'utf8')])), c.final()]);
}

export function authDecrypt(ct: Buffer, secret: string): string | null {
  if (ct.length < 32 || ct.length % 16) return null;
  try {
    const d = createDecipheriv('aes-128-cbc', aesKey(secret), ct.subarray(0, 16));
    return Buffer.concat([d.update(ct.subarray(16)), d.final()]).toString('latin1');
  } catch {
    return null;
  }
}

/** Ip::clientIps(): custom header, X-Forwarded-For through trusted proxies only, then REMOTE_ADDR. */
export function clientIps(conf: Record<string, any>, raw: IncomingMessage): string[] {
  const h = raw.headers;
  const remote = (raw.socket.remoteAddress ?? '').replace(/^::ffff:(?=\d+\.)/, '');
  const ips: string[] = [];
  if (conf.client_ip_header) {
    const v = h[String(conf.client_ip_header).toLowerCase().replace(/_/g, '-')];
    if (v) ips.push(String(v));
  }
  const xff = String(h['x-forwarded-for'] ?? '');
  const trusted = ([] as string[]).concat(conf.trustedproxies ?? []).filter(Boolean);
  if (xff && trusted.length) {
    const list = new BlockList();
    for (const t of trusted.map(String)) {
      const [net, bits] = t.split('/');
      const type = isIP(net) === 6 ? 'ipv6' : 'ipv4';
      if (!isIP(net)) continue;
      if (bits === undefined) list.addAddress(net, type);
      else list.addSubnet(net, Number(bits), type);
    }
    const [client, ...proxies] = xff.replace(/ /g, '').split(',');
    proxies.push(remote);
    if (proxies.every((p) => isIP(p) && list.check(p, isIP(p) === 6 ? 'ipv6' : 'ipv4'))) ips.push(client, ...proxies);
  }
  ips.push(remote);
  const out = [...new Set(ips.filter((ip) => isIP(ip)))];
  return out.length ? out : ['0.0.0.0'];
}

const md5 = (s: string) => createHash('md5').update(s, 'utf8').digest('hex');
const sha1 = (s: string) => createHash('sha1').update(s, 'utf8').digest('hex');
const pad = (n: number) => String(n).padStart(2, '0');
/** date('Y-m-d') */
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** PHP's numeric string grammar (leading and trailing whitespace allowed). */
const NUMERIC = /^[ \t\n\r\v\f]*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?[ \t\n\r\v\f]*$/;

/** PHP 8 loose == between a string and a string or int. */
function looseEquals(a: string, b: string | number): boolean {
  if (typeof b === 'number') return NUMERIC.test(a) ? Number(a) === b : a === String(b);
  if (NUMERIC.test(a) && NUMERIC.test(b)) return Number(a) === Number(b);
  return a === b;
}

/** FileCookie: one file per issued challenge, removed when it is answered. */
function cookieFile(wiki: Wiki, ident: string, rand: string): string {
  return join(wiki.paths.tmpdir, 'captcha/cookie', today(), `${md5(ident + rand)}.cookie`);
}

/** Removes the per-day cookie and counter directories of earlier days, once a day. */
function cleanOld(wiki: Wiki) {
  const h = md5('captcha');
  const stamp = join(wiki.paths.cachedir, h[0], `${h}.captcha`);
  const last = mtime(stamp);
  if (last !== false && Date.now() / 1000 - last < 86400) return;
  for (const kind of ['cookie', 'ip']) {
    const dir = join(wiki.paths.tmpdir, 'captcha', kind);
    if (!existsSync(dir)) continue;
    for (const d of readdirSync(dir)) if (d !== today()) rmSync(join(dir, d), { recursive: true, force: true });
  }
  mkdirP(wiki.io, dirname(stamp));
  writeFileSync(stamp, '');
}

export class Captcha {
  wiki: Wiki;
  conf: CaptchaConf;
  /** $ID */
  id: string;
  /** clientIP() */
  ip: string;
  base: string;
  fieldIn: string;
  fieldSec: string;
  fieldHp: string;
  private ident: string;

  constructor(wiki: Wiki, conf: CaptchaConf, id: string, ip: string, base = '/') {
    this.wiki = wiki;
    this.conf = conf;
    this.id = id;
    this.ip = ip;
    this.base = base;
    this.ident = this.fixedIdent();
    this.fieldIn = md5(this.ident + 'plugin__captcha');
    this.fieldSec = md5(this.ident + 'plugin__captcha_secret');
    this.fieldHp = md5(this.ident + 'plugin__captcha_honeypot');
  }

  /** Same for the current user, page revision and day. */
  fixedIdent(): string {
    const lm = mtime(this.wiki.wikiFN(this.id));
    return sha1([this.id, lm === false ? '' : lm, today(), this.ip, cookieSalt(this.wiki)].join('\n'));
  }

  encrypt(data: string): string {
    return authEncrypt(data, cookieSalt(this.wiki)).toString('base64');
  }

  decrypt(data: string): string | null {
    const ct = Buffer.from(data, 'base64');
    if (!ct.length) return null;
    return authDecrypt(ct, cookieSalt(this.wiki));
  }

  private magic(rand: string | null): string {
    const ident = parseInt(md5(this.ident).slice(5, 10), 16);
    const r = rand === null ? 0 : parseFloat(rand) || 0;
    return md5(String(Math.trunc(r * 0xfffff) ^ ident));
  }

  code(rand: string | null): string {
    const n = this.magic(rand);
    const count = Math.min(this.conf.lettercount * 2, n.length);
    let code = '';
    for (let i = 0; i < count; i += 2) code += String.fromCharCode(Math.floor(parseInt(n[i] + (n[i + 1] ?? ''), 16) / 10) + 65);
    return code;
  }

  math(rand: string | null): [string, number] {
    const n = this.magic(rand);
    const op = parseInt(n[0], 16) > 8 ? -1 : 1;
    let nums = [parseInt(n[1] + n[2], 16), parseInt(n[3], 16)];
    if (op < 0 && nums[0] < nums[1]) nums = [nums[1], nums[0]];
    return [`${nums[0]}${op < 0 ? '-' : '+'}${nums[1]}= `, nums[0] + nums[1] * op];
  }

  /** getHTML(): issues a new challenge and its one-time cookie. */
  challenge(): CaptchaView {
    cleanOld(this.wiki);
    const rand = formatPhpFloat(randomInt(0, 10001) / 10000, 14);
    const file = cookieFile(this.wiki, this.ident, rand);
    mkdirP(this.wiki.io, dirname(file));
    writeFileSync(file, '');
    const mode = this.conf.mode;
    const secret = this.encrypt(rand);
    let label = LANG.fillcaptcha;
    let code = '';
    if (mode === 'math') {
      code = this.math(rand)[0];
      label = LANG.fillmath;
    } else if (mode === 'question') label = this.conf.question;
    else code = this.code(rand);
    let challenge = '';
    if (mode === 'math' || mode === 'text' || mode === 'js') challenge = escapeHtml(obfuscate(code));
    else if (mode === 'svg' || mode === 'svgaudio') challenge = svgCaptcha(code);
    const audioUrl = mode === 'svgaudio' ? `${this.base}lib/plugins/captcha/wav.php?${new URLSearchParams({ secret, id: this.id })}` : null;
    return { mode, label, fieldIn: this.fieldIn, fieldSec: this.fieldSec, fieldHp: this.fieldHp, secret, challenge, audioUrl, width: this.conf.width, height: this.conf.height, lettercount: this.conf.lettercount };
  }

  /** check(): the answer, the honeypot and the one-time cookie (consumed on success). */
  check(get: (name: string) => string): boolean {
    const sec = get(this.fieldSec);
    const input = get(this.fieldIn);
    const hp = get(this.fieldHp);
    const rand = sec ? this.decrypt(sec) : null;
    const falsy = (s: string) => s === '' || s === '0';
    if (falsy(sec) || falsy(input) || rand === null) return false;
    let ok: boolean;
    const lower = input.toLowerCase();
    if (this.conf.mode === 'math') ok = looseEquals(lower, this.math(rand)[1]);
    else if (this.conf.mode === 'question') ok = looseEquals(lower, this.conf.answer.toLowerCase());
    else ok = looseEquals(lower, this.code(rand).toLowerCase());
    if (!ok || hp.trim() !== '') return false;
    const file = cookieFile(this.wiki, this.ident, rand);
    if (!existsSync(file)) return false;
    unlinkSync(file);
    return true;
  }
}

/** Captcha for a request: $ID is the page, clientIP() the request's addresses. */
export function captchaFor(app: App, req: Req, id: string): Captcha | null {
  const conf = captchaConf(app.wiki);
  return conf ? new Captcha(app.wiki, conf, id, clientIps(app.wiki.conf, req.raw).join(','), app.base) : null;
}

/** helper isEnabled(): logged-in users only get a challenge with forusers. */
export function captchaApplies(c: Captcha | null, user: string): c is Captcha {
  return !!c && (!!c.conf.forusers || !user);
}

/** Login failures per IP and day, one byte per failure. */
export class IpCounter {
  store: string;
  base: number;
  max: number;
  io: Wiki['io'];

  constructor(wiki: Wiki, conf: CaptchaConf, ip: string) {
    this.store = join(wiki.paths.tmpdir, 'captcha/ip', today(), `${md5(ip)}.ip`);
    this.base = conf.logindenial;
    this.max = conf.logindenial_max || 3600;
    this.io = wiki.io;
  }

  get(): number {
    return existsSync(this.store) ? statSync(this.store).size : 0;
  }

  increment() {
    saveFile(this.io, this.store, '1', true);
  }

  reset() {
    if (existsSync(this.store)) unlinkSync(this.store);
  }

  remaining(): number {
    if (this.base < 1) return 0;
    const count = this.get();
    if (count < 1) return 0;
    const timeout = Math.min(this.base * 2 ** (count - 1), this.max);
    const last = mtime(this.store) || 0;
    return Math.max(0, Math.trunc(timeout - (Date.now() / 1000 - last)));
  }
}

export function ipCounter(app: App, req: Req, conf: CaptchaConf): IpCounter {
  return new IpCounter(app.wiki, conf, clientIps(app.wiki.conf, req.raw)[0]);
}

/** protectLogin() */
export function loginNeedsCaptcha(app: App, req: Req, conf: CaptchaConf): boolean {
  if (conf.loginprotect < 1) return false;
  if (conf.loginprotect === 1) return true;
  return ipCounter(app, req, conf).get() > 2;
}

/** The logindenial message while the IP has to wait, else null. */
export function loginDenied(app: App, req: Req, conf: CaptchaConf): string | null {
  const left = ipCounter(app, req, conf).remaining();
  if (left <= 0) return null;
  const t = left >= 3600 ? `${Math.ceil(left / 3600)} hour(s)` : left >= 60 ? `${Math.ceil(left / 60)} minute(s)` : `${left} second(s)`;
  return LANG.logindenial.replace('%s', t);
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);

const SPACES = ['\r', '\n', '\r\n', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', '᠎\r\n', '​\r\n', '﻿\r\n'];

/** obfuscateText(): random white space between characters, numbers kept together. */
function obfuscate(text: string): string {
  let out = '';
  for (let i = 0; i < text.length - 1; i++) {
    out += text[i];
    if (!/[0-9]/.test(text[i + 1])) out += SPACES[randomInt(SPACES.length)];
  }
  return out + text.slice(-1);
}

// --- EasySVG ---

interface SvgFont {
  horizAdvX: number;
  unitsPerEm: number;
  ascent: number;
  descent: number;
  em: number;
  glyphs: Map<number, { adv: number; d: string }>;
}

const decodeXml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (e[0] !== '#') return named[e.toLowerCase()];
    return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  });

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out[m[1]] = decodeXml(m[3] ?? m[4]);
  return out;
}

const fontCache = new Map<string, SvgFont>();

function loadFont(file: string): SvgFont {
  const hit = fontCache.get(file);
  if (hit) return hit;
  const xml = readFileSync(file, 'utf8');
  const font: SvgFont = { horizAdvX: 0, unitsPerEm: 0, ascent: 0, descent: 0, em: 0, glyphs: new Map() };
  for (const m of xml.matchAll(/<(font-face|font|glyph)(?=[\s/>])([^>]*)>/g)) {
    const a = attrs(m[2]);
    if (m[1] === 'font') font.horizAdvX = Number(a['horiz-adv-x'] ?? 0);
    else if (m[1] === 'font-face') {
      font.unitsPerEm = Number(a['units-per-em'] ?? 0);
      font.ascent = Number(a.ascent ?? 0);
      font.descent = Number(a.descent ?? 0);
    } else {
      const cp = a.unicode ? a.unicode.codePointAt(0) : undefined;
      if (cp === undefined) continue;
      const adv = Number(a['horiz-adv-x'] ?? 0) || font.horizAdvX;
      font.glyphs.set(cp, { adv, d: a.d ?? '' });
      if (cp === 109) font.em = adv;
    }
  }
  fontCache.set(file, font);
  return font;
}

const num = (s: string | undefined) => {
  const n = parseFloat(s ?? '');
  return Number.isNaN(n) ? 0 : n;
};
const fmt = (n: number) => formatPhpFloat(n, 14);

/** EasySVG::defApplyMatrix(), including its handling of h, v and q. */
function applyMatrix(def: string, matrix: number[]): string {
  const shapes = def.match(/M[^zZ]*[zZ]/g) ?? [];
  if (shapes.length > 1) return shapes.map((s) => applyMatrix(s, matrix)).join(' ');
  const instructions = def.match(/[a-zA-Z]+[^a-zA-Z]*/g) ?? [];
  return instructions
    .map((ins) => {
      let i = ins.replace(/[^a-zA-Z]*/g, '');
      const coords = ins.match(/-?[0-9.]+/g) ?? [];
      if (!coords.length) return ins;
      const out: number[] = [];
      while (coords.length) {
        let [a, b, c, d, e, f] = matrix;
        if (/[a-z]/.test(i)) e = f = 0;
        if (i === 'h') {
          i = 'l';
          const x = num(coords.shift());
          out.push(a * x + e, b * x + f);
        } else if (i === 'v') {
          i = 'l';
          const y = num(coords.shift());
          out.push(c * y + e, d * y + f);
        } else {
          const n = i === 'q' ? 2 : 1;
          for (let k = 0; k < n; k++) {
            const x = num(coords.shift());
            const y = num(coords.shift());
            out.push(a * x + c * y + e, b * x + d * y + f);
          }
        }
      }
      return (i + out.map(fmt).join(',')).replace(/,-/g, '-');
    })
    .join('');
}

/** EasySVG addText() and textDimensions() for one letter: the path data and the advance. */
export function svgLetter(fontFile: string, ch: string, size: number, spacing: number, x: number, y: number): { d: string; width: number } {
  const font = loadFont(fontFile);
  const fs = size / font.unitsPerEm;
  const g = font.glyphs.get(ch.codePointAt(0)!) ?? { adv: 0, d: '' };
  let d = applyMatrix(g.d, [fs, 0, 0, -fs, 0, 0]);
  d = applyMatrix(d, [1, 0, 0, 1, 0, (font.ascent + font.descent) * fs * 2]);
  if (x !== 0 || y !== 0) d = applyMatrix(d, [1, 0, 0, 1, x, y]);
  return { d, width: g.adv * fs + font.em * spacing * fs };
}

export const SVG_FONTS = readdirSync(join(ASSETS, 'fonts')).filter((f) => f.endsWith('.svg')).sort().map((f) => join(ASSETS, 'fonts', f));

/** svgCaptcha(): each letter in a random font, size, spacing and height. */
export function svgCaptcha(text: string): string {
  const y = 100;
  let x = 0;
  const paths: string[] = [];
  for (const ch of text) {
    const size = randomInt(y / 2, y - y * 0.1 + 1);
    const font = SVG_FONTS[randomInt(SVG_FONTS.length)];
    const spacing = Math.round((randomInt(1, 5) / 10) * 100) / 100;
    const { d, width } = svgLetter(font, ch, size, spacing, x, randomInt(0, Math.round(y - size) + 1));
    paths.push(`<path d="${escapeHtml(d)}"/>`);
    x += width;
  }
  return `<svg width="${fmt(x)}px" height="${y}px" viewBox="0 0 ${fmt(x)} ${y}">${paths.join('')}</svg>`;
}

/** audioCaptcha()/joinwavs(): the letters' wav files joined under the last file's header. */
export function audioCaptcha(text: string): Buffer {
  let header = Buffer.alloc(0);
  const data: Buffer[] = [];
  for (const ch of text.toLowerCase()) {
    const file = join(ASSETS, 'audio', `${ch}.wav`);
    if (!existsSync(file)) continue;
    const fd = openSync(file, 'r');
    try {
      const read = (n: number, at: number) => {
        const b = Buffer.alloc(n);
        return b.subarray(0, readSync(fd, b, 0, n, at));
      };
      let pos = 0;
      header = read(36, pos);
      pos += 36;
      const sub1 = header.readUInt32LE(16);
      if (sub1 > 16) {
        header = Buffer.concat([header, read(sub1 - 16, pos)]);
        pos += sub1 - 16;
      }
      header = Buffer.concat([header, read(4, pos)]);
      pos += 4;
      // the plugin unpacks the 32-bit data size with 'v' (16 bits)
      const size = read(4, pos).readUInt16LE(0);
      pos += 4;
      data.push(read(size, pos));
    } finally {
      closeSync(fd);
    }
  }
  const body = Buffer.concat(data);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([header, len, body]);
}

/** lib/plugins/captcha/wav.php */
export const captchaServer: ServerPlugin = {
  name: 'captcha',
  handle(app, req, path) {
    if (path !== '/lib/plugins/captcha/wav.php') return false;
    const conf = captchaConf(app.wiki);
    if (!conf || (conf.mode !== 'audio' && conf.mode !== 'svgaudio')) {
      app.send(req, 404, 'text/plain; charset=utf-8', 'Not found');
      return true;
    }
    const c = new Captcha(app.wiki, conf, req.query.get('id') ?? '', clientIps(app.wiki.conf, req.raw).join(','), app.base);
    const wav = audioCaptcha(c.code(c.decrypt(req.query.get('secret') ?? '')));
    app.send(req, 200, 'audio/x-wav', wav, { 'Content-Disposition': 'attachment;filename=captcha.wav', 'Cache-Control': 'no-store' });
    return true;
  },
};

