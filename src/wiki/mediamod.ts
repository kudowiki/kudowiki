// Resized and cropped images (media_mod_image) and the fetch tokens that guard them
// (media_get_token), compatible with DokuWiki so URLs from either side work on both.

import { createHash, createHmac } from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { mkdirP, type IoContext } from './io.ts';

/** auth_cookiesalt(): _htcookiesalt if present, else _htcookiesalt2 (which kudowiki's sessions create). */
export function cookieSalt(metadir: string): string {
  const f = join(metadir, '_htcookiesalt');
  return readFileSync(existsSync(f) ? f : join(metadir, '_htcookiesalt2'), 'utf8');
}

/** media_get_token() for a resized local image */
export function mediaToken(salt: string, id: string, w: number, h: number): string {
  let t = id;
  if (w) t += '.' + w;
  if (h) t += '.' + h;
  return createHmac('md5', salt).update(t).digest('hex').slice(0, 6);
}

const FORMATS: Record<string, 'jpeg' | 'png' | 'gif' | 'webp'> = { jpg: 'jpeg', jpeg: 'jpeg', png: 'png', gif: 'gif', webp: 'webp' };

/**
 * Path of the resized (or center-cropped, when crop and both sides are given) image,
 * rendered into cachedir on first use. Sizes above 2000 return the original, as in DokuWiki.
 */
export async function modImage(io: IoContext, cachedir: string, file: string, ext: string, w: number, h: number, crop: boolean, quality: number): Promise<string> {
  const format = FORMATS[ext];
  if (!format || w > 2000 || h > 2000) return file;
  const m = statSync(file).mtimeMs;
  const key = createHash('md5').update(`${file}\0${m}\0${w}x${h}\0${crop}`).digest('hex');
  const out = join(cachedir, key[0], `${key}.kudo.${w}x${h}${crop ? '.crop' : ''}.${ext}`);
  if (existsSync(out)) return out;
  mkdirP(io, dirname(out));
  const img = sharp(file, { animated: ext === 'gif' }).rotate();
  if (crop && w && h) img.resize(w, h, { fit: 'cover', position: 'centre' });
  else img.resize(w || null, h || null, { fit: 'inside' });
  if (format === 'jpeg') img.jpeg({ quality, mozjpeg: true });
  else img.toFormat(format);
  const tmp = `${out}.${process.pid}.tmp`;
  await img.toFile(tmp);
  renameSync(tmp, out);
  return out;
}
