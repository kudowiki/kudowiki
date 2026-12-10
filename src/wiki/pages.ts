// Page storage, ported from inc/File/PageFile.php (saveWikiText, saveOldRevision,
// updateMetadata) and the metadata helpers in inc/parserutils.php.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { CHANGE, ChangeLog, LANG, type RevInfo } from './changelog.ts';
import { cleanText, fileSize, mtime, readFile, saveFile, saveFileAt, sweepDirs, touch, unlink } from './io.ts';
import { dirname } from 'node:path';
import type { Wiki } from './wiki.ts';
import { PhpArray, phpSerializeBytes, phpUnserialize, type PhpValue } from '../php/serialize.ts';

export interface Author {
  user: string; // '' for anonymous
  name: string | null; // display name stored in metadata
  ip: string;
}

export interface SaveResult {
  rev: number;
  type: string;
  sizechange: number;
}

const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class PageStore {
  wiki: Wiki;
  /** called after the page file (or its deletion) was written, e.g. for git commits */
  onWrite: ((id: string, file: string, info: RevInfo) => void) | null = null;

  constructor(wiki: Wiki) {
    this.wiki = wiki;
  }

  changelog(id: string): ChangeLog {
    const w = this.wiki;
    return new ChangeLog(id, {
      mode: 'page',
      io: w.io,
      filename: (rev = 0) => w.wikiFN(id, rev),
      changelogFile: w.metaFN(id, '.changes'),
      globalFile: w.paths.changelog,
      saveExternalAttic: (info) => {
        const cur = w.wikiFN(id);
        if (!existsSync(cur)) return false;
        saveFileAt(w.io, w.wikiFN(id, info.date), readFile(cur, false), info.date);
        return true;
      },
      currentMatches: (rev) => {
        const old = w.wikiFN(id, rev);
        return existsSync(old) && readFile(old) === readFile(w.wikiFN(id));
      },
    });
  }

  exists(id: string, rev = 0): boolean {
    return existsSync(this.wiki.wikiFN(id, rev));
  }

  /** rawWiki(): current text, or the attic copy for rev */
  raw(id: string, rev = 0): string {
    return readFile(this.wiki.wikiFN(id, rev));
  }

  lastModified(id: string): number | false {
    return mtime(this.wiki.wikiFN(id));
  }

  /** PageFile::saveWikiText(). rev marks a revert to that revision. */
  save(id: string, text: string, summary: string, author: Author, opts: { minor?: boolean; revertFrom?: number } = {}): SaveResult | null {
    const w = this.wiki;
    text = cleanText(text);
    const file = w.wikiFN(id);
    const currentRevision = mtime(file);
    const current = this.raw(id);
    const currentSize = existsSync(file) ? fileSize(file) : 0;

    let type: string;
    let extra = '';
    if (opts.revertFrom) {
      type = CHANGE.REVERT;
      extra = String(opts.revertFrom);
    } else if (text.trim() === '') type = CHANGE.DELETE;
    else if (!existsSync(file)) type = CHANGE.CREATE;
    else type = opts.minor && Number(w.conf.useacl) && author.user ? CHANGE.MINOR : CHANGE.EDIT;

    if (text === current) return null;

    const log = this.changelog(id);
    if (mtime(file) === currentRevision) {
      const info = log.currentRevisionInfo();
      // The new revision must come after a just-persisted external entry. DokuWiki only
      // checks date == time(); an "unknown date" entry is last+1 and can be a second ahead.
      // File mtimes come from the kernel's coarse clock, which trails Date.now() by a few ms.
      if (info && info.date >= now()) sleep(Math.min((info.date + 1) * 1000 - Date.now() + 50, 2050));
    }

    let newRev: number;
    let sizeNew: number;
    if (type === CHANGE.DELETE) {
      if (!existsSync(file)) return null;
      if (summary.trim() === '') summary = LANG.deleted;
      touch(file, now());
      newRev = this.saveOldRevision(id) as number;
      unlink(file);
      sizeNew = 0;
      this.purgeMetadata(id);
      sweepDirs(w.paths.datadir, dirname(file));
      sweepDirs(w.paths.mediadir, dirname(w.mediaFN(id)));
    } else {
      saveFile(w.io, file, text);
      newRev = this.saveOldRevision(id) as number;
      sizeNew = fileSize(file);
    }
    const sizechange = sizeNew - currentSize;
    const entry = log.addLogEntry({
      date: newRev,
      ip: author.ip,
      type,
      id,
      user: author.user,
      sum: summary,
      extra,
      sizechange,
    });
    this.updateMetadata(id, entry, author);
    saveFile(w.io, `${w.paths.cachedir}/purgefile`, String(now()));
    this.onWrite?.(id, file, entry);
    return { rev: newRev, type, sizechange };
  }

  /** PageFile::saveOldRevision(): copy the current file into the attic under its mtime */
  saveOldRevision(id: string): number | '' {
    const file = this.wiki.wikiFN(id);
    const date = mtime(file);
    if (date === false) return '';
    const attic = this.wiki.wikiFN(id, date);
    saveFileAt(this.wiki.io, attic, this.raw(id), date);
    return date;
  }

  readMeta(id: string): PhpArray {
    const f = this.wiki.metaFN(id, '.meta');
    let meta: PhpValue = null;
    if (existsSync(f)) {
      try {
        meta = phpUnserialize(readFileSync(f));
      } catch {
        meta = null;
      }
    }
    if (!(meta instanceof PhpArray)) {
      meta = new PhpArray();
      meta.set('current', new PhpArray());
      meta.set('persistent', new PhpArray());
    }
    return meta;
  }

  saveMeta(id: string, meta: PhpArray) {
    saveFile(this.wiki.io, this.wiki.metaFN(id, '.meta'), phpSerializeBytes(meta));
  }

  /** p_set_metadata($id, $data, false, true) */
  setMetadata(id: string, data: PhpArray, persistent = true) {
    const meta = this.readMeta(id);
    const before = phpSerializeBytes(meta);
    const sub = (k: string) => {
      let v = meta.get(k);
      if (!(v instanceof PhpArray)) meta.set(k, (v = new PhpArray()));
      return v as PhpArray;
    };
    const targets = persistent ? [sub('current'), sub('persistent')] : [sub('current')];
    for (const [key, value] of data) {
      for (const t of targets) {
        if (key === 'relation' && value instanceof PhpArray) {
          let rel = t.get('relation');
          if (!(rel instanceof PhpArray)) t.set('relation', (rel = new PhpArray()));
          for (const [sk, sv] of value) {
            const old = (rel as PhpArray).get(sk);
            (rel as PhpArray).set(sk, old instanceof PhpArray ? arrayReplace(old, sv instanceof PhpArray ? sv : wrap(sv)) : sv);
          }
        } else if (key === 'description' || key === 'date' || key === 'contributor') {
          if (!(value instanceof PhpArray)) continue;
          const old = t.get(key);
          t.set(key, isEmpty(old) ? clone(value) : arrayReplace(old instanceof PhpArray ? old : wrap(old), value));
        } else t.set(key, value);
      }
    }
    if (!phpSerializeBytes(meta).equals(before)) this.saveMeta(id, meta);
  }

  /** p_purge_metadata() */
  purgeMetadata(id: string) {
    const meta = this.readMeta(id);
    const cur = meta.get('current');
    if (cur instanceof PhpArray) for (const k of cur.keys()) cur.set(k, meta.get(k) instanceof PhpArray ? new PhpArray() : '');
    this.saveMeta(id, meta);
  }

  /** PageFile::updateMetadata() */
  updateMetadata(id: string, entry: RevInfo, author: Author) {
    const { date, type, user } = entry;
    if (type === CHANGE.DELETE) return;
    let created: number | false = false;
    try {
      created = Math.floor(statSync(this.wiki.wikiFN(id)).ctimeMs / 1000);
    } catch {}
    const old = this.readMeta(id).get('persistent');
    const oldMeta = old instanceof PhpArray ? old : new PhpArray();
    const oldDate = oldMeta.get('date');
    const oldCreated = oldDate instanceof PhpArray ? oldDate.get('created') : undefined;
    const meta = new PhpArray();
    const dates = new PhpArray();
    if (type === CHANGE.CREATE && (isEmpty(oldCreated) || oldCreated === created)) {
      dates.set('created', created);
      meta.set('date', dates);
      if (user) {
        meta.set('creator', author.name);
        meta.set('user', user);
      }
    } else if ((type === CHANGE.CREATE || type === CHANGE.REVERT) && !isEmpty(oldCreated)) {
      dates.set('created', oldCreated as PhpValue);
      dates.set('modified', created);
      meta.set('date', dates);
      meta.set('creator', oldMeta.get('creator') ?? null);
      if (user) meta.set('contributor', new PhpArray([[user, author.name]]));
    } else if (type !== CHANGE.MINOR) {
      dates.set('modified', date);
      meta.set('date', dates);
      if (user) meta.set('contributor', new PhpArray([[user, author.name]]));
    }
    const lc = new PhpArray();
    lc.set('date', entry.date);
    lc.set('ip', entry.ip);
    lc.set('type', entry.type);
    lc.set('id', entry.id);
    lc.set('user', entry.user);
    lc.set('sum', entry.sum);
    lc.set('extra', entry.extra);
    lc.set('sizechange', entry.sizechange);
    lc.set('mode', 'page');
    meta.set('last_change', lc);
    this.setMetadata(id, meta);
  }
}

function isEmpty(v: PhpValue | undefined): boolean {
  return v === undefined || v === null || v === false || v === 0 || v === '' || v === '0' || (v instanceof PhpArray && v.size === 0);
}

function wrap(v: PhpValue | undefined): PhpArray {
  const a = new PhpArray();
  if (v !== undefined && v !== null) a.set(0, v);
  return a;
}

function clone(a: PhpArray): PhpArray {
  return new PhpArray(a);
}

/** array_replace() */
function arrayReplace(base: PhpArray, rep: PhpArray): PhpArray {
  const out = new PhpArray(base);
  for (const [k, v] of rep) out.set(k, v);
  return out;
}
