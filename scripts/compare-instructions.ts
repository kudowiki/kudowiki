// Compare kudowiki's instruction lists with stock DokuWiki for the corpus.
// Usage: node scripts/compare-instructions.ts [--attic] [--show N]

import { loadCorpus, syntaxConfig, dw } from '../test/support/corpus.ts';
import { parseToCalls, type Call } from '../src/markup/handler.ts';
import { fuzzDocs } from '../test/support/fuzz.ts';

const attic = process.argv.includes('--attic');
const showIdx = process.argv.indexOf('--show');
const show = showIdx > 0 ? Number(process.argv[showIdx + 1]) : 3;
const fuzzIdx = process.argv.indexOf('--fuzz');
const corpus = fuzzIdx > 0 ? fuzzDocs(Number(process.argv[fuzzIdx + 1]), Number(process.argv[fuzzIdx + 2] ?? 1)) : loadCorpus({ attic });
const config = syntaxConfig();
const ref = dw('instructions', Object.fromEntries(corpus));

function byteMap(doc: string): Int32Array {
  const m = new Int32Array(doc.length + 1);
  let b = 0;
  for (let i = 0; i < doc.length; i++) {
    m[i] = b;
    const c = doc.charCodeAt(i);
    if (c < 0x80) b += 1;
    else if (c < 0x800) b += 2;
    else if (c >= 0xd800 && c < 0xdc00) { b += 4; m[++i] = b - 2; }
    else b += 3;
  }
  m[doc.length] = b;
  return m;
}

function zeroPos(x: any[]): any[] {
  let args = x[1];
  if (x[0] === 'header' || x[0] === 'table_open') args = [...args.slice(0, -1), 0];
  if ((x[0] === 'table_close' || x[0] === 'table_end') && args.length) args = [0];
  if (x[0] === 'nest') args = [args[0].map(zeroPos)];
  return [x[0], args, 0];
}

function norm(calls: Call[], map: Int32Array | null): any[] {
  return calls.map((c) => {
    let args = c[1];
    if (c[0] === 'plugin') args = [args[0], args[2], args[3]];
    // positions inside quote bodies are offsets into the stripped body, not the page
    if (c[0] === 'nest') return ['nest', [norm(args[0], null).map(zeroPos)], 0];
    if (map && c[0] === 'header') args = [args[0], args[1], map[args[2]]];
    if (map && c[0] === 'table_open') args = [args[0], args[1], map[args[2]]];
    if (map && c[0] === 'table_close' && args.length) args = [map[args[0]]];
    return [c[0], args, map ? map[c[2]] : c[2]];
  });
}

let fail = 0;
let shown = 0;
for (const [name, text] of corpus) {
  const doc = '\n' + text.replace(/\r\n/g, '\n') + '\n';
  const mine = JSON.stringify(norm(parseToCalls(text, config), byteMap(doc)));
  const theirs = JSON.stringify(norm(ref[name], null));
  if (mine !== theirs) {
    fail++;
    if (shown++ < show) {
      const a = norm(parseToCalls(text, config), byteMap(doc));
      const b = norm(ref[name], null);
      let i = 0;
      while (i < a.length && JSON.stringify(a[i]) === JSON.stringify(b[i])) i++;
      console.log(`--- ${name}: first difference at call ${i}`);
      if (name.startsWith('fuzz')) console.log('  input :', JSON.stringify(text));
      console.log('  mine  :', JSON.stringify(a.slice(Math.max(0, i - 1), i + 3)).slice(0, 600));
      console.log('  theirs:', JSON.stringify(b.slice(Math.max(0, i - 1), i + 3)).slice(0, 600));
    }
  }
}
console.log(`${corpus.size - fail}/${corpus.size} identical`);
process.exit(fail ? 1 : 0);
