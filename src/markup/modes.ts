// DokuWiki parser modes (dw syntax flavor) and their lexer patterns, ported
// from inc/Parsing/ParserMode and inc/Parsing/ModeRegistry.php.

import { Lexer, PARA_BREAK, NWS, WS_CHARS, escapeRegex } from './lexer.ts';

export interface SyntaxPlugin {
  /** Plugin name; the lexer mode is plugin_<name>. */
  name: string;
  sort: number;
  /** DokuWiki getType(): container, baseonly, formatting, substition, protected, disabled, paragraphs */
  type: string;
  /** DokuWiki getPType(): normal, block or stack */
  ptype: 'normal' | 'block' | 'stack';
  connectTo(lexer: Lexer, mode: string): void;
  postConnect?(lexer: Lexer): void;
  allowedCategories?: string[];
}

export interface SyntaxConfig {
  smileys: string[];
  entities: string[];
  acronyms: string[];
  schemes: string[];
  typography: number;
  camelcase: boolean;
  plugins: SyntaxPlugin[];
}

const CAT = {
  container: ['listblock', 'table', 'gfm_listblock', 'gfm_table', 'gfm_quote', 'gfm_hr'],
  baseonly: ['header', 'gfm_header'],
  formatting: [
    'strong', 'emphasis', 'underline', 'monospace', 'subscript', 'superscript', 'deleted', 'footnote',
    'gfm_emphasis', 'gfm_emphasis_underscore', 'gfm_strong_underscore', 'gfm_emphasis_strong',
    'gfm_emphasis_strong_underscore', 'gfm_deleted', 'gfm_backtick_single', 'gfm_backtick_double',
  ],
  substition: [
    'acronym', 'smiley', 'wordblock', 'entity', 'camelcaselink', 'internallink', 'media', 'externallink',
    'linebreak', 'emaillink', 'windowssharelink', 'filelink', 'notoc', 'nocache', 'multiplyentity', 'quotes',
    'rss', 'gfm_link', 'gfm_media', 'gfm_escape', 'gfm_linebreak', 'gfm_html_entity',
  ],
  protected: ['preformatted', 'code', 'file', 'gfm_code', 'gfm_file'],
  disabled: ['unformatted'],
  paragraphs: ['eol'],
} as Record<string, string[]>;

interface Mode {
  name: string;
  sort: number;
  allowed?: string[];
  excludeSelf?: boolean;
  preConnect?(ctx: Ctx): void;
  connectTo?(L: Lexer, mode: string, ctx: Ctx): void;
  postConnect?(L: Lexer, ctx: Ctx): void;
}

interface Ctx {
  blockEolModes: Set<string>;
  config: SyntaxConfig;
}

function formatting(name: string, sort: number, entry: string, exit: string): Mode {
  return {
    name,
    sort,
    allowed: ['formatting', 'substition', 'disabled'],
    excludeSelf: true,
    connectTo(L, mode) {
      if (mode === name) return;
      L.addEntryPattern(entry, mode, name);
    },
    postConnect(L) {
      L.addExitPattern(exit, name);
      L.addCloserPattern(exit, name, PARA_BREAK);
    },
  };
}

function special(name: string, sort: number, pattern: string | ((ctx: Ctx) => string[])): Mode {
  return {
    name,
    sort,
    connectTo(L, mode, ctx) {
      const pats = typeof pattern === 'string' ? [pattern] : pattern(ctx);
      for (const p of pats) L.addSpecialPattern(p, mode, name);
    },
  };
}

const LTRS = '\\w';
const PUNC = '.:?\\-;,';

function externalPatterns(ctx: Ctx): string[] {
  const gunk = '/\\#~:.?+=&%@!\\-\\[\\]';
  const host = LTRS + PUNC;
  const any = LTRS + gunk + PUNC;
  const pats = ctx.config.schemes.map(
    (scheme) => `\\b(?i:${escapeRegex(scheme)})://[${any}]+?(?=[${PUNC}]*[^${any}])`,
  );
  pats.push(`(?<![/\\\\])\\b(?i:www?)\\.[${host}]+?\\.[${host}]+?[${any}]+?(?=[${PUNC}]*[^${any}])`);
  pats.push(`(?<![/\\\\])\\b(?i:ftp?)\\.[${host}]+?\\.[${host}]+?[${any}]+?(?=[${PUNC}]*[^${any}])`);
  return pats;
}

const ATEXT = "0-9a-zA-Z!#$%&'*+/=?^_`{|}~\\-";
export const EMAIL_PATTERN = `[${ATEXT}]+(?>(?:\\.[${ATEXT}]+)*)@(?>(?:(?i:[0-9a-z][0-9a-z-]*\\.))+)(?i:[a-z]{2,63})`;

const QUOTE_WS = `${WS_CHARS}/\\#~:+=&%@\\-\\x28\\x29\\]\\[{}><"'*_`;
const QUOTE_PUNC = ';,\\.?!';

const MODES: Mode[] = [
  {
    name: 'listblock',
    sort: 10,
    allowed: ['formatting', 'substition', 'disabled', 'protected'],
    preConnect(ctx) {
      ctx.blockEolModes.add('listblock');
    },
    connectTo(L, mode) {
      L.addEntryPattern('[ \\t]*\\n {2,}[\\-\\*]', mode, 'listblock');
      L.addEntryPattern('[ \\t]*\\n\\t{1,}[\\-\\*]', mode, 'listblock');
      L.addPattern('\\n {2,}[\\-\\*]', 'listblock');
      L.addPattern('\\n\\t{1,}[\\-\\*]', 'listblock');
    },
    postConnect(L) {
      L.addExitPattern('\\n', 'listblock');
    },
  },
  {
    name: 'preformatted',
    sort: 20,
    connectTo(L, mode) {
      L.addEntryPattern('\\n  (?![\\*\\-])', mode, 'preformatted');
      L.addEntryPattern('\\n\\t(?![\\*\\-])', mode, 'preformatted');
      L.addPattern('\\n  ', 'preformatted');
      L.addPattern('\\n\\t', 'preformatted');
    },
    postConnect(L) {
      L.addExitPattern('(?=\\n[^ \\t\\n])', 'preformatted');
      L.addExitPattern('\\n', 'preformatted');
    },
  },
  special('notoc', 30, '~~NOTOC~~'),
  special('nocache', 40, '~~NOCACHE~~'),
  special('header', 50, '(?<=\\n)[ \\t]*={2,}[^\\n]+={2,}[ \\t]*(?=\\n)'),
  {
    name: 'table',
    sort: 60,
    allowed: ['formatting', 'substition', 'disabled', 'protected'],
    preConnect(ctx) {
      ctx.blockEolModes.add('table');
    },
    connectTo(L, mode) {
      L.addEntryPattern('[\\t ]*\\n\\^', mode, 'table');
      L.addEntryPattern('[\\t ]*\\n\\|', mode, 'table');
    },
    postConnect(L) {
      L.addPattern('\\n\\^', 'table');
      L.addPattern('\\n\\|', 'table');
      L.addPattern('[\\t ]*:::[\\t ]*(?=[\\|\\^])', 'table');
      L.addPattern('[\\t ]+', 'table');
      L.addPattern('\\^', 'table');
      L.addPattern('\\|', 'table');
      L.addExitPattern('\\n', 'table');
    },
  },
  formatting('strong', 70, `\\*\\*(?=[^${WS_CHARS}*])`, `(?<=${NWS})\\*\\*`),
  formatting('emphasis', 80, `//(?=[^${WS_CHARS}/])`, `(?<=${NWS})//`),
  formatting('underline', 90, `__(?=[^${WS_CHARS}_])`, `(?<=${NWS})__`),
  formatting('monospace', 100, `\\x27\\x27(?=[^${WS_CHARS}\\x27])`, `(?<=${NWS})\\x27\\x27`),
  formatting('subscript', 110, `<sub>(?=${NWS})`, `(?<=${NWS})</sub>`),
  formatting('superscript', 120, `<sup>(?=${NWS})`, `(?<=${NWS})</sup>`),
  formatting('deleted', 130, `<del>(?=${NWS})`, `(?<=${NWS})</del>`),
  special('linebreak', 140, '\\x5C{2}(?:[ \\t]|(?=\\n))'),
  {
    name: 'footnote',
    sort: 150,
    allowed: ['container', 'formatting', 'substition', 'protected', 'disabled'],
    excludeSelf: true,
    connectTo(L, mode) {
      L.addEntryPattern('\\x28\\x28', mode, 'footnote');
    },
    postConnect(L) {
      L.addExitPattern('\\x29\\x29', 'footnote');
      L.addCloserPattern('\\x29\\x29', 'footnote');
    },
  },
  special('gfm_hr', 160, '\\n-{4,}(?=\\n)'),
  {
    name: 'unformatted',
    sort: 170,
    connectTo(L, mode) {
      L.addEntryPattern('<nowiki>(?=.*</nowiki>)', mode, 'unformatted');
      L.addEntryPattern('%%(?=.*%%)', mode, 'unformattedalt');
    },
    postConnect(L) {
      L.addExitPattern('</nowiki>', 'unformatted');
      L.addExitPattern('%%', 'unformattedalt');
      L.mapHandler('unformattedalt', 'unformatted');
    },
  },
  {
    name: 'code',
    sort: 200,
    connectTo(L, mode) {
      L.addEntryPattern('<code\\b(?=.*</code>)', mode, 'code');
    },
    postConnect(L) {
      L.addExitPattern('</code>', 'code');
    },
  },
  {
    name: 'file',
    sort: 210,
    connectTo(L, mode) {
      L.addEntryPattern('<file\\b(?=.*</file>)', mode, 'file');
    },
    postConnect(L) {
      L.addExitPattern('</file>', 'file');
    },
  },
  {
    name: 'gfm_quote',
    sort: 220,
    preConnect(ctx) {
      ctx.blockEolModes.add('gfm_quote');
    },
    connectTo(L, mode) {
      L.addSpecialPattern('(?:^|\\n)>[^\\n]*(?>(?:\\n>[^\\n]*)*)', mode, 'gfm_quote');
    },
  },
  special('smiley', 230, (ctx) => {
    if (!ctx.config.smileys.length) return [];
    return [ctx.config.smileys.map((s) => `(?<=\\W|^)${escapeRegex(s)}(?=\\W|$)`).join('|')];
  }),
  special('acronym', 240, (ctx) => {
    if (!ctx.config.acronyms.length) return [];
    const bound = '[\\x00-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7f]';
    const sorted = [...ctx.config.acronyms].sort((a, b) => b.length - a.length);
    return [`(?<=^|${bound})(?:${sorted.map(escapeRegex).join('|')})(?=${bound})`];
  }),
  special('entity', 260, (ctx) => {
    if (!ctx.config.entities.length) return [];
    return [ctx.config.entities.map(escapeRegex).join('|')];
  }),
  special('multiplyentity', 270, '(?<=\\b)(?:[1-9]|\\d{2,})[xX]\\d+(?=\\b)'),
  {
    name: 'quotes',
    sort: 280,
    connectTo(L, mode, ctx) {
      const ws = QUOTE_WS;
      const punc = QUOTE_PUNC;
      if (ctx.config.typography === 2) {
        L.addSpecialPattern(`(?<=^|[${ws}])'(?=[^${ws}${punc}])`, mode, 'singlequoteopening');
        L.addSpecialPattern(`(?<=^|[^${ws}]|[${punc}])'(?=$|[${ws}${punc}])`, mode, 'singlequoteclosing');
        L.addSpecialPattern(`(?<=^|[^${ws}${punc}])'(?=$|[^${ws}${punc}])`, mode, 'apostrophe');
      }
      L.addSpecialPattern(`(?<=^|[${ws}])"(?=[^${ws}${punc}])`, mode, 'doublequoteopening');
      L.addSpecialPattern('"', mode, 'doublequoteclosing');
    },
    postConnect(L) {
      for (const m of ['singlequoteopening', 'singlequoteclosing', 'apostrophe', 'doublequoteopening', 'doublequoteclosing']) {
        L.mapHandler(m, 'quotes');
      }
    },
  },
  special('camelcaselink', 290, '\\b[A-Z]+[a-z]+[A-Z][A-Za-z]*\\b'),
  special('internallink', 300, '\\[\\[.*?\\]\\](?!\\])'),
  special('rss', 310, '\\{\\{rss>[^\\}]+\\}\\}'),
  special('media', 320, '\\{\\{(?>(?:[^\\}]|(?:\\}[^\\}]))+)\\}\\}'),
  special('externallink', 330, externalPatterns),
  special('emaillink', 340, `<${EMAIL_PATTERN}>`),
  special('windowssharelink', 350, '\\\\\\\\\\w+?(?>(?:\\\\[\\w\\-$]+)+)'),
  special('filelink', 360, () => {
    const any = LTRS + '/\\#~:.?+=&%@!\\-' + PUNC;
    return [`\\b(?i:file)://[${any}]+?[${PUNC}]*[^${any}]`];
  }),
  {
    name: 'eol',
    sort: 370,
    connectTo(L, mode, ctx) {
      if (ctx.blockEolModes.has(mode)) return;
      L.addSpecialPattern('(?:^[ \\t]*)?\\n', mode, 'eol');
    },
  },
];

const BASE_ALLOWED = ['container', 'baseonly', 'paragraphs', 'formatting', 'substition', 'protected', 'disabled'];

/** Information about the configured modes, needed by the handlers. */
export interface ModeSetup {
  lexer: Lexer;
  blockEolModes: Set<string>;
  plugins: Map<string, SyntaxPlugin>;
  /** Mode names excluded (for sub-parsers) */
}

/**
 * Build a lexer with all dw-syntax modes connected, in DokuWiki's order.
 * excludeModes removes modes, used for the quote sub-parser.
 */
export function buildLexer(config: SyntaxConfig, excludeModes: string[] = []): ModeSetup {
  const categories: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(CAT)) categories[k] = [...v];

  const loaded: Mode[] = [];
  const pluginMap = new Map<string, SyntaxPlugin>();
  for (const p of config.plugins) {
    const name = `plugin_${p.name}`;
    (categories[p.type] ??= []).push(name);
    pluginMap.set(p.name, p);
    loaded.push({
      name,
      sort: p.sort,
      allowed: p.allowedCategories,
      connectTo: (L, mode) => p.connectTo(L, mode),
      postConnect: p.postConnect ? (L) => p.postConnect!(L) : undefined,
    });
  }
  const always = ['strong', 'subscript', 'superscript', 'footnote', 'eol', 'preformatted', 'gfm_quote', 'gfm_hr',
    'externallink', 'emaillink', 'windowssharelink', 'notoc', 'nocache', 'rss'];
  if (config.typography) always.push('quotes', 'multiplyentity');
  const dw = ['emphasis', 'deleted', 'code', 'header', 'linebreak', 'internallink', 'media', 'table', 'monospace',
    'unformatted', 'file', 'underline', 'listblock'];
  const data = ['smiley', 'acronym', 'entity'];
  if (config.camelcase) data.push('camelcaselink');
  for (const name of [...always, ...dw, ...data]) {
    const m = MODES.find((x) => x.name === name);
    if (!m) throw new Error(`unknown mode ${name}`);
    loaded.push(m);
  }
  const sorted = loaded
    .map((m, i) => ({ m, i }))
    .sort((a, b) => a.m.sort - b.m.sort || a.i - b.i)
    .map((x) => x.m)
    .filter((m) => !excludeModes.includes(m.name));

  const allowedOf = (m: Mode | null): Set<string> => {
    const cats = m === null ? BASE_ALLOWED : (m.allowed ?? []);
    const s = new Set<string>();
    for (const c of cats) for (const n of categories[c] ?? []) s.add(n);
    if (m?.excludeSelf) s.delete(m.name);
    return s;
  };

  const lexer = new Lexer('base', true);
  const ctx: Ctx = { blockEolModes: new Set(), config };
  for (const m of sorted) m.preConnect?.(ctx);
  const containers: { name: string; allowed: Set<string> }[] = [
    { name: 'base', allowed: allowedOf(null) },
    ...sorted.map((m) => ({ name: m.name, allowed: allowedOf(m) })),
  ];
  for (const m of sorted) {
    for (const cm of containers) {
      if (cm.allowed.has(m.name)) m.connectTo?.(lexer, cm.name, ctx);
    }
    m.postConnect?.(lexer, ctx);
  }
  return { lexer, blockEolModes: ctx.blockEolModes, plugins: pluginMap };
}

export const DEFAULT_SCHEMES = ['http', 'https', 'telnet', 'gopher', 'wais', 'ftp', 'ed2k', 'irc', 'ldap'];
