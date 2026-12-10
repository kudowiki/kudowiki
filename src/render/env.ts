import { existsSync, statSync } from 'node:fs';
import type { Wiki } from '../wiki/wiki.ts';
import { readConfHash } from '../config/conffile.ts';
import type { PluginRenderer, RenderEnv } from './xhtml.ts';
import { cookieSalt, mediaToken } from '../wiki/mediamod.ts';

export function renderEnv(wiki: Wiki, base: string, url: string, opts: { firstHeading?: (id: string) => string | null; plugins?: Record<string, PluginRenderer> } = {}): RenderEnv {
  const conf = wiki.paths.conf;
  let salt: string | null = null;
  return {
    conf: wiki.conf,
    idConf: wiki.idConf,
    base,
    pageExists: (id) => existsSync(wiki.wikiFN(id)),
    mediaExists: (id) => existsSync(wiki.mediaFN(id)),
    mediaSize: (id) => {
      try {
        return statSync(wiki.mediaFN(id)).size;
      } catch {
        return 0;
      }
    },
    firstHeading: opts.firstHeading ?? (() => null),
    mimetype: (file) => {
      const m = wiki.mimetype(file);
      if (!m.ext) return [false, false];
      return [m.ext, m.type || 'application/octet-stream'];
    },
    interwiki: new Map([...wiki.interwiki, ['this', url + '{NAME}']]),
    smileys: readConfHash(conf, 'smileys'),
    entities: readConfHash(conf, 'entities'),
    acronyms: readConfHash(conf, 'acronyms'),
    schemes: wiki.syntax.schemes,
    plugins: opts.plugins ?? {},
    mediaToken: (id, w, h) => mediaToken((salt ??= cookieSalt(wiki.paths.metadir)), id, w, h),
  };
}
