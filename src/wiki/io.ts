// File IO compatible with inc/io.php: same lock directories (so DokuWiki and
// kudowiki serialize writes against each other), gzip/bz2 attic files and
// DokuWiki's file and directory modes.

import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, utimesSync, writeFileSync,
  appendFileSync, unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';

export interface IoContext {
  lockdir: string;
  fmode: number;
  dmode: number;
}

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms: number) {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

/** io_lock(): mkdir-based lock shared with DokuWiki, stale after 3 seconds. */
export function ioLock(ctx: IoContext, file: string) {
  const dir = join(ctx.lockdir, createHash('md5').update(file).digest('hex'));
  const start = Date.now();
  for (;;) {
    try {
      mkdirSync(dir);
      try {
        chmodSync(dir, ctx.dmode);
      } catch {}
      return;
    } catch (e: any) {
      if (e.code === 'ENOENT') {
        mkdirP(ctx, ctx.lockdir);
        continue;
      }
      if (Date.now() - start > 3000) return;
      sleepMs(5);
    }
  }
}

export function ioUnlock(ctx: IoContext, file: string) {
  try {
    rmdirSync(join(ctx.lockdir, createHash('md5').update(file).digest('hex')));
  } catch {}
}

export function mkdirP(ctx: IoContext, dir: string) {
  if (existsSync(dir)) return;
  mkdirP(ctx, dirname(dir));
  try {
    mkdirSync(dir);
    chmodSync(dir, ctx.dmode);
  } catch (e: any) {
    if (e.code !== 'EEXIST') throw e;
  }
}

/** cleanText(): normalize line endings, assume latin1 for invalid UTF-8. */
export function cleanText(buf: Buffer | string): string {
  let text: string;
  if (typeof buf === 'string') text = buf;
  else {
    const dec = new TextDecoder('utf-8', { fatal: true });
    try {
      text = dec.decode(buf);
    } catch {
      text = buf.toString('latin1');
    }
  }
  return text.replace(/\r\n|\r/g, '\n');
}

export function readRaw(file: string): Buffer | null {
  if (!existsSync(file)) return null;
  const data = readFileSync(file);
  if (file.endsWith('.gz')) return data.length ? gunzipSync(data) : data;
  if (file.endsWith('.bz2')) return execFileSync('bzip2', ['-dc'], { input: data });
  return data;
}

/** io_readFile() */
export function readFile(file: string, clean = true): string {
  const raw = readRaw(file);
  if (raw === null) return '';
  return clean ? cleanText(raw) : raw.toString('utf8');
}

function encode(file: string, content: string | Buffer): Buffer {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  if (file.endsWith('.gz')) return gzipSync(buf, { level: 9 });
  if (file.endsWith('.bz2')) return execFileSync('bzip2', ['-9c'], { input: buf });
  return buf;
}

/** io_saveFile() */
export function saveFile(ctx: IoContext, file: string, content: string | Buffer, append = false): void {
  mkdirP(ctx, dirname(file));
  ioLock(ctx, file);
  try {
    const existed = existsSync(file);
    if (append && file.endsWith('.bz2')) {
      const old = readRaw(file) ?? Buffer.alloc(0);
      writeFileSync(file, encode(file, Buffer.concat([old, Buffer.from(content)])));
    } else if (append) {
      appendFileSync(file, encode(file, content));
    } else {
      writeFileSync(file, encode(file, content));
    }
    if (!existed) chmodSync(file, ctx.fmode);
  } finally {
    ioUnlock(ctx, file);
  }
}

/** Write a file and set its mtime (attic files carry the revision timestamp). */
export function saveFileAt(ctx: IoContext, file: string, content: string | Buffer, mtime: number) {
  saveFile(ctx, file, content);
  utimesSync(file, mtime, mtime);
}

export function mtime(file: string): number | false {
  try {
    return Math.floor(statSync(file).mtimeMs / 1000);
  } catch {
    return false;
  }
}

export function fileSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** Size of the uncompressed content (io_getSizeFile) */
export function contentSize(file: string): number {
  if (file.endsWith('.gz') || file.endsWith('.bz2')) return readRaw(file)?.length ?? 0;
  return fileSize(file);
}

export function touch(file: string, time: number) {
  try {
    utimesSync(file, time, time);
  } catch {}
}

export function unlink(file: string): boolean {
  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

export function rename(from: string, to: string, ctx: IoContext) {
  mkdirP(ctx, dirname(to));
  renameSync(from, to);
}

/** Remove empty parent directories up to (not including) base. */
export function sweepDirs(base: string, dir: string) {
  while (dir.startsWith(base) && dir !== base) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
    dir = dirname(dir);
  }
}

/** Replace or delete lines in a file, like io_replaceInFile/io_deleteFromFile. */
export function replaceLines(ctx: IoContext, file: string, match: (line: string) => boolean, replacement: string | null): boolean {
  if (!existsSync(file)) return false;
  ioLock(ctx, file);
  try {
    const lines = readFileSync(file, 'utf8').split(/(?<=\n)/);
    let changed = false;
    const out: string[] = [];
    for (const l of lines) {
      if (match(l)) {
        changed = true;
        if (replacement !== null) out.push(replacement);
      } else out.push(l);
    }
    if (changed) writeFileSync(file, out.join(''));
    return changed;
  } finally {
    ioUnlock(ctx, file);
  }
}
