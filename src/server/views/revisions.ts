import { changeType, formatDateTime, sizeChange, timeTag } from './format.ts';
import { esc } from './html.ts';
import { icon } from './icons.ts';
import { crumbs, layout } from './layout.ts';
import type { RevisionRow, Shell } from './types.ts';
import { pageUrl } from './urls.ts';

// Diff between two revisions uses DokuWiki's repeated rev2[] parameter.
export function diffPairUrl(base: string, id: string, older: number, newer: number): string {
  return `${pageUrl(base, id)}?do=diff&rev2%5B%5D=${older}&rev2%5B%5D=${newer}`;
}

export function revisions(s: Shell, rows: RevisionRow[]): string {
  const base = s.baseUrl;
  const id = s.pageId;
  const title = s.pageTitle || id;

  const items = rows
    .map((r, i) => {
      const prev = rows[i + 1];
      const view = r.current ? pageUrl(base, id) : pageUrl(base, id, { rev: r.date });
      const when = formatDateTime(r.date);
      const changes = prev
        ? `<a class="icon-btn icon-btn-small" href="${diffPairUrl(base, id, prev.date, r.date)}" title="Show what changed in this revision" aria-label="Changes made ${esc(when)}">${icon('diff')}</a>`
        : '<span class="icon-btn icon-btn-small" aria-hidden="true"></span>';
      return `<li class="rev${r.current ? ' is-current' : ''}">
<label class="rev-pick"><input type="checkbox" name="rev2[]" value="${r.date}" aria-label="Select revision from ${esc(when)}"></label>
<div class="rev-main">
<div class="rev-top"><a class="rev-date" href="${view}">${timeTag(r.date)}</a>${r.current ? '<span class="badge badge-accent">Current</span>' : ''}${changeType(r.type)}</div>
<p class="rev-summary">${r.summary ? esc(r.summary) : '<span class="faint">No summary</span>'}</p>
</div>
<span class="rev-user" title="${esc(r.user)}">${esc(r.user)}</span>
${sizeChange(r.sizechange)}
${changes}
</li>`;
    })
    .join('\n');

  const body = `<div class="doc list-page">
<div class="doc-head">${crumbs(s) || '<span></span>'}<div class="doc-actions"><a class="btn btn-quiet" href="${pageUrl(base, id)}">${icon('chevronLeft')}<span>Back to page</span></a></div></div>
<header class="view-head">
<h1>History of ${esc(title)}</h1>
<p class="view-sub">${rows.length === 1 ? '1 revision' : `${rows.length} revisions`}</p>
</header>
${
  rows.length
    ? `<form class="revs-form" method="get" action="${pageUrl(base, id)}" data-compare-form>
<input type="hidden" name="do" value="diff">
<div class="list-bar"><span class="list-bar-hint" data-compare-hint>Select two revisions to compare them.</span><button class="btn btn-small" type="submit" data-compare>${icon('columns')}<span>Compare selected</span></button></div>
<ol class="revs">${items}</ol>
</form>`
    : '<p class="empty-note">This page has no saved revisions.</p>'
}
</div>`;
  return layout(s, body);
}
