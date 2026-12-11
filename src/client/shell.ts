// Client behavior for the wiki shell. Every feature degrades to plain links and forms.

interface TreeNode {
  id: string;
  title: string;
  kind: 'page' | 'ns';
  children?: TreeNode[];
}

interface SearchHit {
  id: string;
  title: string;
  snippet: string;
  score: number;
}

interface RecentPage {
  id: string;
  title: string;
}

const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)];

const body = document.body;
const base = body.dataset.base ?? '';
const narrow = window.matchMedia('(max-width: 899px)');

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function pageHref(id: string): string {
  return `${base}/${id.split(':').filter(Boolean).map(encodeURIComponent).join('/')}`;
}

function store(key: string, value?: string | null): string | null {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // storage can be unavailable in private modes
  }
  return null;
}

function editable(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
}

/* Theme: mode (system, light, dark) and band accent. Stored in the browser, and in the account when signed in. */
function initTheme(): void {
  const root = document.documentElement;
  const form = $<HTMLFormElement>('[data-theme-form]');
  const meta = $<HTMLMetaElement>('meta[name="theme-color"]');
  const csrf = body.dataset.csrf;

  const syncMeta = () => {
    if (meta) meta.content = getComputedStyle($('.topbar') ?? body).backgroundColor;
  };
  const current = () => ({ theme: root.dataset.theme ?? 'system', accent: root.dataset.accent ?? 'yellow' });

  if (form) {
    const { theme, accent } = current();
    for (const input of $$<HTMLInputElement>('input', form)) input.checked = input.value === (input.name === 'theme' ? theme : accent);
    form.addEventListener('change', () => {
      const data = new FormData(form);
      const theme = String(data.get('theme') ?? 'system');
      const accent = String(data.get('accent') ?? 'yellow');
      if (theme === 'system') delete root.dataset.theme;
      else root.dataset.theme = theme;
      if (accent === 'yellow') delete root.dataset.accent;
      else root.dataset.accent = accent;
      store('kudowiki-theme', theme === 'system' ? null : theme);
      store('kudowiki-accent', accent === 'yellow' ? null : accent);
      syncMeta();
      if (csrf) {
        void fetch(`${base}/api/prefs`, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
          body: JSON.stringify({ theme, accent }),
        }).then((r) => r.ok && root.setAttribute('data-prefs', 'user'));
      }
    });
  }
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncMeta);
  syncMeta();
}

/* Drawer */
function initDrawer(): void {
  const toggle = $('.drawer-toggle');
  const sidebar = $('#sidebar');
  const main = $('#main');
  if (!toggle || !sidebar) return;

  const set = (open: boolean) => {
    body.classList.toggle('drawer-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? 'Hide pages' : 'Show pages');
    if (main) main.inert = open;
    if (open) ($('a[aria-current="page"]', sidebar) ?? $('a', sidebar))?.focus({ preventScroll: true });
  };

  toggle.addEventListener('click', () => set(!body.classList.contains('drawer-open')));
  $('[data-drawer-close]')?.addEventListener('click', () => set(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && body.classList.contains('drawer-open')) {
      set(false);
      toggle.focus();
    }
  });
  narrow.addEventListener('change', () => {
    if (!narrow.matches) set(false);
  });
}

/* Namespace tree */
function nodeHtml(n: TreeNode, chevron: string): string {
  if (n.kind === 'page') {
    const current = n.id === body.dataset.page ? ' aria-current="page"' : '';
    return `<li class="t-page"><a class="t-link" href="${pageHref(n.id)}" title="${escapeHtml(n.id)}"${current}>${escapeHtml(n.title || n.id.slice(n.id.lastIndexOf(':') + 1))}</a></li>`;
  }
  const open = Array.isArray(n.children);
  return `<li class="t-ns" data-ns="${escapeHtml(n.id)}"><div class="t-row"><button type="button" class="t-toggle" aria-expanded="${open}" aria-label="${open ? 'Collapse' : 'Expand'} ${escapeHtml(n.title || n.id.slice(n.id.lastIndexOf(':') + 1))}">${chevron}</button><a class="t-link" href="${pageHref(n.id)}/" title="${escapeHtml(n.id)}">${escapeHtml(n.title || n.id.slice(n.id.lastIndexOf(':') + 1))}</a></div>${open ? `<ul class="tree-sub">${n.children!.map((c) => nodeHtml(c, chevron)).join('')}</ul>` : ''}</li>`;
}

async function toggleNs(button: HTMLButtonElement): Promise<void> {
  const li = button.closest<HTMLElement>('.t-ns');
  if (!li || li.classList.contains('is-loading')) return;
  const title = li.querySelector('.t-link')?.textContent ?? '';
  const expanded = button.getAttribute('aria-expanded') === 'true';
  const sub = li.querySelector<HTMLElement>(':scope > .tree-sub, :scope > .tree-empty, :scope > .tree-error');

  const mark = (open: boolean) => {
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-label', `${open ? 'Collapse' : 'Expand'} ${title}`);
  };

  if (expanded) {
    if (sub) sub.hidden = true;
    mark(false);
    return;
  }
  if (sub && !sub.classList.contains('tree-error')) {
    sub.hidden = false;
    mark(true);
    return;
  }
  sub?.remove();
  li.classList.add('is-loading');
  try {
    const res = await fetch(`${base}/api/tree?ns=${encodeURIComponent(li.dataset.ns ?? '')}`, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(String(res.status));
    const nodes = (await res.json()) as TreeNode[];
    const chevron = button.innerHTML;
    li.insertAdjacentHTML(
      'beforeend',
      nodes.length
        ? `<ul class="tree-sub">${nodes.map((n) => nodeHtml(n, chevron)).join('')}</ul>`
        : '<p class="tree-empty">No pages</p>',
    );
    mark(true);
  } catch {
    li.insertAdjacentHTML('beforeend', '<p class="tree-error" role="alert">Could not load pages. Try again.</p>');
  } finally {
    li.classList.remove('is-loading');
  }
}

function initTree(): void {
  document.addEventListener('click', (e) => {
    const button = (e.target as Element).closest<HTMLButtonElement>('.t-toggle');
    if (button) void toggleNs(button);
  });

  const scroller = $('.sidebar-scroll');
  const current = scroller && $('.tree a[aria-current="page"]', scroller);
  if (scroller && current) {
    // Scroll only as far as needed to bring the current page into view, with a little room below it.
    const hidden = current.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom + 24;
    if (hidden > 24) scroller.scrollTop += hidden;
  }
}

/* Recently viewed pages, shown when the palette opens empty */
function recentPages(): RecentPage[] {
  try {
    return JSON.parse(store('kudowiki-recent') ?? '[]') as RecentPage[];
  } catch {
    return [];
  }
}

function rememberPage(): void {
  const id = body.dataset.page;
  if (!id || body.dataset.action !== 'show' || !$('article.wiki')) return;
  const title = body.dataset.title || id;
  const list = [{ id, title }, ...recentPages().filter((p) => p.id !== id)].slice(0, 8);
  store('kudowiki-recent', JSON.stringify(list));
}

/* Quick search palette */
function initPalette(): void {
  const dialog = $<HTMLDialogElement>('#palette');
  const input = $<HTMLInputElement>('#palette-input');
  const list = $<HTMLUListElement>('#palette-results');
  const heading = $('#palette-heading');
  const empty = $('#palette-empty');
  if (!dialog || !input || !list || !heading || !empty) return;
  const form = input.form!;
  const searchIcon = $('.palette-glass', dialog)!.outerHTML.replace('palette-glass', '');

  let active = -1;
  let timer = 0;
  let controller: AbortController | null = null;
  let lastQuery = '';

  const options = () => $$<HTMLLIElement>('[role="option"]', list);

  const setActive = (i: number) => {
    const opts = options();
    if (!opts.length) {
      active = -1;
      input.removeAttribute('aria-activedescendant');
      return;
    }
    active = (i + opts.length) % opts.length;
    opts.forEach((o, k) => o.setAttribute('aria-selected', String(k === active)));
    input.setAttribute('aria-activedescendant', opts[active].id);
    opts[active].scrollIntoView({ block: 'nearest' });
  };

  const render = (items: string[], title: string, emptyText: string) => {
    list.innerHTML = items.map((html, i) => `<li role="option" id="pal-opt-${i}" aria-selected="false">${html}</li>`).join('');
    heading.textContent = title;
    heading.hidden = !title || !items.length;
    empty.textContent = emptyText;
    empty.hidden = items.length > 0 || !emptyText;
    input.setAttribute('aria-expanded', String(items.length > 0));
    setActive(items.length ? 0 : -1);
  };

  const pathOf = (id: string) => id.split(':').slice(0, -1).map(escapeHtml).join('<span class="path-sep">:</span>');
  const item = (id: string, title: string, snippet = '') => {
    const path = pathOf(id);
    return `<a class="pal-item" href="${pageHref(id)}" tabindex="-1"><span class="pal-top"><span class="pal-title">${escapeHtml(title || id)}</span>${path ? `<span class="pal-path">${path}</span>` : ''}</span>${snippet ? `<span class="pal-snippet">${snippet}</span>` : ''}</a>`;
  };
  const allItem = (q: string) =>
    `<a class="pal-item pal-all" href="${base}/?do=search&amp;q=${encodeURIComponent(q)}" tabindex="-1">${searchIcon}<span>Search all pages for <strong>${escapeHtml(q)}</strong></span></a>`;

  const showRecent = () => {
    const recent = recentPages().filter((p) => p.id !== body.dataset.page);
    render(
      recent.map((p) => item(p.id, p.title)),
      'Recently viewed',
      '',
    );
  };

  const runSearch = async (q: string) => {
    controller?.abort();
    controller = new AbortController();
    try {
      const res = await fetch(`${base}/api/search?limit=12&q=${encodeURIComponent(q)}`, { signal: controller.signal, headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(String(res.status));
      const hits = ((await res.json()) as SearchHit[]).slice(0, 12);
      if (input.value.trim() !== q) return;
      const items = hits.map((h) => item(h.id, h.title, h.snippet));
      if (items.length) items.push(allItem(q));
      render(items, '', `No pages match “${q}”. Press Enter to search the full text.`);
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      render([allItem(q)], '', '');
    }
  };

  const update = () => {
    const q = input.value.trim();
    if (q === lastQuery) return;
    lastQuery = q;
    window.clearTimeout(timer);
    if (q.length < 2) {
      controller?.abort();
      showRecent();
      return;
    }
    timer = window.setTimeout(() => void runSearch(q), 90);
  };

  const open = () => {
    if (dialog.open) {
      input.select();
      return;
    }
    if (body.classList.contains('drawer-open')) $<HTMLButtonElement>('.drawer-toggle')?.click();
    dialog.showModal();
    lastQuery = '\0';
    update();
    input.select();
  };

  input.addEventListener('input', update);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey)) {
      e.preventDefault();
      setActive(active + 1);
    } else if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey)) {
      e.preventDefault();
      setActive(active - 1);
    } else if (e.key === 'Enter') {
      const link = options()[active]?.querySelector('a');
      if (e.shiftKey || !link || e.isComposing) return;
      e.preventDefault();
      if (e.metaKey || e.ctrlKey) window.open(link.href, '_blank');
      else window.location.href = link.href;
    }
  });
  form.addEventListener('submit', (e) => {
    if (!input.value.trim()) e.preventDefault();
  });
  list.addEventListener('mousemove', (e) => {
    const opt = (e.target as Element).closest('[role="option"]');
    const i = options().indexOf(opt as HTMLLIElement);
    if (i >= 0 && i !== active) setActive(i);
  });
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  $('[data-palette-close]', dialog)?.addEventListener('click', () => dialog.close());

  document.addEventListener('click', (e) => {
    const trigger = (e.target as Element).closest('[data-palette-open]');
    if (!trigger || (e as MouseEvent).metaKey || (e as MouseEvent).ctrlKey) return;
    e.preventDefault();
    open();
  });
  document.addEventListener('keydown', (e) => {
    if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey) && !e.altKey) {
      e.preventDefault();
      if (dialog.open) dialog.close();
      else open();
    } else if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !editable(e.target) && !dialog.open) {
      e.preventDefault();
      open();
    }
  });
}

/* Table of contents scrollspy */
function initToc(): void {
  const links = $$<HTMLAnchorElement>('.toc a[href^="#"]:not(.toc-top)');
  if (!links.length) return;
  const targets = links
    .map((a) => document.getElementById(decodeURIComponent(a.hash.slice(1))))
    .filter((el): el is HTMLElement => el !== null);
  const rail = $('.toc-rail');
  let current: HTMLAnchorElement | null = null;
  let queued = false;

  const update = () => {
    queued = false;
    if (!rail || rail.offsetParent === null) return;
    const line = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) + 24;
    let idx = 0;
    for (let i = 0; i < targets.length; i++) {
      if (targets[i].getBoundingClientRect().top <= line) idx = i;
      else break;
    }
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) idx = targets.length - 1;
    const link = links.find((a) => a.hash === `#${encodeURIComponent(targets[idx]?.id ?? '')}` || a.hash === `#${targets[idx]?.id}`) ?? null;
    if (link === current) return;
    current?.classList.remove('is-active');
    link?.classList.add('is-active');
    current = link;
    if (link) {
      const lr = link.getBoundingClientRect();
      const rr = rail.getBoundingClientRect();
      if (lr.top < rr.top || lr.bottom > rr.bottom) rail.scrollTop += lr.top - rr.top - rr.height / 3;
    }
  };
  const queue = () => {
    if (!queued) {
      queued = true;
      requestAnimationFrame(update);
    }
  };
  window.addEventListener('scroll', queue, { passive: true });
  window.addEventListener('resize', queue, { passive: true });
  update();

  $$<HTMLAnchorElement>('.toc-inline a').forEach((a) =>
    a.addEventListener('click', () => a.closest('details')?.removeAttribute('open')),
  );
}

/* Heading anchors and section edit links */
const HASH_ICON =
  '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18"/></svg>';
const PENCIL_ICON =
  '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';

function initHeadings(): void {
  const article = $('article.wiki');
  if (!article) return;
  for (const h of $$('h1[id], h2[id], h3[id], h4[id], h5[id]', article)) {
    const a = document.createElement('a');
    a.className = 'h-anchor';
    a.href = `#${h.id}`;
    a.setAttribute('aria-label', `Link to ${h.textContent ?? 'this section'}`);
    a.innerHTML = HASH_ICON;
    h.prepend(a);
  }

  // Server-rendered section edit buttons follow each section's div; move them next to the heading.
  for (const box of $$('.secedit.editbutton_section', article)) {
    const link = box.querySelector<HTMLAnchorElement>('a');
    const section = box.previousElementSibling;
    let h = section?.previousElementSibling;
    if (h?.classList.contains('doc-meta')) h = h.previousElementSibling;
    if (!link || !section || !/^level\d/.test(section.className) || !h || !/^H[1-5]$/.test(h.tagName)) continue;
    link.className = 'h-edit';
    link.setAttribute('aria-label', `Edit section ${link.title || h.textContent || ''}`.trim());
    link.innerHTML = `${PENCIL_ICON}<span>Edit</span>`;
    h.append(link);
    box.remove();
  }
}

/* Prefetch on hover where speculation rules are not supported */
function initPrefetch(): void {
  if (HTMLScriptElement.supports?.('speculationrules')) return;
  const done = new Set<string>();
  let timer = 0;
  document.addEventListener('pointerover', (e) => {
    const a = (e.target as Element).closest?.<HTMLAnchorElement>('a[href]');
    if (!a || a.origin !== location.origin || a.search || a.hash || a.rel.includes('nofollow') || a.pathname.includes('/_')) return;
    if (done.has(a.href) || a.href === location.href) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      done.add(a.href);
      const link = document.createElement('link');
      link.rel = 'prefetch';
      link.href = a.href;
      document.head.append(link);
    }, 80);
  });
  document.addEventListener('pointerout', () => window.clearTimeout(timer));
}

/* Revisions: compare exactly two */
function initCompare(): void {
  const form = $<HTMLFormElement>('[data-compare-form]');
  if (!form) return;
  const button = $<HTMLButtonElement>('[data-compare]', form)!;
  const hint = $('[data-compare-hint]', form);
  const order: HTMLInputElement[] = [];
  const sync = () => {
    const n = order.length;
    button.disabled = n !== 2;
    if (hint) hint.textContent = n === 0 ? 'Select two revisions to compare them.' : n === 1 ? 'Select one more revision.' : 'Ready to compare.';
  };
  form.addEventListener('change', (e) => {
    const box = e.target as HTMLInputElement;
    if (box.type !== 'checkbox') return;
    const i = order.indexOf(box);
    if (i >= 0) order.splice(i, 1);
    if (box.checked) {
      order.push(box);
      if (order.length > 2) order.shift()!.checked = false;
    }
    sync();
  });
  $$<HTMLInputElement>('input[type="checkbox"]:checked', form).forEach((b) => order.push(b));
  sync();
}

/* Diff layout switch */
function initDiff(): void {
  const wrap = $('[data-diff]');
  const buttons = $$<HTMLAnchorElement>('[data-diff-mode]');
  if (!buttons.length) return;
  const set = (mode: string, persist: boolean) => {
    if (wrap) wrap.dataset.mode = mode;
    buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.diffMode === mode)));
    if (persist) {
      store('kudowiki-diff', mode);
      const url = new URL(location.href);
      url.searchParams.set('difftype', mode);
      history.replaceState(null, '', url);
    }
  };
  buttons.forEach((b) =>
    b.addEventListener('click', (e) => {
      e.preventDefault();
      set(b.dataset.diffMode!, true);
    }),
  );
  if (!new URL(location.href).searchParams.has('difftype')) {
    const saved = store('kudowiki-diff');
    set(narrow.matches ? 'inline' : saved ?? 'sidebyside', false);
  }
}

/* Edit form: mode switch and Ctrl+S */
function initEditor(): void {
  const form = $<HTMLFormElement>('[data-editor-form]');
  if (!form) return;
  const modes = $('[data-editor-modes]', form);
  const buttons = $$<HTMLButtonElement>('[data-editor-mode]', form);

  const set = (mode: string) => {
    if (form.dataset.mode === mode) return;
    form.dispatchEvent(new CustomEvent('kudowiki:editor-mode', { detail: { mode } }));
    form.dataset.mode = mode;
    buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.editorMode === mode)));
    store('kudowiki-editor-mode', mode);
  };
  buttons.forEach((b) => b.addEventListener('click', () => set(b.dataset.editorMode!)));
  document.addEventListener('kudowiki:editor-ready', () => {
    if (modes) modes.hidden = false;
    set(store('kudowiki-editor-mode') ?? 'visual');
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      $<HTMLButtonElement>('[data-save]', form)?.click();
    }
  });
}

/* Copy buttons and popovers */
function initMisc(): void {
  document.addEventListener('click', (e) => {
    const target = e.target as Element;
    const copy = target.closest<HTMLElement>('[data-copy]');
    if (copy) {
      void navigator.clipboard?.writeText(copy.dataset.copy ?? '').then(() => {
        const label = copy.getAttribute('title');
        copy.classList.add('is-done');
        copy.setAttribute('title', 'Copied');
        window.setTimeout(() => {
          copy.classList.remove('is-done');
          if (label) copy.setAttribute('title', label);
        }, 1500);
      });
    }
    for (const d of $$<HTMLDetailsElement>('details.user-menu[open], details.theme-menu[open], details.upload[open]')) {
      if (!d.contains(target)) d.open = false;
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    for (const d of $$<HTMLDetailsElement>('details.user-menu[open], details.theme-menu[open], details.upload[open]')) {
      d.open = false;
      d.querySelector('summary')?.focus();
    }
  });
}

// Captcha plugin: the js mode fills itself in, the audio link plays inline.
function initCaptcha(): void {
  for (const wrap of $$('.captcha')) {
    const code = $('.captcha-js', wrap);
    const box = $<HTMLInputElement>('input[type=text]', wrap);
    if (code && box) {
      box.value = (code.textContent ?? '').replace(/[^A-Z]+/g, '');
      wrap.hidden = true;
    }
    const link = $<HTMLAnchorElement>('a.captcha-audio', wrap);
    if (link) {
      const audio = new Audio(link.href);
      link.addEventListener('click', (e) => {
        e.preventDefault();
        void audio.play();
      });
    }
  }
}

initTheme();
initCaptcha();
initDrawer();
initTree();
initPalette();
initToc();
initHeadings();
initPrefetch();
initCompare();
initDiff();
initEditor();
initMisc();
rememberPage();
