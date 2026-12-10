// Round-trip check: markup -> document -> markup must be byte-identical.
// Usage: node scripts/roundtrip.ts [--attic] [--fuzz N SEED] [--show N]

import { loadCorpus, syntaxConfig } from '../test/support/corpus.ts';
import { fuzzDocs } from '../test/support/fuzz.ts';
import { parseDoc } from '../src/markup/doc.ts';
import { serializeDoc } from '../src/markup/serialize.ts';
import { schema } from '../src/markup/schema.ts';
import { Node } from 'prosemirror-model';
const viaPM = process.argv.includes('--pm');

const arg = (name: string) => process.argv.indexOf(name);
const fz = arg('--fuzz');
const corpus = fz > 0 ? fuzzDocs(Number(process.argv[fz + 1]), Number(process.argv[fz + 2] ?? 1)) : loadCorpus({ attic: arg('--attic') > 0 });
const show = arg('--show') > 0 ? Number(process.argv[arg('--show') + 1]) : 3;
const config = syntaxConfig();
let fail = 0;
const kinds = new Map<string, number>();
const count = (n: any) => {
  if (n.type === 'raw_block' || n.type === 'raw_inline') kinds.set(`${n.type}:${n.attrs.kind ?? ''}`, (kinds.get(`${n.type}:${n.attrs.kind ?? ''}`) ?? 0) + 1);
  for (const c of n.content ?? []) count(c);
};
for (const [name, text] of corpus) {
  let out: string;
  let doc: any;
  try {
    doc = parseDoc(text, config);
    if (viaPM) {
      const pm = Node.fromJSON(schema, doc);
      pm.check();
      doc = pm.toJSON();
    }
    out = serializeDoc(doc);
  } catch (e) {
    out = `ERROR ${(e as Error).stack}`;
  }
  if (doc) count(doc);
  if (out !== text) {
    if (fail++ < show) {
      let i = 0;
      while (i < text.length && text[i] === out[i]) i++;
      console.log(`--- ${name} differs at ${i}`);
      console.log('  in :', JSON.stringify(text.slice(Math.max(0, i - 40), i + 60)));
      console.log('  out:', JSON.stringify(out.slice(Math.max(0, i - 40), i + 60)));
    }
  }
}
console.log(`${corpus.size - fail}/${corpus.size} round-trip identical; raw nodes:`, Object.fromEntries(kinds));
process.exit(fail ? 1 : 0);
