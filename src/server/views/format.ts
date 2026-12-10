import { esc } from './html.ts';
import type { RevisionRow } from './types.ts';

const dateFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const longDayFmt = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

export function formatDate(ts: number): string {
  return dateFmt.format(ts * 1000);
}

export function formatTime(ts: number): string {
  return timeFmt.format(ts * 1000);
}

export function formatDateTime(ts: number): string {
  return `${formatDate(ts)}, ${formatTime(ts)}`;
}

export function isoTime(ts: number): string {
  return new Date(ts * 1000).toISOString();
}

export function timeTag(ts: number, text = formatDateTime(ts)): string {
  return `<time datetime="${isoTime(ts)}">${esc(text)}</time>`;
}

export function dayKey(ts: number): string {
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function dayLabel(ts: number, now = Date.now() / 1000): string {
  if (dayKey(ts) === dayKey(now)) return 'Today';
  if (dayKey(ts) === dayKey(now - 86400)) return 'Yesterday';
  return longDayFmt.format(ts * 1000);
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let n = bytes / 1024;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[u]}`;
}

export function sizeChange(delta: number): string {
  const cls = delta > 0 ? 'delta add' : delta < 0 ? 'delta del' : 'delta';
  const text = delta > 0 ? `+${delta.toLocaleString('en-US')}` : delta < 0 ? `−${(-delta).toLocaleString('en-US')}` : '0';
  const label = delta === 0 ? 'No size change' : `${Math.abs(delta)} bytes ${delta > 0 ? 'added' : 'removed'}`;
  return `<span class="${cls}" title="${label}">${text}</span>`;
}

const TYPE_LABEL: Record<RevisionRow['type'], string> = { C: 'Created', E: 'Edited', e: 'Minor edit', D: 'Deleted', R: 'Reverted' };

// Edited is the common case and gets no badge.
export function changeType(type: RevisionRow['type']): string {
  if (type === 'E') return '';
  return `<span class="badge type-${type === 'e' ? 'minor' : type}">${TYPE_LABEL[type]}</span>`;
}
