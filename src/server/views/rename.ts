import { esc } from './html.ts';
import { icon } from './icons.ts';
import { crumbs, layout, notice } from './layout.ts';
import type { RenameView, Shell } from './types.ts';
import { pageUrl } from './urls.ts';

export function rename(s: Shell, v: RenameView): string {
  const base = s.baseUrl;
  const id = s.pageId;
  const title = s.pageTitle || id;
  const n = v.backlinks.length;

  const backlinks = n
    ? `<section class="move-links" aria-labelledby="move-links-title">
<h2 id="move-links-title">${n === 1 ? '1 page links here' : `${n} pages link here`}</h2>
<p class="view-sub">Links on these pages are updated to the new name automatically.</p>
<ul class="move-list">${v.backlinks.map((b) => `<li><a href="${pageUrl(base, b)}">${esc(b)}</a></li>`).join('')}</ul>
</section>`
    : '<p class="move-note">No other pages link here, so nothing else needs updating.</p>';

  const body = `<div class="doc list-page move-page">
<div class="doc-head">${crumbs(s) || '<span></span>'}<div class="doc-actions"><a class="btn btn-quiet" href="${pageUrl(base, id)}">${icon('chevronLeft')}<span>Back to page</span></a></div></div>
<header class="view-head"><h1>Move ${esc(title)}</h1><p class="view-sub">Give the page a new name or move it to another namespace. Links to it are rewritten automatically and its history moves with it.</p></header>
${v.error ? notice('error', esc(v.error)) : ''}
<form class="move-form" method="post" action="${pageUrl(base, id)}">
<input type="hidden" name="do" value="move">
<input type="hidden" name="sectok" value="${esc(s.csrf)}">
<label class="field"><span>New page ID</span><input type="text" name="newid" value="${esc(v.newId)}" required autocomplete="off" autocapitalize="none" spellcheck="false" autofocus aria-describedby="move-hint"></label>
<p class="field-hint" id="move-hint">Use colons to separate namespaces. The current ID is <code>${esc(id)}</code>.</p>
<div class="form-actions"><a class="btn btn-quiet" href="${pageUrl(base, id)}">Cancel</a><button class="btn btn-primary" type="submit">${icon('move')}<span>Move page</span></button></div>
</form>
${backlinks}
</div>`;
  return layout(s, body);
}
