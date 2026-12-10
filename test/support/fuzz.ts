// Random DokuWiki-ish documents built from syntax fragments, for differential tests.

const FRAGMENTS = [
  '**', '//', '__', "''", '<sub>', '</sub>', '<sup>', '</sup>', '<del>', '</del>', '%%', '<nowiki>', '</nowiki>',
  '[[', ']]', '[[page]]', '[[ns:page|Title]]', '[[wp>Foo]]', '[[#anchor]]', '[[http://x.org|X]]', '[[a|{{img.png}}]]',
  '{{', '}}', '{{ img.png?200|cap }}', '{{ns:file.pdf}}', '{{rss>http://x.org/feed 5}}', '((', '))',
  '\n', '\n', '\n', '\n\n', '\n  * ', '\n  - ', '\n    * ', '\n\t* ', '\n  ', '\n\t', '\n^ ', '\n| ', ' ^ ', ' | ', '|', '^',
  ' ::: ', '\n====== Head ======\n', '\n=== h3 ===\n', '==', '<code>', '</code>', '<code php>', '<file txt a.txt>',
  '</file>', '\n> ', '\n>> ', '\n----\n', '\\\\ ', '\\\\', 'http://example.org/a?b=1', 'www.example.com', '<a@b.de>',
  '\\\\srv\\share', 'file://x/y', '~~NOTOC~~', '~~NOCACHE~~', '"', "'", '->', '<=>', ':-)', 'FIXME', '640x480', '(c)',
  'word', 'words here', 'äöü ß', ' ', '  ', '\t', '<nspages ns -h1>', '~~INFO:syntaxmodes~~', 'CamelCase', '...',
  '\n  \n', 'x', '*', '/', '_', ':', '#', '>', '<', '=',
];

export function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function fuzzDocs(n: number, seed = 1): Map<string, string> {
  const r = rng(seed);
  const out = new Map<string, string>();
  for (let i = 0; i < n; i++) {
    const len = 1 + Math.floor(r() * 60);
    let s = '';
    for (let k = 0; k < len; k++) s += FRAGMENTS[Math.floor(r() * FRAGMENTS.length)];
    out.set(`fuzz-${seed}-${i}`, s);
  }
  return out;
}
