import { esc } from './html.ts';
import { icon } from './icons.ts';
import { layout } from './layout.ts';
import type { SearchHit, Shell } from './types.ts';
import { pageUrl } from './urls.ts';

export function hitPath(id: string): string {
  const parts = id.split(':');
  parts.pop();
  return parts.join(' / ');
}

export function search(s: Shell, q: string, hits: SearchHit[]): string {
  const base = s.baseUrl;
  const query = q.trim();
  const results = hits
    .map(
      (h) => `<li class="hit">
<a class="hit-title" href="${pageUrl(base, h.id)}">${esc(h.title || h.id)}</a>
<span class="hit-path">${hitPath(h.id) ? esc(hitPath(h.id)) + ' / ' : ''}<span>${esc(h.id.split(':').pop())}</span></span>
${h.snippet ? `<p class="hit-snippet">${h.snippet}</p>` : ''}
</li>`,
    )
    .join('\n');

  let summary = '';
  if (query && hits.length) summary = `<p class="view-sub">${hits.length === 1 ? '1 page matches' : `${hits.length} pages match`} <q>${esc(query)}</q></p>`;

  const empty = query
    ? `<div class="empty-state small"><p class="empty-lead">No pages match <q>${esc(query)}</q>.</p><p>Check the spelling, try fewer words, or search for part of a word.</p></div>`
    : `<div class="empty-state small"><p class="empty-lead">Type a word or phrase to search all pages.</p><p>Press <kbd>/</kbd> anywhere to search without leaving the page.</p></div>`;

  const body = `<div class="doc list-page search-page">
<header class="view-head"><h1>Search</h1>${summary}</header>
<form class="search-form" method="get" action="${base}/" role="search">
<input type="hidden" name="do" value="search">
<label class="search-field">${icon('search')}<input type="search" name="q" value="${esc(q)}" placeholder="Search pages" aria-label="Search pages" autocomplete="off"${query ? '' : ' autofocus'}></label>
<button class="btn btn-primary" type="submit">Search</button>
</form>
${hits.length ? `<ol class="hits">${results}</ol>` : empty}
</div>`;
  return layout(s, body);
}
