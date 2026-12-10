import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { Node } from 'prosemirror-model';
import { loadCorpus, syntaxConfig, dw, DWREF } from './support/corpus.ts';
import { fuzzDocs } from './support/fuzz.ts';
import { parseDoc, type PMNode } from '../src/markup/doc.ts';
import { serializeDoc, serializeChecked } from '../src/markup/serialize.ts';
import { parseToCalls } from '../src/markup/handler.ts';
import { schema } from '../src/markup/schema.ts';

const config = syntaxConfig();
const haveFixtures = existsSync(DWREF);

test('round trip is byte-identical for every fixture page and revision', { skip: !haveFixtures }, () => {
  const failures: string[] = [];
  for (const [name, text] of loadCorpus({ attic: true })) {
    const viaPM = Node.fromJSON(schema, parseDoc(text, config));
    viaPM.check();
    if (serializeDoc(viaPM.toJSON()) !== text) failures.push(name);
  }
  assert.deepEqual(failures, []);
});

test('round trip is byte-identical for fuzzed documents', () => {
  for (const seed of [11, 12]) {
    for (const [name, text] of fuzzDocs(1500, seed)) {
      const viaPM = Node.fromJSON(schema, parseDoc(text, config));
      assert.equal(serializeDoc(viaPM.toJSON()), text, name);
    }
  }
});

test('instructions match stock DokuWiki for the fixture corpus', { skip: !haveFixtures }, () => {
  const corpus = loadCorpus();
  const ref = dw('instructions', Object.fromEntries(corpus));
  const strip = (calls: any[]): any[] =>
    calls.map((c) => [c[0], c[0] === 'nest' ? [strip(c[1][0])] : c[0] === 'plugin' ? [c[1][0], c[1][3]] :
      ['header', 'table_open', 'table_close'].includes(c[0]) ? [] : c[1]]);
  for (const [name, text] of corpus) assert.deepEqual(strip(parseToCalls(text, config)), strip(ref[name]), name);
});

test('CRLF files round trip', () => {
  const text = 'a\r\n\r\n  * b\r\n  * c\r\n';
  assert.equal(serializeDoc(parseDoc(text, config)), text);
});

// --- edits ---

function para(content: PMNode[], sep: string | null = null): PMNode {
  return { type: 'paragraph', attrs: { sep }, content };
}

test('typed markup characters are escaped', () => {
  const doc: PMNode = { type: 'doc', attrs: { trail: '\n' }, content: [para([{ type: 'text', text: 'use **stars** and [[x]]' }])] };
  const out = serializeChecked(doc, config);
  const back = parseDoc(out, config);
  assert.equal(back.content!.length, 1);
  assert.deepEqual(back.content![0].content!.map((n) => n.marks?.map((m) => m.type) ?? []), [['nowiki']]);
});

test('new bold with trailing space keeps the space outside', () => {
  const doc: PMNode = {
    type: 'doc',
    content: [para([{ type: 'text', text: 'a ' }, { type: 'text', text: 'bold ', marks: [{ type: 'strong' }] }, { type: 'text', text: 'b' }])],
  };
  assert.equal(serializeChecked(doc, config), 'a **bold** b');
});

test('editing one word keeps the rest of the source unchanged', () => {
  const src = '====== Title ======\n\nSome  text   with odd   spacing.\n\n^ A  ^ B ^\n|  x  | y |\n';
  const doc = parseDoc(src, config);
  const p = doc.content![1];
  p.content![0].text = p.content![0].text!.replace('odd', 'even');
  assert.equal(serializeChecked(doc, config), src.replace('odd', 'even'));
});

test('a split paragraph gets a blank line separator', () => {
  const doc = parseDoc('first\n\nsecond', config);
  doc.content!.splice(1, 0, para([{ type: 'text', text: 'middle' }], ''));
  assert.equal(serializeChecked(doc, config), 'first\n\nmiddle\n\nsecond');
});

test('new list items and changed depth serialize as DokuWiki lists', () => {
  const doc = parseDoc('  * one\n  * two\n', config);
  const list = doc.content![0];
  list.content!.push({ type: 'list_item', attrs: { indent: '    ', bullet: '-', pre: ' ' }, content: [{ type: 'text', text: 'three' }] });
  assert.equal(serializeChecked(doc, config), '  * one\n  * two\n    - three\n');
});

test('heading level change rewrites the = runs', () => {
  const doc = parseDoc('== Small ==\n', config);
  doc.content![0].attrs!.level = 1;
  assert.equal(serializeChecked(doc, config), '====== Small ======\n');
});

test('table cell alignment change regenerates padding', () => {
  const doc = parseDoc('| a | b |\n', config);
  doc.content![0].content![0].content![0].attrs!.align = 'right';
  assert.equal(serializeChecked(doc, config), '|  a | b |\n');
});

test('rowspan and colspan survive', () => {
  const src = '^ h1 ^ h2 ^ h3 ^\n| a  | b       ||\n| c  | :::  | d |\n';
  const doc = parseDoc(src, config);
  assert.equal(serializeDoc(doc), src);
});
