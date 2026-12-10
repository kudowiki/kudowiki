// Page and media changelogs (meta/<id>.changes, media_meta/<id>.changes and
// the global _dokuwiki.changes / _media.changes), ported from
// inc/ChangeLog/ChangeLog.php including external edit detection.

import { appendFileSync, chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { saveFile, ioLock, ioUnlock, mkdirP, mtime, contentSize, touch, type IoContext } from './io.ts';

export const CHANGE = { CREATE: 'C', EDIT: 'E', MINOR: 'e', DELETE: 'D', REVERT: 'R' } as const;

export interface RevInfo {
  date: number;
  ip: string;
  type: string;
  id: string;
  user: string;
  sum: string;
  extra: string;
  sizechange: number | null;
  mode?: 'page' | 'media';
  /** set for synthesized external edits: the file mtime, or false if unknown */
  timestamp?: number | false;
}

export const LANG = {
  deleted: 'removed',
  created: 'created',
  restored: 'old revision restored (%s)',
  external_edit: 'external edit',
  unknowndate: 'Unknown date',
};

export function parseLogLine(line: string): RevInfo | null {
  const parts = line.replace(/\n$/, '').split('\t');
  // sexplode with limit 8: the last field keeps any further tabs
  const info = [...parts.slice(0, 7), parts.slice(7).join('\t')];
  while (info.length < 8) info.push('');
  if (!info[3]) return null;
  return {
    date: parseInt(info[0], 10) || 0,
    ip: info[1] ?? '',
    type: info[2] ?? '',
    id: info[3],
    user: info[4] ?? '',
    sum: info[5] ?? '',
    extra: info[6] ?? '',
    sizechange: parts.length > 7 && info[7] !== '' ? parseInt(info[7], 10) : null,
  };
}

export function buildLogLine(info: RevInfo): string {
  const strip = (s: string) => String(s ?? '').replace(/[\t\n]/g, '');
  const sum = Array.from(strip(info.sum)).slice(0, 255).join('');
  const size = info.sizechange == null ? '' : String(info.sizechange);
  return [info.date, info.ip, strip(info.type), info.id, info.user, sum, strip(info.extra), size].join('\t') + '\n';
}

export interface ChangeLogBackend {
  mode: 'page' | 'media';
  io: IoContext;
  /** current file (rev 0) or attic file for rev */
  filename(rev?: number): string;
  changelogFile: string;
  globalFile: string;
  saveExternalAttic(info: RevInfo): boolean;
  currentMatches(rev: number): boolean;
}

export class ChangeLog {
  id: string;
  b: ChangeLogBackend;
  private cache: { key: string; entries: RevInfo[]; byDate: Map<number, RevInfo> } | null = null;
  private current: number | false | undefined;

  constructor(id: string, backend: ChangeLogBackend) {
    this.id = id;
    this.b = backend;
  }

  private load() {
    const f = this.b.changelogFile;
    let key = 'none';
    if (existsSync(f)) {
      const st = statSync(f);
      key = `${st.mtimeMs}:${st.size}`;
    }
    if (this.cache?.key === key) return this.cache;
    const entries: RevInfo[] = [];
    const byDate = new Map<number, RevInfo>();
    if (key !== 'none') {
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (!line) continue;
        const info = parseLogLine(line);
        if (!info) continue;
        info.mode = this.b.mode;
        entries.push(info);
        byDate.set(info.date, info);
      }
    }
    this.cache = { key, entries, byDate };
    return this.cache;
  }

  hasRevisions() {
    return existsSync(this.b.changelogFile);
  }

  /** Date of the last changelog entry, or false. */
  lastRevision(): number | false {
    const e = this.load().entries;
    return e.length ? e[e.length - 1].date : false;
  }

  getRevisionInfo(rev: number, withCurrent = true): RevInfo | false {
    if (withCurrent && rev === this.current) {
      // synthesized current revision may not be in the file
    }
    const hit = this.load().byDate.get(rev);
    if (hit) return hit;
    if (withCurrent) {
      const cur = this.currentRevisionInfo();
      if (cur && cur.date === rev) return cur;
    }
    return false;
  }

  /** All revisions, newest first, including a synthesized external edit. */
  allRevisions(): RevInfo[] {
    const cur = this.currentRevisionInfo();
    const seen = new Set<number>();
    const out: RevInfo[] = [];
    const entries = this.load().entries;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (seen.has(e.date)) continue;
      seen.add(e.date);
      out.push(e);
    }
    if (cur && !seen.has(cur.date)) out.unshift(cur);
    return out;
  }

  /**
   * getRevisions(): revision dates newest first. first = -1 includes the
   * current revision, otherwise it is skipped when the file exists.
   */
  getRevisions(first: number, num: number): number[] {
    let all = this.allRevisions().map((r) => r.date);
    const cur = this.currentRevisionInfo();
    if (first >= 0 && cur && cur.type !== CHANGE.DELETE && all[0] === cur.date && existsSync(this.b.filename())) {
      all = all.slice(1);
    } else if (first < 0) first = 0;
    return all.slice(first, first + num);
  }

  /** getCurrentRevisionInfo(): detects and records external edits. */
  currentRevisionInfo(): RevInfo | false {
    if (this.current !== undefined) {
      return this.current === false ? false : (this.load().byDate.get(this.current) ?? this.synthesized ?? false);
    }
    const filename = this.b.filename();
    const fileRev = mtime(filename);
    const recorded = this.lastRevision();
    if (fileRev === recorded) {
      this.current = recorded;
      return recorded === false ? false : this.load().byDate.get(recorded)!;
    }
    let info: RevInfo | null;
    if (fileRev === false) info = this.syntheticDeletion(recorded as number);
    else if (recorded === false || this.load().byDate.get(recorded)?.type === CHANGE.DELETE) {
      info = this.syntheticCreate(filename, fileRev, recorded);
    } else info = this.syntheticEdit(filename, fileRev, recorded);
    if (info === null) {
      this.current = recorded;
      return recorded === false ? false : this.load().byDate.get(recorded)!;
    }
    this.persist(info);
    this.current = info.date;
    this.synthesized = info;
    return this.load().byDate.get(info.date) ?? info;
  }

  private synthesized: RevInfo | null = null;

  private now() {
    return Math.floor(Date.now() / 1000);
  }

  private lastSize(rev: number) {
    return contentSize(this.b.filename(rev));
  }

  private syntheticDeletion(recorded: number): RevInfo | null {
    if (this.load().byDate.get(recorded)?.type === CHANGE.DELETE) return null;
    return {
      date: Math.max(recorded + 1, this.now() - 1), ip: '127.0.0.1', type: CHANGE.DELETE, id: this.id, user: '',
      sum: `${LANG.deleted} - ${LANG.external_edit} (${LANG.unknowndate})`, extra: '',
      sizechange: -this.lastSize(recorded), timestamp: false, mode: this.b.mode,
    };
  }

  private syntheticEdit(filename: string, fileRev: number, recorded: number): RevInfo | null {
    if (this.b.currentMatches(recorded)) {
      touch(filename, recorded);
      return null;
    }
    const known = fileRev > recorded;
    return {
      date: known ? fileRev : recorded + 1, ip: '127.0.0.1', type: CHANGE.EDIT, id: this.id, user: '',
      sum: known ? LANG.external_edit : `${LANG.external_edit} (${LANG.unknowndate})`, extra: '',
      sizechange: contentSize(filename) - this.lastSize(recorded), timestamp: known ? fileRev : false, mode: this.b.mode,
    };
  }

  private syntheticCreate(filename: string, fileRev: number, recorded: number | false): RevInfo {
    const byFile = recorded === false || fileRev > recorded;
    return {
      date: byFile ? fileRev : (recorded as number) + 1, ip: '127.0.0.1', type: CHANGE.CREATE, id: this.id, user: '',
      sum: `${LANG.created} - ${LANG.external_edit}` + (byFile ? '' : ` (${LANG.unknowndate})`), extra: '',
      sizechange: contentSize(filename), timestamp: byFile ? fileRev : false, mode: this.b.mode,
    };
  }

  private persist(info: RevInfo): boolean {
    const log = this.b.changelogFile;
    ioLock(this.b.io, log);
    try {
      this.cache = null;
      const last = this.lastRevision();
      if (last !== false && last >= info.date) return false;
      if (info.type !== CHANGE.DELETE) {
        const file = this.b.filename();
        if (!info.timestamp && existsSync(file)) touch(file, info.date);
        if (!this.b.saveExternalAttic(info)) return false;
      }
      this.write(info, true);
      return true;
    } catch {
      return false;
    } finally {
      ioUnlock(this.b.io, log);
    }
  }

  private write(info: RevInfo, external: boolean) {
    const line = buildLogLine(info);
    // The caller holds io_lock() on the local changelog, so append without re-locking.
    const local = this.b.changelogFile;
    mkdirP(this.b.io, dirname(local));
    const existed = existsSync(local);
    appendFileSync(local, line);
    if (!existed) chmodSync(local, this.b.io.fmode);
    const g = this.b.globalFile;
    if (external) {
      const gm = mtime(g);
      if (gm !== false && info.date < gm) {
        this.cache = null;
        return;
      }
    }
    saveFile(this.b.io, g, line, true);
    this.cache = null;
  }

  addLogEntry(info: RevInfo): RevInfo {
    const log = this.b.changelogFile;
    ioLock(this.b.io, log);
    try {
      this.write(info, false);
    } finally {
      ioUnlock(this.b.io, log);
    }
    this.current = info.date;
    this.synthesized = null;
    return { ...info, mode: this.b.mode };
  }

  /** Forget cached current-revision state (after writes by others). */
  reset() {
    this.cache = null;
    this.current = undefined;
    this.synthesized = null;
  }
}

/** Read the global changelog (recent changes), newest first. */
export function readGlobalChanges(file: string, limit = Infinity, since = 0): RevInfo[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split('\n');
  const out: RevInfo[] = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    if (!lines[i]) continue;
    const info = parseLogLine(lines[i]);
    if (!info) continue;
    if (info.date < since) break;
    out.push(info);
  }
  return out;
}
