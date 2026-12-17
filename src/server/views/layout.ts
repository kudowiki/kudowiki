import { cls, esc, when } from './html.ts';
import { icon, logoMark, type IconName } from './icons.ts';
import type { Shell, TreeNode } from './types.ts';
import { ACCENTS, THEMES, type Accent, type Theme } from '../prefs.ts';
import { actionUrl, assetUrl, nsUrl, pageUrl } from './urls.ts';

// Browser-stored theme for visitors and for users without saved account preferences, applied before paint.
const THEME_SCRIPT =
  "try{var r=document.documentElement;if(!r.hasAttribute('data-prefs')){var t=localStorage.getItem('kudowiki-theme'),a=localStorage.getItem('kudowiki-accent');if(t==='dark'||t==='light')r.dataset.theme=t;if(/^(green|orange|teal|violet)$/.test(a||''))r.dataset.accent=a}}catch(e){}";

const ACCENT_LABELS: Record<Accent, string> = { yellow: 'Yellow', green: 'Green', orange: 'Orange', teal: 'Teal', violet: 'Violet' };
const THEME_LABELS: Record<Theme, string> = { system: 'System', light: 'Light', dark: 'Dark' };

function prefAttrs(s: Shell): string {
  if (!s.prefs) return '';
  const { theme, accent } = s.prefs;
  return ` data-prefs="user"${theme !== 'system' ? ` data-theme="${theme}"` : ''}${accent !== 'yellow' ? ` data-accent="${accent}"` : ''}`;
}

function themeMenu(s: Shell): string {
  const p = s.prefs ?? { theme: 'system', accent: 'yellow' };
  const modes = THEMES.map((t) => `<label class="mode"><input type="radio" name="theme" value="${t}"${t === p.theme ? ' checked' : ''}><span>${THEME_LABELS[t]}</span></label>`).join('');
  const bands = ACCENTS.map((a) => `<label class="swatch swatch-${a}" title="${ACCENT_LABELS[a]}"><input type="radio" name="accent" value="${a}"${a === p.accent ? ' checked' : ''}><span class="visually-hidden">${ACCENT_LABELS[a]}</span></label>`).join('');
  return `<details class="theme-menu">
<summary class="icon-btn theme-toggle" aria-label="Appearance">${icon('moon', 'icon i-moon')}${icon('sun', 'icon i-sun')}</summary>
<div class="menu theme-panel">
<form data-theme-form>
<fieldset><legend>Appearance</legend><div class="modes">${modes}</div></fieldset>
<fieldset><legend>Band</legend><div class="swatches">${bands}</div></fieldset>
<p class="theme-note">${s.user ? 'Saved to your account.' : 'Saved in this browser.'}</p>
</form>
</div>
</details>`;
}

const MESSAGE_ICON: Record<Shell['messages'][number]['level'], IconName> = { info: 'info', success: 'check', error: 'alert' };

export function notice(level: 'info' | 'success' | 'error' | 'warn', body: string, actions = ''): string {
  const ic: IconName = level === 'warn' ? 'alert' : MESSAGE_ICON[level];
  return `<div class="notice notice-${level}" role="${level === 'error' ? 'alert' : 'status'}">${icon(ic)}<div class="notice-body">${body}</div>${when(actions, `<div class="notice-actions">${actions}</div>`)}</div>`;
}

function speculationRules(base: string): string {
  const rules = {
    prefetch: [
      {
        where: {
          and: [
            { href_matches: `${base}/*` },
            { not: { selector_matches: "[href*='?'], [href*='/_'], [rel~='nofollow'], [download]" } },
          ],
        },
        eagerness: 'moderate',
      },
    ],
  };
  return `<script type="speculationrules">${JSON.stringify(rules).replace(/</g, '\\u003c')}</script>`;
}

function isCurrentNs(node: TreeNode, pageId: string): boolean {
  const leaf = node.id.slice(node.id.lastIndexOf(':') + 1);
  return pageId === node.id || pageId === `${node.id}:start` || pageId === `${node.id}:${leaf}`;
}

export function renderTree(nodes: TreeNode[], base: string, pageId: string, depth = 0): string {
  const items = nodes
    .map((node) => {
      const n = node.title ? node : { ...node, title: node.id.slice(node.id.lastIndexOf(':') + 1) };
      if (n.kind === 'page') {
        const current = n.id === pageId;
        return `<li class="t-page"><a class="t-link" href="${pageUrl(base, n.id)}" title="${esc(n.id)}"${current ? ' aria-current="page"' : ''}>${esc(n.title)}</a></li>`;
      }
      const open = Array.isArray(n.children);
      const current = isCurrentNs(n, pageId);
      return `<li class="t-ns" data-ns="${esc(n.id)}">
<div class="t-row"><button type="button" class="t-toggle" aria-expanded="${open}" aria-label="${open ? 'Collapse' : 'Expand'} ${esc(n.title)}">${icon('chevronRight')}</button><a class="t-link" href="${nsUrl(base, n.id)}" title="${esc(n.id)}"${current ? ' aria-current="page"' : ''}>${esc(n.title)}</a></div>
${open ? renderTree(n.children!, base, pageId, depth + 1) : ''}</li>`;
    })
    .join('\n');
  return `<ul class="${depth === 0 ? 'tree' : 'tree-sub'}">${items}</ul>`;
}

function navItem(href: string, ic: IconName, label: string, current: boolean): string {
  return `<a class="nav-item" href="${href}"${current ? ' aria-current="page"' : ''}>${icon(ic)}<span>${label}</span></a>`;
}

function userArea(s: Shell): string {
  const here = s.pageId;
  if (!s.user) {
    if (s.action === 'login') return '';
    return `<a class="btn btn-quiet login-link" href="${actionUrl(s.baseUrl, 'login', {}, here)}">${icon('logIn')}<span>Log in</span></a>`;
  }
  const initial = (s.user.name || s.user.login).trim().charAt(0).toUpperCase();
  return `<details class="user-menu">
<summary class="icon-btn avatar-btn" aria-label="Account: ${esc(s.user.name)}"><span class="avatar" aria-hidden="true">${esc(initial)}</span></summary>
<div class="menu" role="menu">
<div class="menu-head"><span class="avatar" aria-hidden="true">${esc(initial)}</span><span><strong>${esc(s.user.name)}</strong><small>${esc(s.user.login)}</small></span></div>
${s.account?.profile ? `<a role="menuitem" class="menu-item" href="${actionUrl(s.baseUrl, 'profile', {}, here)}">${icon('user')}Update profile</a>` : ''}
<a role="menuitem" class="menu-item" href="${actionUrl(s.baseUrl, 'logout', { sectok: s.csrf }, here)}">${icon('logOut')}Log out</a>
</div>
</details>`;
}

function palette(base: string): string {
  return `<dialog class="palette" id="palette" aria-label="Search pages">
<form class="palette-form" method="get" action="${base}/" role="search">
<input type="hidden" name="do" value="search">
${icon('search', 'icon palette-glass')}
<input class="palette-input" id="palette-input" name="q" type="search" placeholder="Search pages" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="false" aria-controls="palette-results" aria-autocomplete="list">
<button type="button" class="kbd-btn" data-palette-close aria-label="Close search"><kbd>Esc</kbd></button>
</form>
<div class="palette-body">
<p class="palette-heading" id="palette-heading" hidden></p>
<ul class="palette-results" id="palette-results" role="listbox" aria-labelledby="palette-heading"></ul>
<p class="palette-empty" id="palette-empty" hidden></p>
</div>
<footer class="palette-foot">
<span><kbd aria-label="Up">${icon('arrowUp', 'icon kbd-icon')}</kbd><kbd aria-label="Down">${icon('arrowDown', 'icon kbd-icon')}</kbd> to move</span>
<span><kbd aria-label="Enter">${icon('cornerDownLeft', 'icon kbd-icon')}</kbd> to open</span>
<span class="palette-all"><kbd>Shift</kbd><kbd aria-label="Enter">${icon('cornerDownLeft', 'icon kbd-icon')}</kbd> for all results</span>
</footer>
</dialog>`;
}

export function layout(s: Shell, body: string, opts: { scripts?: string[] } = {}): string {
  const base = s.baseUrl;
  const title = s.pageTitle ? `${s.pageTitle} - ${s.wikiTitle}` : s.wikiTitle;
  const canEdit = s.perm >= 2;
  const messages = s.messages.map((m) => notice(m.level, esc(m.text))).join('');
  const bodyAttrs = [
    `class="${cls('action-' + s.action.replace(/[^a-z0-9-]/gi, ''), s.user && 'signed-in')}"`,
    `data-base="${esc(base)}"`,
    `data-page="${esc(s.pageId)}"`,
    `data-title="${esc(s.pageTitle)}"`,
    `data-action="${esc(s.action)}"`,
    canEdit ? 'data-can-edit' : '',
    s.user ? `data-csrf="${esc(s.csrf)}"` : '',
  ].filter(Boolean);

  return `<!doctype html>
<html lang="en" data-base="${esc(base)}"${prefAttrs(s)}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#fff200">
<script>${THEME_SCRIPT}</script>
<link rel="preload" href="${base}/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${assetUrl(base, 'app.css')}">
<script src="${assetUrl(base, 'shell.js')}" defer></script>
${(opts.scripts ?? []).map((f) => `<script src="${assetUrl(base, f)}" defer></script>`).join('\n')}
${speculationRules(base)}
</head>
<body ${bodyAttrs.join(' ')}>
<a class="skip-link" href="#main">Skip to content</a>
<header class="topbar">
<button type="button" class="icon-btn drawer-toggle" aria-controls="sidebar" aria-expanded="false" aria-label="Show pages">${icon('menu')}</button>
<a class="brand" href="${base}/">${logoMark(s.logoUrl)}<span class="brand-name">${esc(s.wikiTitle)}</span></a>
<a class="search-trigger" href="${actionUrl(base, 'search')}" data-palette-open>${icon('search')}<span class="search-label">Search</span><kbd class="search-kbd">/</kbd></a>
<div class="topbar-end">
${themeMenu(s)}
${userArea(s)}
</div>
</header>
<div class="frame">
<nav class="sidebar" id="sidebar" aria-label="Wiki">
<div class="nav-group">
${navItem(actionUrl(base, 'recent'), 'clock', 'Recent changes', s.action === 'recent')}
${navItem(actionUrl(base, 'index'), 'list', 'All pages', s.action === 'index')}
${navItem(actionUrl(base, 'media'), 'image', 'Media files', s.action === 'media')}
</div>
<div class="sidebar-scroll">
<div class="tree-wrap">${renderTree(s.tree, base, s.pageId)}</div>
</div>
</nav>
<div class="drawer-scrim" data-drawer-close></div>
<main class="main" id="main" tabindex="-1">
${when(messages, `<div class="messages">${messages}</div>`)}
${body}
</main>
</div>
${palette(base)}
</body>
</html>
`;
}

/** The page id as a path of namespace links, colon separated so it copies as the id. */
export function crumbs(s: Shell): string {
  if (!s.pageId) return '';
  const base = s.baseUrl;
  const parts = s.pageId.split(':');
  const items = parts.map((seg, i) => {
    if (i === parts.length - 1) return `<li aria-current="page"><span class="path-leaf">${esc(seg)}</span></li>`;
    const b = s.breadcrumbs[i];
    const href = b?.exists ? pageUrl(base, b.id) : nsUrl(base, parts.slice(0, i + 1).join(':'));
    return `<li><a href="${href}"${b ? ` title="${esc(b.title)}"` : ''}>${esc(seg)}</a><span class="path-sep">:</span></li>`;
  });
  return `<nav class="path" aria-label="Page path"><ol>${items.join('')}</ol><button type="button" class="icon-btn icon-btn-small path-copy" data-copy="${esc(s.pageId)}" title="Copy page ID" aria-label="Copy page ID">${icon('copy')}${icon('check', 'icon i-done')}</button></nav>`;
}
