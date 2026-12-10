import { captchaField } from './account.ts';
import { formatTime } from './format.ts';
import { esc } from './html.ts';
import { icon } from './icons.ts';
import { crumbs, layout, notice } from './layout.ts';
import type { EditView, Shell } from './types.ts';
import { pageUrl } from './urls.ts';

// The form starts in source mode so it works without the editor bundle.
// editor.ts mounts ProseMirror into #editor, keeps textarea[name=wikitext] in sync,
// and dispatches `kudowiki:editor-ready` on document; shell.ts then reveals the mode
// switch and fires `kudowiki:editor-mode` (detail: {mode}) on the form before switching.
// Save is the first submit button so Enter in the summary field saves; CSS reverses the order.
export function edit(s: Shell, v: EditView): string {
  const base = s.baseUrl;
  const id = s.pageId;
  const canEdit = s.perm >= 2;
  const title = s.pageTitle || id;

  if (!canEdit) {
    const body = `<div class="doc edit-page">
<div class="doc-head">${crumbs(s) || '<span></span>'}<div class="doc-actions"><a class="btn btn-quiet" href="${pageUrl(base, id, { rev: v.rev })}">${icon('chevronLeft')}<span>Back to page</span></a></div></div>
<header class="view-head"><h1>Source of ${esc(title)}</h1><p class="view-sub">This page is read only for you. You can copy the source text.</p></header>
<textarea class="editor-source source-readonly" readonly aria-label="Page source">${esc(v.text)}</textarea>
</div>`;
    return layout(s, body);
  }

  const hidden = [
    ['sectok', s.csrf],
    ['id', id],
    ['rev', v.rev ?? ''],
    ['date', v.dateAtLoad],
    ['range', v.section ? `${v.section.start}-${v.section.end}` : ''],
  ]
    .filter(([, val]) => val !== '')
    .map(([k, val]) => `<input type="hidden" name="${k}" value="${esc(val)}">`)
    .join('');

  const notes: string[] = [];
  if (v.rev !== null) notes.push(notice('warn', 'You are editing an old revision. Saving it replaces the current version.'));

  const preview = v.preview
    ? `<section class="preview" aria-labelledby="preview-title">
<div class="preview-head"><h2 id="preview-title">Preview</h2><span>Not saved yet</span></div>
<div class="wiki preview-body">${v.preview}</div>
</section>`
    : '';

  const body = `<form class="doc edit-page" method="post" action="${pageUrl(base, id)}" data-editor-form data-mode="source">
${hidden}
<div class="doc-head">${crumbs(s) || '<span></span>'}
<div class="doc-actions lock-info" title="Other people cannot edit this page while you hold the lock">${icon('lock')}<span>Locked for you until ${formatTime(v.lockExpires)}</span></div>
</div>
<header class="edit-head">
<h1><span class="edit-verb">${v.section ? 'Editing a section of' : 'Editing'}</span> ${esc(title)}</h1>
<div class="seg" role="group" aria-label="Editor mode" data-editor-modes hidden>
<button type="button" class="seg-btn" data-editor-mode="visual" aria-pressed="false">${icon('type')}<span>Visual</span></button>
<button type="button" class="seg-btn" data-editor-mode="source" aria-pressed="true">${icon('code')}<span>Source</span></button>
</div>
</header>
${notes.join('')}
${preview}
<div class="editor-surface">
<div id="editor" class="editor-visual" data-doc="${esc(v.docJson)}"></div>
<textarea class="editor-source" name="wikitext" aria-label="Page source" spellcheck="true" autocapitalize="sentences">${esc(v.text)}</textarea>
</div>
${captchaField(s.captcha)}
<div class="edit-bar">
<div class="edit-bar-inner">
<input class="summary-input" type="text" name="summary" value="${esc(v.summary)}" placeholder="Describe your change" aria-label="Edit summary" maxlength="255">
<label class="check"><input type="checkbox" name="minor" value="1"><span>Minor edit</span></label>
<div class="edit-buttons">
<button type="submit" name="do" value="save" class="btn btn-primary" data-save title="Save (Ctrl+S)">Save</button>
<button type="submit" name="do" value="preview" class="btn">${icon('eye')}<span>Preview</span></button>
<button type="submit" name="do" value="cancel" class="btn btn-quiet" formnovalidate>Cancel</button>
</div>
</div>
</div>
</form>`;
  return layout(s, body, { scripts: ['editor.js'] });
}
