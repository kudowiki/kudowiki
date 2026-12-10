import { diffArrays, diffWordsWithSpace } from 'diff';
import { esc } from './views/html.ts';
import type { DiffLine } from './views/types.ts';

const CONTEXT = 3;

function splitLines(s: string): string[] {
  const lines = s.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Word-level highlight of one changed line pair. */
function inline(a: string, b: string): [string, string] {
  let left = '';
  let right = '';
  for (const part of diffWordsWithSpace(a, b)) {
    const t = esc(part.value);
    if (part.added) right += `<ins>${t}</ins>`;
    else if (part.removed) left += `<del>${t}</del>`;
    else {
      left += t;
      right += t;
    }
  }
  return [left, right];
}

/** Line diff with intra-line changes; unchanged runs collapse to gaps beyond CONTEXT lines. */
export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const all: DiffLine[] = [];
  let l = 1;
  let r = 1;
  const parts = diffArrays(a, b);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p.added && !p.removed) {
      for (const line of p.value) all.push({ kind: 'ctx', left: l++, right: r++, html: esc(line) });
      continue;
    }
    const next = parts[i + 1];
    if (p.removed && next?.added) {
      const dels = p.value;
      const adds = next.value;
      const n = Math.max(dels.length, adds.length);
      const delOut: DiffLine[] = [];
      const addOut: DiffLine[] = [];
      for (let k = 0; k < n; k++) {
        if (k < dels.length && k < adds.length) {
          const [lh, rh] = inline(dels[k], adds[k]);
          delOut.push({ kind: 'del', left: l++, right: null, html: lh });
          addOut.push({ kind: 'add', left: null, right: r++, html: rh });
        } else if (k < dels.length) delOut.push({ kind: 'del', left: l++, right: null, html: esc(dels[k]) });
        else addOut.push({ kind: 'add', left: null, right: r++, html: esc(adds[k]) });
      }
      all.push(...delOut, ...addOut);
      i++;
      continue;
    }
    for (const line of p.value) {
      if (p.removed) all.push({ kind: 'del', left: l++, right: null, html: esc(line) });
      else all.push({ kind: 'add', left: null, right: r++, html: esc(line) });
    }
  }
  const keep = new Uint8Array(all.length);
  all.forEach((d, i) => {
    if (d.kind === 'ctx') return;
    for (let k = Math.max(0, i - CONTEXT); k <= Math.min(all.length - 1, i + CONTEXT); k++) keep[k] = 1;
  });
  const out: DiffLine[] = [];
  for (let i = 0; i < all.length; i++) {
    if (keep[i]) out.push(all[i]);
    else if (out.length === 0 || out[out.length - 1].kind !== 'gap') out.push({ kind: 'gap', left: null, right: null, html: '' });
  }
  return out;
}
