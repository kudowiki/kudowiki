import { timeTag } from './format.ts';
import { esc, when } from './html.ts';
import { icon } from './icons.ts';
import { crumbs, layout, notice } from './layout.ts';
import type { PageView, Shell } from './types.ts';
import { actionUrl, leafOf, pageUrl } from './urls.ts';

function tocList(toc: PageView['toc']): string {
  const min = Math.min(...toc.map((t) => t.level));
  return `<ol>${toc
    .map((t) => `<li class="toc-l${Math.min(t.level - min + 1, 4)}"><a href="#${esc(t.id)}">${esc(t.title)}</a></li>`)
    .join('')}</ol>`;
}

function actions(s: Shell, p: PageView): string {
  const base = s.baseUrl;
  const id = s.pageId;
  const canEdit = s.perm >= 2;
  const out: string[] = [];
  if (p.exists) {
    out.push(`<a class="btn btn-quiet" href="${actionUrl(base, 'revisions', {}, id)}">${icon('history')}<span>History</span></a>`);
    if (s.canMove && p.rev === null) out.push(`<a class="btn btn-quiet" href="${actionUrl(base, 'move', {}, id)}" title="Move or rename this page">${icon('move')}<span>Move</span></a>`);
    if (canEdit) {
      out.push(`<a class="btn" href="${actionUrl(base, 'edit', { rev: p.rev }, id)}" accesskey="e">${icon('pencil')}<span>Edit</span></a>`);
    } else {
      out.push(`<a class="btn btn-quiet" href="${actionUrl(base, 'edit', { rev: p.rev }, id)}">${icon('code')}<span>Source</span></a>`);
    }
  }
  return out.join('');
}

function missing(s: Shell): string {
  const base = s.baseUrl;
  const canCreate = s.perm >= 4;
  const leaf = leafOf(s.pageId);
  const next = canCreate
    ? `<a class="btn btn-primary" href="${actionUrl(base, 'edit', {}, s.pageId)}">${icon('plus')}<span>Create this page</span></a>`
    : s.user
      ? '<p class="empty-note">You do not have permission to create it.</p>'
      : `<a class="btn" href="${actionUrl(base, 'login', {}, s.pageId)}">${icon('logIn')}<span>Log in to create it</span></a>`;
  return `<section class="empty-state">
<h1 class="empty-title">${esc(s.pageTitle || leaf)}</h1>
<p>There is no page at <code>${esc(s.pageId)}</code> yet.</p>
<div class="empty-actions">${next}<a class="btn btn-quiet" href="${actionUrl(base, 'search', { q: leaf.replace(/[_-]/g, ' ') })}">${icon('search')}<span>Search for similar pages</span></a></div>
</section>`;
}

export function page(s: Shell, p: PageView): string {
  const base = s.baseUrl;
  const id = s.pageId;
  const notes: string[] = [];
  if (p.rev !== null) {
    notes.push(
      notice(
        'info',
        `You are viewing an old revision from ${timeTag(p.rev)}.`,
        `<a class="btn btn-small" href="${pageUrl(base, id)}">View current version</a><a class="btn btn-small btn-quiet" href="${actionUrl(base, 'diff', { rev: p.rev }, id)}">Show changes</a>`,
      ),
    );
  }
  if (p.lockedBy) notes.push(notice('warn', `${esc(p.lockedBy)} is editing this page right now.`));

  // A lone top-level entry is the page title, which is already on screen.
  const toc = p.toc.filter((t) => t.level === 1).length === 1 && p.toc[0]?.level === 1 ? p.toc.slice(1) : p.toc;
  const hasToc = p.exists && toc.length > 1;
  const head = `<div class="doc-head">${crumbs(s) || '<span></span>'}<div class="doc-actions">${actions(s, p)}</div></div>`;

  if (!p.exists) {
    return layout(s, `<div class="doc">${head}${notes.join('')}${missing(s)}</div>`);
  }

  // Edit info sits right under the page title, which is the first heading of the content.
  const meta = p.lastModified
    ? `<p class="doc-meta">${icon('clock')}<span>Edited ${timeTag(p.lastModified)}${when(p.lastEditor, () => ` by <span class="doc-editor">${esc(p.lastEditor)}</span>`)}</span></p>`
    : '';
  const title = /^\s*<h1[\s\S]*?<\/h1>/.exec(p.html);
  const html = title ? title[0] + meta + p.html.slice(title[0].length) : meta + p.html;

  const body = `<div class="doc${hasToc ? ' has-toc' : ''}">
${head}
${when(notes.length, `<div class="doc-notes">${notes.join('')}</div>`)}
<div class="doc-grid">
<div class="doc-main">
${when(hasToc, () => `<details class="toc-inline"><summary>${icon('list')}On this page</summary><nav aria-label="On this page">${tocList(toc)}</nav></details>`)}
<article class="wiki" id="content"${p.rev !== null ? ` data-rev="${p.rev}"` : ''}>
${html}
</article>
</div>
${when(hasToc, () => `<aside class="toc-rail"><nav class="toc" aria-labelledby="toc-title"><p class="toc-title" id="toc-title">On this page</p>${tocList(toc)}<a class="toc-top" href="#main">Back to top</a></nav></aside>`)}
</div>
</div>`;
  return layout(s, body);
}
