// Per-user display preferences. Kept under the meta dir in a namespace DokuWiki ids cannot reach
// (cleanID strips leading underscores), so DokuWiki never sees or touches them.
import { join } from 'node:path';
import { readFile, saveFile, type IoContext } from '../wiki/io.ts';

export const THEMES = ['system', 'light', 'dark'] as const;
export const ACCENTS = ['yellow', 'green', 'orange', 'teal', 'violet'] as const;
export type Theme = (typeof THEMES)[number];
export type Accent = (typeof ACCENTS)[number];
export interface Prefs {
  theme: Theme;
  accent: Accent;
}

const file = (metadir: string, user: string) => join(metadir, '_kudowiki', 'prefs', `${encodeURIComponent(user)}.json`);

export function readPrefs(metadir: string, user: string): Prefs | null {
  const raw = readFile(file(metadir, user), false);
  if (!raw) return null;
  try {
    return validPrefs(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function validPrefs(input: unknown): Prefs | null {
  const o = (input ?? {}) as Record<string, unknown>;
  const theme = THEMES.find((t) => t === o.theme);
  const accent = ACCENTS.find((a) => a === o.accent);
  return theme && accent ? { theme, accent } : null;
}

export function writePrefs(io: IoContext, metadir: string, user: string, prefs: Prefs): void {
  saveFile(io, file(metadir, user), JSON.stringify(prefs) + '\n');
}
