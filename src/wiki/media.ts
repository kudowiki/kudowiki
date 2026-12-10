// Media storage, ported from inc/media.php (media_save, media_upload_finish,
// media_saveOldRevision, media_delete, media_contentcheck).

import { chmodSync, copyFileSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CHANGE, ChangeLog, LANG } from './changelog.ts';
import { fileSize, mkdirP, mtime, sweepDirs } from './io.ts';
import type { Wiki } from './wiki.ts';
import type { Author } from './pages.ts';

export type UploadResult = { ok: true; id: string } | { ok: false; error: string };

const now = () => Math.floor(Date.now() / 1000);

/** getimagesize()'s type for the formats DokuWiki checks */
function imageType(buf: Buffer): 'gif' | 'jpeg' | 'png' | null {
  if (buf.subarray(0, 6).toString('latin1').match(/^GIF8[79]a$/)) return 'gif';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  return null;
}

export class MediaStore {
  wiki: Wiki;
  onWrite: ((id: string, file: string, deleted: boolean, author: Author) => void) | null = null;

  constructor(wiki: Wiki) {
    this.wiki = wiki;
  }

  changelog(id: string): ChangeLog {
    const w = this.wiki;
    return new ChangeLog(id, {
      mode: 'media',
      io: w.io,
      filename: (rev = 0) => w.mediaFN(id, rev),
      changelogFile: w.mediaMetaFN(id, '.changes'),
      globalFile: w.paths.mediaChangelog,
      saveExternalAttic: (info) => {
        const cur = w.mediaFN(id);
        if (!existsSync(cur)) return false;
        const dst = w.mediaFN(id, info.date);
        mkdirP(w.io, dirname(dst));
        copyFileSync(cur, dst);
        return true;
      },
      currentMatches: (rev) => {
        const old = w.mediaFN(id, rev);
        const cur = w.mediaFN(id);
        return existsSync(old) && existsSync(cur) && statSync(old).size === statSync(cur).size && readFileSync(old).equals(readFileSync(cur));
      },
    });
  }

  private log(id: string, date: number, type: string, sum: string, extra: string, sizechange: number, author: Author) {
    this.changelog(id).addLogEntry({ date, ip: author.ip, type, id, user: author.user, sum, extra, sizechange });
  }

  /** media_saveOldRevision() */
  saveOldRevision(id: string, author: Author): number | '' {
    const w = this.wiki;
    const old = w.mediaFN(id);
    if (!existsSync(old)) return '';
    const date = mtime(old) as number;
    if (!Number(w.conf.mediarevisions ?? 1)) return date;
    const log = this.changelog(id);
    if (!log.getRevisionInfo(date, false)) {
      let sizechange = fileSize(old);
      if (!existsSync(w.mediaMetaFN(id, '.changes'))) this.log(id, date, CHANGE.CREATE, LANG.created, '', sizechange, author);
      else {
        const prev = log.getRevisions(-1, 1)[0] ?? 0;
        sizechange -= fileSize(w.mediaFN(id, prev));
        this.log(id, date, CHANGE.EDIT, '', '', sizechange, author);
      }
    }
    const dst = w.mediaFN(id, date);
    mkdirP(w.io, dirname(dst));
    copyFileSync(old, dst);
    chmodSync(dst, w.io.fmode);
    return date;
  }

  /** media_contentcheck(): 0 ok, -1 type mismatch, -3 possible XSS */
  contentCheck(data: Buffer, mime: string): number {
    if (Number(this.wiki.conf.iexssprotect ?? 1) && /<(script|a|img|html|body|iframe)[\s>]/i.test(data.subarray(0, 256).toString('latin1'))) return -3;
    if (mime.startsWith('image/')) {
      const t = imageType(data);
      if ((mime === 'image/gif' && t !== 'gif') || (mime === 'image/jpeg' && t !== 'jpeg') || (mime === 'image/png' && t !== 'png')) return -1;
    }
    return 0;
  }

  /** media_save() + media_upload_finish(). auth is the user's permission on the media namespace. */
  save(id: string, data: Buffer, overwrite: boolean, auth: number, author: Author): UploadResult {
    const w = this.wiki;
    if (auth < 8) return { ok: false, error: "You don't have permissions to upload files." };
    id = w.cleanID(id);
    const mt = w.mimetype(id);
    if (!id || !mt.ext || !mt.type) return { ok: false, error: 'Sorry, this file type is not allowed.' };
    const fn = w.mediaFN(id);
    const exists = existsSync(fn);
    const authOw = Number(w.conf.mediarevisions ?? 1) ? 8 : 16;
    if (exists && (!overwrite || auth < authOw)) return { ok: false, error: 'The file already exists. Nothing was done.' };
    const check = this.contentCheck(data, mt.type);
    if (check === -1) return { ok: false, error: `Upload denied. This file extension is wrong (.${mt.ext}).` };
    if (check === -3) return { ok: false, error: 'Upload blocked. It may contain malicious code.' };

    const old = mtime(fn);
    if (old !== false && !existsSync(w.mediaFN(id, old))) this.saveOldRevision(id, author);
    mkdirP(w.io, dirname(fn));
    const sizeOld = exists ? fileSize(fn) : 0;
    writeFileSync(fn, data);
    chmodSync(fn, w.io.fmode);
    const created = mtime(fn) as number;
    const sizechange = fileSize(fn) - sizeOld;
    if (exists) this.log(id, created, CHANGE.EDIT, '', '', sizechange, author);
    else this.log(id, created, CHANGE.CREATE, LANG.created, '', sizechange, author);
    this.onWrite?.(id, fn, false, author);
    return { ok: true, id };
  }

  /** media_delete(); usage checks are the caller's business */
  delete(id: string, author: Author): boolean {
    const w = this.wiki;
    const fn = w.mediaFN(id);
    if (!existsSync(fn)) return false;
    const size = fileSize(fn);
    const old = mtime(fn) as number;
    if (!existsSync(w.mediaFN(id, old))) this.saveOldRevision(id, author);
    unlinkSync(fn);
    this.log(id, now(), CHANGE.DELETE, LANG.deleted, '', -size, author);
    sweepDirs(w.paths.mediadir, dirname(fn));
    this.onWrite?.(id, fn, true, author);
    return true;
  }
}
