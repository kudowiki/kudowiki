import { readFileSync, existsSync } from 'node:fs';
import { parseToCalls } from '../markup/handler.ts';
import { phpUnserialize, toPlain } from '../php/serialize.ts';
import { readFile } from '../wiki/io.ts';
import type { Wiki } from '../wiki/wiki.ts';
import { renderEnv } from './env.ts';
import { XhtmlRenderer, type SectionEdit, type TocItem, type PluginRenderer } from './xhtml.ts';
import { renderNspages, type PageLister } from '../plugins/nspages-render.ts';

export interface RenderedPage {
  html: string;
  toc: TocItem[];
  tocVisible: boolean;
  sectionEdits: SectionEdit[];
}

export function readMeta(wiki: Wiki, id: string): Record<string, any> {
  const f = wiki.metaFN(id, '.meta');
  if (!existsSync(f)) return {};
  try {
    return toPlain(phpUnserialize(readFileSync(f))) ?? {};
  } catch {
    return {};
  }
}

export function firstHeading(wiki: Wiki, id: string): string | null {
  const t = readMeta(wiki, id).current?.title;
  return typeof t === 'string' ? t : null;
}

export function renderText(wiki: Wiki, id: string, text: string, base: string, lister?: PageLister, url = docuUrl(wiki, base)): RenderedPage {
  const plugins: Record<string, PluginRenderer> = {
    info: (r, _data, _state, match) => {
      r.doc += `<p class="plugin-info">${match.replace(/[<>&]/g, '')}</p>`;
    },
  };
  if (lister) plugins.nspages = (r, _data, _state, match) => renderNspages(r, match, lister);
  const env = renderEnv(wiki, base, url, { firstHeading: (pid) => firstHeading(wiki, pid), plugins });
  const r = new XhtmlRenderer(env, id);
  const calls = parseToCalls(text, wiki.syntax);
  r.render(calls);
  return { html: r.doc, toc: r.toc, tocVisible: r.tocVisible, sectionEdits: r.sectionEdits };
}

export function renderPage(wiki: Wiki, id: string, base: string, lister?: PageLister, url?: string): RenderedPage {
  return renderText(wiki, id, readFile(wiki.wikiFN(id)), base, lister, url);
}

/** DOKU_URL when conf baseurl is set; the server passes the request origin otherwise. */
export function docuUrl(wiki: Wiki, base: string): string {
  const b = String(wiki.conf.baseurl ?? '').replace(/\/$/, '');
  return b ? b + base : base;
}
