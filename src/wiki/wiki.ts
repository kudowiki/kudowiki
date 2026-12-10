// The wiki: configuration, paths and filename helpers shared by all stores.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig, type LoadedConfig, type Paths } from './config.ts';
import { cleanID, encodeFN, type IdConfig } from './ids.ts';
import type { IoContext } from './io.ts';
import { readConfHash, readSchemes } from '../config/conffile.ts';
import type { SyntaxConfig } from '../markup/modes.ts';
import { nspagesSyntax } from '../plugins/nspages.ts';
import { infoSyntax } from '../plugins/info.ts';

export class Wiki {
  root: string;
  conf: Record<string, any>;
  plugins: Record<string, number>;
  paths: Paths;
  protectedKeys: Set<string>;
  idConf: IdConfig;
  io: IoContext;
  syntax: SyntaxConfig;
  interwiki: Map<string, string>;
  mime: Map<string, string>;

  constructor(root: string, confDir = join(root, 'conf')) {
    this.root = root;
    const lc: LoadedConfig = loadConfig(root, confDir);
    this.conf = lc.conf;
    this.plugins = lc.plugins;
    this.paths = lc.paths;
    this.protectedKeys = lc.protectedKeys;
    const c = this.conf;
    this.idConf = {
      sepchar: c.sepchar || '_',
      useslash: Boolean(Number(c.useslash)),
      deaccent: Number(c.deaccent ?? 1),
      fnencode: c.fnencode || 'url',
    };
    this.io = {
      lockdir: this.paths.lockdir,
      fmode: Number(c.fmode ?? 0o644),
      dmode: Number(c.dmode ?? 0o755),
    };
    this.syntax = {
      smileys: [...readConfHash(this.paths.conf, 'smileys').keys()],
      entities: [...readConfHash(this.paths.conf, 'entities').keys()],
      acronyms: [...readConfHash(this.paths.conf, 'acronyms').keys()],
      schemes: readSchemes(this.paths.conf),
      typography: Number(c.typography ?? 1),
      camelcase: Boolean(Number(c.camelcase ?? 0)),
      plugins: [
        ...(this.pluginEnabled('nspages') ? [nspagesSyntax] : []),
        ...(this.pluginEnabled('info') ? [infoSyntax] : []),
      ],
    };
    this.interwiki = readConfHash(this.paths.conf, 'interwiki', true);
    this.mime = readConfHash(this.paths.conf, 'mime', true);
  }

  pluginEnabled(name: string): boolean {
    return this.plugins[name] !== 0;
  }

  plugin(name: string): Record<string, any> {
    return this.conf.plugin?.[name] ?? {};
  }

  cleanID(raw: string): string {
    return cleanID(raw, this.idConf);
  }

  private encodePath(id: string): string {
    return encodeFN(id.replace(/:/g, '/'), this.idConf);
  }

  /** wikiFN() */
  wikiFN(id: string, rev = 0, clean = true): string {
    if (clean) id = this.cleanID(id);
    const p = this.encodePath(id);
    if (!rev) return join(this.paths.datadir, `${p}.txt`);
    let fn = join(this.paths.olddir, `${p}.${rev}.txt`);
    const comp = this.conf.compression;
    if (comp) {
      if (existsSync(`${fn}.gz`)) fn += '.gz';
      else if (existsSync(`${fn}.bz2`)) fn += '.bz2';
      else fn += `.${comp}`;
    }
    return fn;
  }

  metaFN(id: string, ext: string): string {
    return join(this.paths.metadir, `${this.encodePath(this.cleanID(id))}${ext}`);
  }

  mediaMetaFN(id: string, ext: string): string {
    return join(this.paths.mediametadir, `${this.encodePath(this.cleanID(id))}${ext}`);
  }

  /** mediaFN() */
  mediaFN(id: string, rev = 0, clean = true): string {
    if (clean) id = this.cleanID(id);
    if (!rev) return join(this.paths.mediadir, this.encodePath(id));
    const ext = this.mimetype(id).ext;
    const name = ext ? id.slice(0, -ext.length - 1) : id;
    return join(this.paths.mediaolddir, encodeFN(`${name}.${rev}.${ext}`.replace(/:/g, '/'), this.idConf));
  }

  lockFN(id: string): string {
    return join(this.paths.lockdir, createHash('md5').update(this.cleanID(id)).digest('hex') + '.lock');
  }

  /** mimetype(): extension and MIME type from conf/mime.conf */
  mimetype(file: string): { ext: string; type: string | false; download: boolean } {
    const m = /\.([^.\/:]+)$/.exec(file);
    if (!m) return { ext: '', type: false, download: false };
    const ext = m[1].toLowerCase();
    let t = this.mime.get(ext);
    if (t === undefined) return { ext, type: false, download: false };
    let download = false;
    if (t.startsWith('!')) {
      download = true;
      t = t.slice(1);
    }
    return { ext, type: t, download };
  }

  get start(): string {
    return this.conf.start || 'start';
  }
}
