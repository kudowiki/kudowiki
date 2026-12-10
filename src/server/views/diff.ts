import { esc } from './html.ts';
import { icon } from './icons.ts';
import { crumbs, layout } from './layout.ts';
import type { DiffLine, DiffView, Shell } from './types.ts';
import { pageUrl } from './urls.ts';

export type DiffMode = 'sidebyside' | 'inline';

type SideRow = { gap: true } | { gap: false; left: DiffLine | null; right: DiffLine | null };

function pairLines(lines: DiffLine[]): SideRow[] {
  const rows: SideRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.kind === 'ctx') {
      rows.push({ gap: false, left: l, right: l });
      i++;
    } else if (l.kind === 'gap') {
      rows.push({ gap: true });
      i++;
    } else {
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (i < lines.length && (lines[i].kind === 'add' || lines[i].kind === 'del')) {
        (lines[i].kind === 'del' ? dels : adds).push(lines[i]);
        i++;
      }
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
        rows.push({ gap: false, left: dels[k] ?? null, right: adds[k] ?? null });
      }
    }
  }
  return rows;
}

const GAP = '<tr class="gap"><td colspan="COLS"><span>Unchanged lines</span></td></tr>';

function sideTable(lines: DiffLine[]): string {
  const cell = (l: DiffLine | null, side: 'left' | 'right') => {
    if (!l) return '<td class="ln empty"></td><td class="code empty"></td>';
    const k = l.kind === 'ctx' ? 'ctx' : l.kind;
    return `<td class="ln ${k}">${l[side] ?? ''}</td><td class="code ${k}">${l.html}</td>`;
  };
  const rows = pairLines(lines)
    .map((r) => (r.gap ? GAP.replace('COLS', '4') : `<tr>${cell(r.left, 'left')}${cell(r.right, 'right')}</tr>`))
    .join('\n');
  return `<table class="diff diff-side"><colgroup><col class="c-ln"><col><col class="c-ln"><col></colgroup><tbody>${rows}</tbody></table>`;
}

function unifiedTable(lines: DiffLine[]): string {
  const rows = lines
    .map((l) =>
      l.kind === 'gap'
        ? GAP.replace('COLS', '3')
        : `<tr class="${l.kind}"><td class="ln">${l.left ?? ''}</td><td class="ln">${l.right ?? ''}</td><td class="code ${l.kind}">${l.html}</td></tr>`,
    )
    .join('\n');
  return `<table class="diff diff-unified"><colgroup><col class="c-ln"><col class="c-ln"><col></colgroup><tbody>${rows}</tbody></table>`;
}

function modeUrl(base: string, id: string, d: DiffView, mode: DiffMode): string {
  const q = new URLSearchParams({ do: 'diff' });
  if (d.right.rev === null) {
    if (d.left.rev !== null) q.set('rev', String(d.left.rev));
  } else {
    q.append('rev2[]', String(d.left.rev ?? ''));
    q.append('rev2[]', String(d.right.rev));
  }
  q.set('difftype', mode);
  return `${pageUrl(base, id)}?${q}`;
}

function sideHead(base: string, id: string, side: DiffView['left'], cls: string): string {
  const href = side.rev === null ? pageUrl(base, id) : pageUrl(base, id, { rev: side.rev });
  return `<a class="diff-rev ${cls}" href="${href}"><span class="diff-rev-label">${esc(side.label)}</span></a>`;
}

export function diff(s: Shell, d: DiffView, mode: DiffMode = 'sidebyside'): string {
  const base = s.baseUrl;
  const id = s.pageId;
  const title = s.pageTitle || id;
  const adds = d.lines.filter((l) => l.kind === 'add').length;
  const dels = d.lines.filter((l) => l.kind === 'del').length;
  const changed = adds + dels > 0;

  const seg = (m: DiffMode, ic: 'columns' | 'rows', label: string) =>
    `<a class="seg-btn" href="${modeUrl(base, id, d, m)}" data-diff-mode="${m}" aria-pressed="${mode === m}">${icon(ic)}<span>${label}</span></a>`;

  const body = `<div class="doc list-page diff-page">
<div class="doc-head">${crumbs(s) || '<span></span>'}<div class="doc-actions"><a class="btn btn-quiet" href="${pageUrl(base, id, { do: 'revisions' })}">${icon('history')}<span>History</span></a></div></div>
<header class="view-head">
<h1>Changes to ${esc(title)}</h1>
<p class="view-sub">${changed ? `<span class="delta add">${adds} added</span> <span class="delta del">${dels} removed</span> <span>lines</span>` : 'No differences between these versions.'}</p>
</header>
<div class="diff-bar">
<div class="diff-revs">${sideHead(base, id, d.left, 'is-left')}${icon('chevronRight', 'icon diff-sep')}${sideHead(base, id, d.right, 'is-right')}</div>
<div class="seg" role="group" aria-label="Diff layout">${seg('sidebyside', 'columns', 'Side by side')}${seg('inline', 'rows', 'Unified')}</div>
</div>
${
  changed
    ? `<div class="diff-wrap" data-diff data-mode="${mode}">
<div class="diff-pane" data-pane="sidebyside">${sideTable(d.lines)}</div>
<div class="diff-pane" data-pane="inline">${unifiedTable(d.lines)}</div>
</div>`
    : ''
}
</div>`;
  return layout(s, body);
}
