// Configuration: DokuWiki's conf/ cascade (dokuwiki.php, local.php,
// local.protected.php, plugins*.php) and the data paths derived from it.

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { parsePhpAssignments } from '../php/config.ts';

const DEFAULTS = new URL('../../defaults/conf/', import.meta.url).pathname;

export interface Paths {
  root: string;
  conf: string;
  savedir: string;
  datadir: string;
  olddir: string;
  mediadir: string;
  mediaolddir: string;
  metadir: string;
  mediametadir: string;
  cachedir: string;
  indexdir: string;
  lockdir: string;
  tmpdir: string;
  logdir: string;
  changelog: string;
  mediaChangelog: string;
}

/** Defaults for plugin settings kudowiki implements (lib/plugins/<p>/conf/default.php). */
const PLUGIN_DEFAULTS: Record<string, Record<string, any>> = {
  gitbacked: {
    pushAfterCommit: 0,
    periodicPull: 0,
    periodicMinutes: 60,
    updateIndexOnPull: 0,
    commitPageMsg: 'Wiki page %page% changed with summary [%summary%] by %user%',
    commitPageMsgDel: 'Wiki page %page% deleted with reason [%summary%] by %user%',
    commitMediaMsg: 'Wiki media %media% uploaded by %user%',
    commitMediaMsgDel: 'Wiki media %media% deleted by %user%',
    repoPath: '',
    repoWorkDir: '',
    gitPath: '',
    addParams: '-c user.name="%user%" -c user.email="<%mail%>"',
    ignorePaths: '',
    emailAddressOnError: '',
    notifyByMailOnSuccess: 0,
  },
  move: {
    allowrename: '@user',
    minor: 1,
    dual: 1,
    autoskip: 0,
    autorewrite: 1,
  },
  nspages: {},
};

function readPhp(file: string, variable: string): Record<string, any> {
  if (!existsSync(file)) return {};
  return parsePhpAssignments(readFileSync(file, 'utf8'), variable);
}

function merge(target: Record<string, any>, src: Record<string, any>) {
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
      merge(target[k], v);
    } else {
      target[k] = v;
    }
  }
}

export interface LoadedConfig {
  conf: Record<string, any>;
  plugins: Record<string, number>;
  paths: Paths;
  /** keys set in local.protected.php (read-only in the config manager) */
  protectedKeys: Set<string>;
}

export function loadConfig(root: string, confDir = join(root, 'conf')): LoadedConfig {
  const conf: Record<string, any> = {};
  const main = join(confDir, 'dokuwiki.php');
  merge(conf, readPhp(existsSync(main) ? main : join(DEFAULTS, 'dokuwiki.php'), 'conf'));
  conf.plugin = conf.plugin ?? {};
  for (const [p, d] of Object.entries(PLUGIN_DEFAULTS)) conf.plugin[p] = { ...d, ...(conf.plugin[p] ?? {}) };
  merge(conf, readPhp(join(confDir, 'local.php'), 'conf'));
  const prot = readPhp(join(confDir, 'local.protected.php'), 'conf');
  merge(conf, prot);
  const plugins: Record<string, number> = {};
  for (const f of ['plugins.php', 'plugins.local.php', 'plugins.protected.php']) Object.assign(plugins, readPhp(join(confDir, f), 'plugins'));
  return { conf, plugins, paths: resolvePaths(root, confDir, conf), protectedKeys: new Set(Object.keys(prot)) };
}

/** init_paths(): relative paths resolve against the DokuWiki root. */
export function resolvePaths(root: string, confDir: string, conf: Record<string, any>): Paths {
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(root, p));
  const savedir = abs(conf.savedir || './data');
  const sub = (key: string, dir: string) => (conf[key] ? abs(conf[key]) : join(savedir, dir));
  const metadir = sub('metadir', 'meta');
  return {
    root,
    conf: confDir,
    savedir,
    datadir: sub('datadir', 'pages'),
    olddir: sub('olddir', 'attic'),
    mediadir: sub('mediadir', 'media'),
    mediaolddir: sub('mediaolddir', 'media_attic'),
    metadir,
    mediametadir: sub('mediametadir', 'media_meta'),
    cachedir: sub('cachedir', 'cache'),
    indexdir: sub('indexdir', 'index'),
    lockdir: sub('lockdir', 'locks'),
    tmpdir: sub('tmpdir', 'tmp'),
    logdir: sub('logdir', 'log'),
    changelog: join(metadir, '_dokuwiki.changes'),
    mediaChangelog: join(metadir, '_media.changes'),
  };
}

/** A comma separated config list, as DokuWiki's explode(',') usage. */
export function confList(v: unknown): string[] {
  return String(v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
