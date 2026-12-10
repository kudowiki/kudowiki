import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES } from './support/corpus.ts';
import { localPhpHeader, parsePhpAssignments, writeLocalPhp } from '../src/php/config.ts';

function php(code: string, input = ''): string {
  return execFileSync('php', ['-d', 'error_reporting=0', '-d', 'date.timezone=UTC', '-r', code], { input, encoding: 'utf8' });
}

/** PHP's own evaluation of $variable after running each source, as JSON-decoded values. */
function phpEval(items: { source: string; variable: string }[]): any[] {
  const code = `
    function run($source, $variable) { ob_start(); eval('?>' . $source); ob_end_clean(); return $$variable ?? []; }
    echo json_encode(array_map(fn($i) => run($i->source, $i->variable), json_decode(stream_get_contents(STDIN))));`;
  return JSON.parse(php(code, JSON.stringify(items)));
}

const asObject = (v: any) => (Array.isArray(v) ? { ...v } : v);

const C3 = join(FIXTURES, 'c3lingo/conf');
const DW = join(FIXTURES, 'dw-dl/dokuwiki-2026-07-14d');
const haveFixtures = existsSync(C3) && existsSync(DW);

test('real config files evaluate like PHP', { skip: !haveFixtures }, () => {
  const files: [string, string][] = [
    ...['dokuwiki.php', 'local.php', 'local.protected.php'].map((f): [string, string] => [join(C3, f), 'conf']),
    ...['plugins.php', 'plugins.local.php', 'plugins.required.php'].map((f): [string, string] => [join(C3, f), 'plugins']),
    [join(DW, 'conf/dokuwiki.php'), 'conf'],
    [join(DW, 'conf/plugins.php'), 'plugins'],
    [join(DW, 'conf/plugins.required.php'), 'plugins'],
    [join(DW, 'conf/mysql.conf.php.example'), 'conf'],
    [join(DW, 'conf/mediameta.php'), 'fields'],
  ];
  for (const plugin of readdirSync(join(DW, 'lib/plugins'))) {
    const f = join(DW, 'lib/plugins', plugin, 'conf/default.php');
    if (existsSync(f)) files.push([f, 'conf']);
  }
  const items = files.map(([f, variable]) => ({ source: readFileSync(f, 'utf8'), variable }));
  const expected = phpEval(items);
  items.forEach((item, i) => {
    assert.deepEqual(parsePhpAssignments(item.source, item.variable), asObject(expected[i]), files[i][0]);
  });
  const conf = parsePhpAssignments(items[0].source, 'conf');
  assert.equal(conf.dmode, 493);
  assert.equal(conf.locktime, 900);
  assert.deepEqual(conf.trustedproxies.slice(0, 2), ['::1', 'fe80::/10']);
});

test('expressions, strings and statements evaluate like PHP', () => {
  const source = String.raw`<html>ignored <?php
# hash comment
// line comment
/* block
   comment */
$conf['sq'] = 'it\'s a \\ back\slash \n';
$conf['dq'] = "tab\there\nnl \"q\" \$x \x41\101\u{1F600} \q \\ \e\v\f\r";
$conf['utf8'] = "\xc3\xa4" . 'Über';
$conf['octal'] = 0755;
$conf['octal2'] = 0o17;
$conf['hex'] = 0x1F;
$conf['bin'] = 0b101;
$conf['under'] = 1_000_000;
$conf['float'] = 1.5e3;
$conf['frac'] = .25;
$conf['math'] = 2 + 3 * 4 - 10 / 4;
$conf['pow'] = -2 ** 2 + 2 ** 3 ** 2;
$conf['mod'] = -7 % 3;
$conf['bits'] = (0xff & ~0x0f) | 1 << 4 ^ 3;
$conf['paren'] = (1 + 2) * 3;
$conf['concat'] = 'a' . 1 + 2 . 'b' . 0.1 + 0.2 . true . false . null;
$conf['floatstr'] = 'x' . 1/3 . 'y' . 1e20 . 'z' . 2.0;
$conf['bools'] = [TRUE, False, NULL, true];
$conf['list'] = array('a', 'b', /* inline */ 'c',);
$conf['map'] = ['x' => 1, 5 => 'five', 'y', '7' => 'seven', 'nested' => array('k' => [1, [2]])];
$conf['nested']['a']['b'] = 'deep';
$conf['nested']['a']['c'] = 2;
$conf['append'][] = 'first';
$conf['append'][] = 'second';
$conf['self'] = $conf['sq'] . '!';
$conf['selfarr'] = $conf['list'];
$conf['list'][] = 'd';
$conf['overwrite'] = 1;
$conf['overwrite'] = 2;
$conf[3] = 'int key';
$conf['empty'] = '';
$conf['emptyarr'] = array();
if ($foo) { $conf['skipped'] = 1; }
$conf['after_if'] = 'kept';
define('X', 1);
$other['x'] = 1;
$conf['unknown_const'] = SOME_CONSTANT;
$conf['interp'] = "hello $name";
$conf['compound'] .= 'x';
$conf['last'] = 'end' ?>
trailing html
<?php $conf['reopened'] = "yes";
`;
  const [expected] = phpEval([{ source: source.replace("$conf['unknown_const'] = SOME_CONSTANT;\n", '').replace(`$conf['interp'] = "hello $name";\n`, '').replace("$conf['compound'] .= 'x';\n", ''), variable: 'conf' }]);
  assert.deepEqual(parsePhpAssignments(source, 'conf'), expected);
});

test('missing variable yields an empty object', () => {
  assert.deepEqual(parsePhpAssignments("<?php\n$plugins['x'] = 1;\n", 'conf'), {});
  assert.deepEqual(parsePhpAssignments("<?php\n$plugins[0] = 1;\n", 'plugins'), { 0: 1 });
});

test('writeLocalPhp reproduces a config-manager-written local.php', { skip: !haveFixtures }, () => {
  const source = readFileSync(join(C3, 'local.php'), 'utf8');
  const header = source.slice(0, source.indexOf('$conf'));
  assert.equal(writeLocalPhp(parsePhpAssignments(source, 'conf'), header), source);
});

test('writeLocalPhp output evaluates back to the same settings in PHP', () => {
  const conf = {
    title: "It's a \\ wiki",
    tagline: 'line1\r\nline2\rline3',
    useacl: true,
    rememberme: false,
    recent: 20,
    ratio: 0.1 + 0.2,
    userewrite: '1',
    unicode: 'Ünïcødé 😀',
    disableactions: ['register', "o'clock", 5],
    skipped: null,
    plugin: { gitbacked: { repoPath: './data/gitrepo', pushAfterCommit: 1 }, move: { allowrename: '@team' } },
  };
  const out = writeLocalPhp(conf, localPhpHeader('admin', new Date(Date.UTC(2026, 0, 3, 13, 42, 7))));
  assert.match(out, /^<\?php\n\/\*\n \* Dokuwiki's Main Configuration File - Local Settings\n/);
  assert.ok(out.includes(" * Run for user: admin\n * Date: Sat, 03 Jan 2026 13:42:07 +0000\n */\n\n$conf['title'] = 'It\\'s a \\\\ wiki';\n"));
  assert.ok(out.includes("$conf['plugin']['gitbacked']['repoPath'] = './data/gitrepo';\n"));
  assert.ok(out.includes("$conf['disableactions'] = array('register', 'o\\'clock', '5');\n"));
  assert.ok(out.includes("$conf['ratio'] = 0.3;\n"));
  const [evaluated] = phpEval([{ source: out, variable: 'conf' }]);
  const { skipped, ...written } = conf;
  assert.deepEqual(evaluated, {
    ...written,
    tagline: 'line1\nline2\nline3',
    useacl: 1,
    rememberme: 0,
    ratio: 0.3,
    disableactions: ['register', "o'clock", '5'],
  }, 'PHP sees the written values');
  assert.deepEqual(parsePhpAssignments(out, 'conf'), evaluated);
});

test('localPhpHeader date matches PHP date("r") in UTC', () => {
  const ts = 1767447727;
  assert.equal(localPhpHeader('x', new Date(ts * 1000)).split('\n')[5], ` * Date: ${php(`echo date('r', ${ts});`)}`);
});
