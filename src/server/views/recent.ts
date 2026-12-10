import { changeType, dayKey, dayLabel, formatTime, sizeChange } from './format.ts';
import { esc } from './html.ts';
import { icon } from './icons.ts';
import { layout } from './layout.ts';
import type { RecentRow, Shell } from './types.ts';
import { actionUrl, mediaUrl, pageUrl } from './urls.ts';

export type RecentFilter = 'both' | 'pages' | 'media';

export function recent(s: Shell, rows: RecentRow[], filter: RecentFilter = 'both'): string {
  const base = s.baseUrl;
  const groups: { label: string; rows: RecentRow[] }[] = [];
  let last = '';
  for (const r of rows) {
    const k = dayKey(r.date);
    if (k !== last) {
      groups.push({ label: dayLabel(r.date), rows: [] });
      last = k;
    }
    groups[groups.length - 1].rows.push(r);
  }

  const row = (r: RecentRow) => {
    const href = r.media ? mediaUrl(base, r.id) : pageUrl(base, r.id);
    const ns = r.id.includes(':') ? r.id.slice(0, r.id.lastIndexOf(':')).replaceAll(':', ' / ') : '';
    const diffLink =
      r.type === 'C' || r.type === 'D'
        ? '<span class="icon-btn icon-btn-small" aria-hidden="true"></span>'
        : `<a class="icon-btn icon-btn-small" href="${pageUrl(base, r.id, { do: 'diff' })}" title="Show the latest changes" aria-label="Changes to ${esc(r.title)}">${icon('diff')}</a>`;
    const links = r.media
      ? ''
      : `${diffLink}<a class="icon-btn icon-btn-small" href="${pageUrl(base, r.id, { do: 'revisions' })}" title="Page history" aria-label="History of ${esc(r.title)}">${icon('history')}</a>`;
    return `<li class="change">
<time class="change-time" datetime="${new Date(r.date * 1000).toISOString()}">${formatTime(r.date)}</time>
<div class="change-main">
<div class="change-top">${r.media ? icon('image', 'icon change-kind') : ''}<a class="change-title" href="${href}">${esc(r.title || r.id)}</a>${ns ? `<span class="change-ns">${esc(ns)}</span>` : ''}${changeType(r.type)}</div>
${r.summary ? `<p class="change-summary">${esc(r.summary)}</p>` : ''}
</div>
<span class="change-user" title="${esc(r.user)}">${esc(r.user)}</span>
${sizeChange(r.sizechange)}
<span class="change-links">${links}</span>
</li>`;
  };

  const tab = (f: RecentFilter, label: string) =>
    `<a class="seg-btn" href="${actionUrl(base, 'recent', { show_changes: f === 'both' ? null : f })}" aria-pressed="${filter === f}">${label}</a>`;

  const body = `<div class="doc list-page recent-page">
<header class="view-head view-head-row">
<div><h1>Recent changes</h1><p class="view-sub">Latest edits across the wiki.</p></div>
<div class="seg" role="group" aria-label="Show">${tab('both', 'All')}${tab('pages', 'Pages')}${tab('media', 'Media')}</div>
</header>
${
  groups.length
    ? groups.map((g) => `<section class="day"><h2 class="day-label">${esc(g.label)}</h2><ol class="changes">${g.rows.map(row).join('')}</ol></section>`).join('\n')
    : '<div class="empty-state small"><p class="empty-lead">Nothing has changed recently.</p></div>'
}
</div>`;
  return layout(s, body);
}
