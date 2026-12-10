import { formatDate, formatSize } from './format.ts';
import { esc } from './html.ts';
import { icon } from './icons.ts';
import { layout } from './layout.ts';
import type { MediaItem, MediaView, Shell } from './types.ts';
import { actionUrl, leafOf, mediaUrl } from './urls.ts';

function tile(base: string, m: MediaItem): string {
  const href = mediaUrl(base, m.id);
  const ext = (m.name.includes('.') ? m.name.slice(m.name.lastIndexOf('.') + 1) : m.mime.split('/').pop() || 'file').slice(0, 5);
  const preview = m.isImage
    ? `<img src="${mediaUrl(base, m.id, { w: 480, tok: m.thumbTok })}" alt="" loading="lazy" decoding="async"${m.width && m.height ? ` width="${m.width}" height="${m.height}"` : ''}>`
    : `<span class="tile-ext">${esc(ext.toUpperCase())}</span>`;
  const meta = [m.width && m.height ? `${m.width} × ${m.height}` : '', formatSize(m.size)].filter(Boolean).join(', ');
  return `<li class="tile">
<a class="tile-media${m.isImage ? ' is-image' : ''}" href="${href}" target="_blank" rel="noopener" tabindex="-1" aria-hidden="true">${preview}</a>
<div class="tile-info">
<a class="tile-name" href="${href}" target="_blank" rel="noopener" title="${esc(m.id)}">${esc(m.name)}</a>
<span class="tile-meta">${esc(meta)}</span>
<span class="tile-meta"><time datetime="${new Date(m.mtime * 1000).toISOString()}">${formatDate(m.mtime)}</time></span>
</div>
<button type="button" class="icon-btn icon-btn-small tile-copy" data-copy="{{:${esc(m.id)}|}}" title="Copy embed code" aria-label="Copy embed code for ${esc(m.name)}">${icon('copy')}</button>
</li>`;
}

export function media(s: Shell, v: MediaView): string {
  const base = s.baseUrl;
  const canUpload = s.perm >= 8;
  const parts = v.ns ? v.ns.split(':') : [];
  // Absolute namespace path (":team:40c3"); the leading colon links to the root.
  const trail = parts.length
    ? `<nav class="path" aria-label="Media namespace"><ol><li><a href="${actionUrl(base, 'media')}" title="All media files" class="path-root">:</a></li>${parts
        .map((p, i) =>
          i === parts.length - 1
            ? `<li aria-current="page"><span class="path-leaf">${esc(p)}</span></li>`
            : `<li><a href="${actionUrl(base, 'media', { ns: parts.slice(0, i + 1).join(':') })}">${esc(p)}</a><span class="path-sep">:</span></li>`,
        )
        .join('')}</ol></nav>`
    : '<span></span>';

  const folders = v.namespaces.length
    ? `<ul class="folders">${v.namespaces.map((n) => `<li><a class="folder" href="${actionUrl(base, 'media', { ns: n })}">${icon('folder')}<span>${esc(leafOf(n))}</span></a></li>`).join('')}</ul>`
    : '';

  const upload = canUpload
    ? `<details class="upload">
<summary class="btn btn-primary">${icon('upload')}<span>Upload</span></summary>
<form class="upload-form" method="post" enctype="multipart/form-data" action="${actionUrl(base, 'media', { ns: v.ns })}">
<input type="hidden" name="sectok" value="${esc(s.csrf)}">
<input type="hidden" name="ns" value="${esc(v.ns)}">
<label class="field"><span>File</span><input type="file" name="upload" required></label>
<label class="field"><span>Save as <small>(optional)</small></span><input type="text" name="mediaid" placeholder="Keep the original name"></label>
<label class="check"><input type="checkbox" name="ow" value="1"><span>Replace an existing file with the same name</span></label>
<div class="form-actions"><button class="btn btn-primary" type="submit">Upload to ${esc(v.ns || 'root')}</button></div>
</form>
</details>`
    : '';

  const body = `<div class="doc list-page media-page">
<div class="doc-head">${trail}<div class="doc-actions">${upload}</div></div>
<header class="view-head"><h1>${v.ns ? esc(leafOf(v.ns)) : 'Media files'}</h1><p class="view-sub">${v.items.length === 1 ? '1 file' : `${v.items.length} files`}${v.namespaces.length ? `, ${v.namespaces.length} ${v.namespaces.length === 1 ? 'folder' : 'folders'}` : ''}</p></header>
${folders}
${
  v.items.length
    ? `<ul class="tiles">${v.items.map((m) => tile(base, m)).join('')}</ul>`
    : `<div class="empty-state small"><p class="empty-lead">No files in this namespace.</p>${canUpload ? '<p>Use Upload to add one.</p>' : ''}</div>`
}
</div>`;
  return layout(s, body);
}
