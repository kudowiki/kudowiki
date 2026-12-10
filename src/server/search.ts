// Full-text search over page sources with MiniSearch. The index follows the
// page files by mtime, so edits made by DokuWiki show up too.

import MiniSearch from 'minisearch';
import { esc } from './views/html.ts';
import type { SearchHit } from './views/types.ts';

export interface SearchSource {
  ids(): string[];
  mtime(id: string): number;
  text(id: string): string;
  title(id: string): string;
}

interface Doc {
  id: string;
  title: string;
  name: string;
  text: string;
}

const STRIP = /\[\[([^\]|]*\|)?|\]\]|\{\{[^}]*\}\}|[*\/_']{2}|^[=\s]+|[=\s]+$|<[^>]+>|\^|\|/gm;

export class SearchIndex {
  src: SearchSource;
  private ms: MiniSearch<Doc>;
  private seen = new Map<string, number>();
  private texts = new Map<string, string>();
  private checkedAt = 0;

  constructor(src: SearchSource) {
    this.src = src;
    this.ms = new MiniSearch<Doc>({
      fields: ['title', 'name', 'text'],
      storeFields: ['title'],
      processTerm: (t) => t.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '') || null,
      searchOptions: { boost: { title: 4, name: 3 }, prefix: true, fuzzy: (t) => (t.length > 4 ? 0.15 : 0), combineWith: 'AND' },
    });
  }

  refresh(force = false) {
    const now = Date.now();
    if (!force && now - this.checkedAt < 3000) return;
    this.checkedAt = now;
    const ids = new Set(this.src.ids());
    for (const id of [...this.seen.keys()]) {
      if (!ids.has(id)) {
        this.ms.discard(id);
        this.seen.delete(id);
        this.texts.delete(id);
      }
    }
    for (const id of ids) {
      const m = this.src.mtime(id);
      if (this.seen.get(id) === m) continue;
      const text = this.src.text(id);
      const doc = { id, title: this.src.title(id), name: id.replace(/[:_-]/g, ' '), text: text.replace(STRIP, ' ') };
      if (this.seen.has(id)) this.ms.replace(doc);
      else this.ms.add(doc);
      this.seen.set(id, m);
      this.texts.set(id, text);
    }
  }

  search(q: string, canRead: (id: string) => boolean, limit = 50): SearchHit[] {
    this.refresh();
    if (!q.trim()) return [];
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    return this.ms
      .search(q)
      .filter((r) => canRead(r.id))
      .slice(0, limit)
      .map((r) => ({ id: r.id, title: r.title as string, score: r.score, snippet: snippet(this.texts.get(r.id) ?? '', [...terms, ...r.terms]) }));
  }

  /** Quick lookup by title or id for the command palette. */
  suggest(q: string, canRead: (id: string) => boolean, limit = 12): SearchHit[] {
    return this.search(q, canRead, limit);
  }
}

function snippet(text: string, terms: string[]): string {
  const plain = text.replace(STRIP, ' ').replace(/\s+/g, ' ').trim();
  const lower = plain.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t.toLowerCase());
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  const start = Math.max(0, at < 0 ? 0 : at - 60);
  const piece = plain.slice(start, start + 200);
  let html = esc(piece);
  const uniq = [...new Set(terms.map((t) => t.toLowerCase()).filter((t) => t.length > 1))].sort((a, b) => b.length - a.length);
  if (uniq.length) {
    const re = new RegExp(`(${uniq.map((t) => esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
    html = html.replace(re, '<mark>$1</mark>');
  }
  return (start > 0 ? '…' : '') + html + (start + 200 < plain.length ? '…' : '');
}
