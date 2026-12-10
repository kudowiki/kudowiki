import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES } from './support/corpus.ts';
import {
  PhpArray, PhpFloat, formatPhpFloat, fromPlain, phpSerialize, phpSerializeBytes, phpUnserialize, toPlain,
  type PhpValue,
} from '../src/php/serialize.ts';

function php(code: string, input = ''): string {
  return execFileSync('php', ['-d', 'error_reporting=0', '-r', code], { input, encoding: 'utf8', maxBuffer: 1 << 28 });
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const unb64 = (s: string) => Buffer.from(s, 'base64');

test('serializes scalars and arrays exactly like PHP', () => {
  const cases: [string, unknown][] = [
    ['null', null],
    ['true', true],
    ['false', false],
    ['0', 0],
    ['-42', -42],
    ['PHP_INT_MAX', 9223372036854775807n],
    ['PHP_INT_MIN', -9223372036854775808n],
    ['1000000000000000000', 1e18],
    ['"äbc"', 'äbc'],
    ['"😀 \\"quoted\\"; }"', '😀 "quoted"; }'],
    ['""', ''],
    ['[]', []],
    ['[1, "a", null]', [1, 'a', null]],
    ['["1" => "a", "01" => "b", "-0" => "c", "x" => [true]]', { 1: 'a', '01': 'b', '-0': 'c', x: [true] }],
    ['[5 => 1, 2 => 2]', new Map([[5, 1], [2, 2]])],
    ['[-3 => "neg"]', { '-3': 'neg' }],
    ['["b" => 1, "a" => ["c" => 0.5]]', { b: 1, a: { c: 0.5 } }],
    ['[0 => 1, 2 => 2]', { 0: 1, 2: 2 }],
    ['1.5', 1.5],
    ['1.0', new PhpFloat(1)],
    ['1e25', 1e25],
  ];
  const expected = JSON.parse(php(`echo json_encode(array_map(fn($v) => base64_encode(serialize($v)), [${cases.map((c) => c[0]).join(',')}]));`));
  cases.forEach(([expr, value], i) => {
    assert.equal(b64(phpSerializeBytes(value)), expected[i], expr);
  });
});

test('float formatting matches serialize_precision=-1 and precision=14', () => {
  const floats = [0, -0, 0.1, 1, 100, 1e14, 1e15, 1e16, 1e17, 1e18, 123456789012345678, 1.5e17, 1e-4, 1e-5, 0.00012,
    1.23e-5, -2.5, 1e25, 1.2345e100, 5e-324, 2.2250738585072014e-308, 1.7976931348623157e308, Math.PI, -Math.E, 1 / 3,
    0.1 + 0.2, 123456.789, 99999999999999.99, 1e21, 4.35, 2 ** 60];
  const exprs = floats.map((f) => (Object.is(f, -0) ? '-0.0' : `floatval('${f.toPrecision(17)}')`));
  const out = JSON.parse(php(`echo json_encode(array_map(fn($f) => [serialize($f), (string)$f], [${exprs.join(',')}]));`));
  floats.forEach((f, i) => {
    assert.equal(`d:${formatPhpFloat(f)};`, out[i][0], String(f));
    assert.equal(formatPhpFloat(f, 14), out[i][1], String(f));
  });
});

test('unserialize -> serialize round-trips PHP-generated random data byte for byte', () => {
  const gen = `
    mt_srand(4711);
    function rstr($binary = true) {
      $pool = ['', 'a', 'ä', '€', '😀', '"', ';', '}', ':', "\\n", "\\0", 'abc', 'Ünïcødé', $binary ? "\\xff\\xfe" : 'x', '1', '01', '-1', '-0', ' 1', '1.5', '9223372036854775807', '9223372036854775808', 'ß:"x";'];
      $s = ''; $n = mt_rand(0, 4);
      for ($i = 0; $i < $n; $i++) $s .= $pool[mt_rand(0, count($pool) - 1)];
      return $s;
    }
    function rfloat() {
      $c = [0.0, -0.0, 0.1, 1.0, -2.5, 1e15, 1e16, 1e17, 1e-4, 1e-5, 1.5e300, 5e-324, INF, -INF, NAN, M_PI];
      if (mt_rand(0, 1)) return $c[mt_rand(0, count($c) - 1)];
      return mt_rand() / mt_getrandmax() * 10 ** mt_rand(-30, 30) * (mt_rand(0, 1) ? 1 : -1);
    }
    function rval($d) {
      switch (mt_rand(0, $d > 3 ? 5 : 8)) {
        case 0: return null;
        case 1: return (bool) mt_rand(0, 1);
        case 2: return [mt_rand(-1000, 1000), PHP_INT_MAX, PHP_INT_MIN, mt_rand(), -mt_rand() * 1000][mt_rand(0, 4)];
        case 3: return rfloat();
        case 4: case 5: return rstr();
        case 6: $a = []; $n = mt_rand(0, 5); for ($i = 0; $i < $n; $i++) $a[] = rval($d + 1); return $a;
        default:
          $a = []; $n = mt_rand(0, 6);
          for ($i = 0; $i < $n; $i++) $a[mt_rand(0, 2) ? rstr(false) : mt_rand(-5, 20)] = rval($d + 1);
          return $a;
      }
    }
    $out = [];
    for ($i = 0; $i < 3000; $i++) $out[] = base64_encode(serialize(rval(0)));
    echo json_encode($out);`;
  const samples: string[] = JSON.parse(php(gen));
  for (const s of samples) {
    const bytes = unb64(s);
    assert.equal(b64(phpSerializeBytes(phpUnserialize(bytes))), s, bytes.toString('latin1'));
  }
});

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('PHP reads TS-serialized random data and re-serializes it identically', () => {
  const rnd = mulberry32(99);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const view = new DataView(new ArrayBuffer(8));
  const rfloat = () => {
    view.setUint32(0, Math.floor(rnd() * 2 ** 32));
    view.setUint32(4, Math.floor(rnd() * 2 ** 32));
    return pick([view.getFloat64(0), rnd() * 10 ** Math.floor(rnd() * 40 - 20), Math.round(rnd() * 1e6) / 100]);
  };
  const rstr = () => Array.from({ length: Math.floor(rnd() * 4) }, () => pick(['a', 'ö', '日本', '🙂', '"', '";}', '0', '12', '-7', ' '])).join('');
  const rval = (d: number): PhpValue => {
    switch (Math.floor(rnd() * (d > 3 ? 6 : 8))) {
      case 0: return null;
      case 1: return rnd() < 0.5;
      case 2: return pick([Math.floor(rnd() * 2000) - 1000, 2 ** 53 - 1, 9223372036854775807n, -9223372036854775808n]);
      case 3: return new PhpFloat(rfloat());
      case 4: return rstr();
      case 5: return pick([Buffer.from([0xff, 0x00, 0x22]), Buffer.from([0xc3])]);
      default: {
        const a = new PhpArray();
        const n = Math.floor(rnd() * 6);
        for (let i = 0; i < n; i++) a.set(rnd() < 0.5 ? rstr() : Math.floor(rnd() * 30) - 5, rval(d + 1));
        return a;
      }
    }
  };
  const ours = Array.from({ length: 3000 }, () => b64(phpSerializeBytes(rval(0))));
  const theirs: string[] = JSON.parse(php(
    'echo json_encode(array_map(fn($s) => base64_encode(serialize(unserialize(base64_decode($s)))), json_decode(stream_get_contents(STDIN))));',
    JSON.stringify(ours),
  ));
  assert.deepEqual(theirs, ours);
});

const metaDirs = ['c3lingo/data/meta', 'c3lingo/data/media_meta'].map((d) => join(FIXTURES, d)).filter(existsSync);

test('fixture metadata files round-trip byte-identically and match PHP structure', { skip: metaDirs.length === 0 }, () => {
  const files = metaDirs.flatMap((d) => readdirSync(d, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.meta')).map((f) => join(d, f)));
  assert.ok(files.length > 0);
  const json: string[] = JSON.parse(php(
    'echo json_encode(array_map(fn($f) => json_encode(unserialize(file_get_contents($f), ["allowed_classes" => false])), json_decode(stream_get_contents(STDIN))));',
    JSON.stringify(files),
  ));
  files.forEach((f, i) => {
    const bytes = readFileSync(f);
    const value = phpUnserialize(bytes);
    assert.ok(phpSerializeBytes(value).equals(bytes), f);
    assert.deepEqual(toPlain(value), JSON.parse(json[i]), f);
  });
});

test('PhpArray keeps typed keys and order', () => {
  const v = phpUnserialize('a:3:{s:1:"b";i:1;i:1;s:1:"x";s:1:"a";a:0:{}}');
  assert.ok(v instanceof PhpArray);
  assert.deepEqual([...v.keys()], ['b', 1, 'a']);
  assert.equal(v.get('1'), 'x');
  assert.equal(phpSerialize(v), 'a:3:{s:1:"b";i:1;i:1;s:1:"x";s:1:"a";a:0:{}}');
  assert.deepEqual(toPlain(v), { 1: 'x', b: 1, a: [] });
  const list = new PhpArray().push('a').push('b');
  assert.ok(list.isList());
  assert.deepEqual(toPlain(list), ['a', 'b']);
});

test('non-UTF-8 strings survive as bytes', () => {
  const input = Buffer.from('a:1:{i:0;s:2:"\xff\xfe";}', 'latin1');
  const v = phpUnserialize(input) as PhpArray;
  assert.ok(v.get(0) instanceof Uint8Array);
  assert.ok(phpSerializeBytes(v).equals(input));
});

test('fromPlain coerces numeric string keys and number types like PHP', () => {
  const v = fromPlain({ a: 1, '7': 2.5, '07': [1e30] }) as PhpArray;
  assert.deepEqual([...v.keys()], [7, 'a', '07']);
  assert.ok(v.get(7) instanceof PhpFloat);
  assert.equal(phpSerialize(v), 'a:3:{i:7;d:2.5;s:1:"a";i:1;s:2:"07";a:1:{i:0;d:1.0E+30;}}');
});

test('rejects objects, references and malformed input', () => {
  for (const bad of ['O:8:"stdClass":0:{}', 'a:1:{i:0;R:1;}', 's:5:"abc";', 'i:1', 'a:2:{i:0;i:1;}', 'i:1;x', 'd:1x;', 'b:2;']) {
    assert.throws(() => phpUnserialize(bad), /unserialize/, bad);
  }
  assert.throws(() => phpSerialize(new Date()), /unsupported/);
});
