<?php
// Reference harness: boots a stock DokuWiki and answers queries as JSON.
// Usage: php compat/dw.php <dokuwiki-root> <command> [args...]
// Commands read further input as JSON from stdin where noted.
if ($argc < 3) {
    fwrite(STDERR, "usage: dw.php <root> <command>\n");
    exit(2);
}
define('DOKU_INC', rtrim($argv[1], '/') . '/');
define('NOSESSION', 1);
if (!defined('DOKU_NOGZIP')) define('DOKU_NOGZIP', 1);
chdir(DOKU_INC);
require_once DOKU_INC . 'inc/init.php';
ini_set('display_errors', 'stderr');
// NOSESSION skips auth_setup() in init.php; load the auth backend and ACL ourselves
auth_setup();

$cmd = $argv[2];
$in = json_decode(stream_get_contents(STDIN) ?: 'null', true);
$out = null;

switch ($cmd) {
    case 'instructions':
        // stdin: {"name": "wikitext", ...} -> {"name": instructions}
        $out = [];
        foreach ($in as $name => $text) {
            $out[$name] = p_get_instructions($text);
        }
        break;
    case 'xhtml':
        $out = [];
        // stdin: {pageid: text|null}; null renders the stored page
        foreach ($in as $name => $text) {
            global $ID;
            $ID = cleanID($name);
            if ($text === null) $text = rawWiki($ID);
            $info = [];
            $out[$name] = p_render('xhtml', p_get_instructions($text), $info);
        }
        break;
    case 'revisions':
        // stdin: [id, ...] -> {id: [revinfo...]}
        $out = [];
        foreach ($in as $id) {
            $log = new \dokuwiki\ChangeLog\PageChangeLog($id);
            $revs = $log->getRevisions(-1, 1000);
            $cur = $log->getCurrentRevisionInfo();
            $out[$id] = ['current' => $cur, 'revisions' => array_map(fn($r) => $log->getRevisionInfo($r), $revs),
                'text' => rawWiki($id), 'exists' => page_exists($id)];
        }
        break;
    case 'rawrev':
        // stdin: [[id, rev], ...]
        $out = [];
        foreach ($in as [$id, $rev]) $out[] = rawWiki($id, $rev);
        break;
    case 'meta':
        $out = [];
        foreach ($in as $id) $out[$id] = p_read_metadata($id);
        break;
    case 'login':
        // stdin: [[user, pass], ...] -> [bool, ...]
        global $auth;
        $out = [];
        foreach ($in as [$u, $p]) $out[] = (bool)$auth->checkPass($u, $p);
        break;
    case 'acl':
        // stdin: [[id, user, [groups]], ...] -> [level, ...]
        $out = [];
        // %USER%/%GROUP% rules expand for the logged-in user, so log in as each one
        global $AUTH_ACL, $USERINFO;
        foreach ($in as [$id, $u, $g]) {
            if ($u === '') unset($_SERVER['REMOTE_USER']); else $_SERVER['REMOTE_USER'] = $u;
            $INPUT = new \dokuwiki\Input\Input();
            $USERINFO = $u === '' ? null : ['grps' => $g];
            $AUTH_ACL = auth_loadACL();
            $out[] = auth_aclcheck($id, $u, $g);
        }
        break;
    case 'lock':
        // stdin: [[id, user], ...] -> checklock result as that user
        $out = [];
        foreach ($in as [$id, $u]) {
            $_SERVER['REMOTE_USER'] = $u;
            $INPUT = new \dokuwiki\Input\Input();
            $out[] = checklock($id);
        }
        break;
    case 'cleanid':
        $out = [];
        foreach ($in as $raw) $out[] = cleanID($raw);
        break;
    case 'wikifn':
        $out = [];
        foreach ($in as $id) $out[] = wikiFN($id);
        break;
    case 'save':
        // stdin: {id, text, summary, minor, user}
        $_SERVER['REMOTE_USER'] = $in['user'];
        $_SERVER['REMOTE_ADDR'] = '127.0.0.1';
        $INPUT = new \dokuwiki\Input\Input();
        saveWikiText($in['id'], $in['text'], $in['summary'], $in['minor'] ?? false);
        $out = true;
        break;
    case 'rewrite':
        // stdin: [{id, origin, pages: [[src,dst]...], media: [...], text}, ...] -> [text, ...]
        $rw = plugin_load('helper', 'move_rewrite');
        $out = [];
        foreach ($in as $job) {
            p_set_metadata($job['id'], ['plugin_move' => ['origin' => $job['origin'], 'pages' => $job['pages'], 'media' => $job['media']]], false, true);
            $out[] = $rw->rewrite($job['id'], $job['text']);
            p_set_metadata($job['id'], ['plugin_move' => []], false, true);
        }
        break;
    case 'move':
        // stdin: {src, dst, user, read: [ids]} -> movePage, then read pages to run the lazy rewrites
        $_SERVER['REMOTE_USER'] = $in['user'];
        $_SERVER['REMOTE_ADDR'] = '127.0.0.1';
        $INPUT = new \dokuwiki\Input\Input();
        $USERINFO = $auth->getUserData($in['user']);
        $all = [];
        search($all, $conf['datadir'], 'search_allpages', []);
        foreach ($all as $p) (new \dokuwiki\Search\Indexer())->addPage($p['id'], true);
        $ok = plugin_load('helper', 'move_op')->movePage($in['src'], $in['dst']);
        foreach ($in['read'] as $rid) rawWiki($rid);
        $out = ['ok' => $ok, 'msg' => array_column($GLOBALS['MSG'] ?? [], 'msg')];
        break;
    case 'conf':
        $out = $conf;
        break;
    default:
        fwrite(STDERR, "unknown command $cmd\n");
        exit(2);
}
echo json_encode($out, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
