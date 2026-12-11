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
    case 'saveconf':
        // stdin: {user} -> rewrites conf/local.php through the config manager as that user
        $_SERVER['REMOTE_USER'] = $in['user'];
        (new \dokuwiki\plugin\config\core\Configuration())->save();
        $out = true;
        break;
    case 'rpc':
        // stdin: {index?: bool, requests: [{body, path?, method?, ctype?, session?, user? | headers?}]}
        // Each request goes through JsonRpcServer::serve() like lib/exe/jsonrpc.php. With 'user' the
        // request runs as that user (or anonymous for ''); otherwise auth_setup() sees the headers
        // (Authorization: Basic/Bearer, X-DokuWiki-Token). -> [{status, body, user}, ...]
        if (!empty($in['index'])) {
            $all = [];
            search($all, $conf['datadir'], 'search_allpages', ['skipacl' => true]);
            foreach ($all as $p) (new \dokuwiki\Search\Indexer())->addPage($p['id'], true);
        }
        global $USERINFO, $AUTH_ACL;
        $out = [];
        foreach ($in['requests'] as $r) {
            foreach (array_keys($_SERVER) as $k) {
                if (str_starts_with($k, 'HTTP_') || str_starts_with($k, 'PHP_AUTH_')) unset($_SERVER[$k]);
            }
            unset($_SERVER['REMOTE_USER']);
            $USERINFO = null;
            $_COOKIE = $_REQUEST = $_GET = $_POST = [];
            $_SERVER['REMOTE_ADDR'] = '127.0.0.1';
            $_SERVER['REQUEST_METHOD'] = $r['method'] ?? 'POST';
            $_SERVER['CONTENT_TYPE'] = $r['ctype'] ?? 'application/json';
            $_SERVER['PATH_INFO'] = $r['path'] ?? '';
            foreach ($r['headers'] ?? [] as $k => $v) $_SERVER['HTTP_' . strtoupper(str_replace('-', '_', $k))] = $v;
            if (session_status() !== PHP_SESSION_ACTIVE) session_id($r['session'] ?? 'harnesssession');
            $INPUT = new \dokuwiki\Input\Input();
            if (array_key_exists('user', $r)) {
                if ($r['user'] !== '') {
                    $_SERVER['REMOTE_USER'] = $r['user'];
                    $USERINFO = $auth->getUserData($r['user']);
                }
                $AUTH_ACL = auth_loadACL();
            } else {
                auth_setup();
            }
            http_response_code(200);
            $server = new \dokuwiki\Remote\JsonRpcServer();
            try {
                $res = $server->serve($r['body']);
            } catch (\Exception $e) {
                $res = $server->returnError($e);
            } catch (\Error $e) {
                // a PHP fatal error: jsonrpc.php answers 500 without a JSON body
                $out[] = ['status' => 500, 'body' => null, 'fatal' => $e->getMessage(), 'user' => $_SERVER['REMOTE_USER'] ?? ''];
                continue;
            }
            $out[] = ['status' => http_response_code(), 'body' => json_decode(json_encode($res, JSON_THROW_ON_ERROR)), 'user' => $_SERVER['REMOTE_USER'] ?? ''];
        }
        break;
    case 'jwt':
        // stdin: [user, ...] -> [token, ...] as issued on the profile page
        $out = [];
        foreach ($in as $u) $out[] = \dokuwiki\JWT::fromUser($u)->getToken();
        break;
    case 'account':
        // stdin: {act, get?, post?, id?, user?, ...} -> {ok, res, out, msg}
        // One request from 127.0.0.1 to the account code (register(), act_resendpwd(), the preregister
        // and captcha plugins). Mail goes through PHP's mail(): run php with -d sendmail_path=... to capture it.
        global $ID, $ACT, $USERINFO;
        $_SERVER['REMOTE_ADDR'] = '127.0.0.1';
        $_GET = $in['get'] ?? [];
        $_POST = $in['post'] ?? [];
        $_REQUEST = array_merge($_GET, $_POST);
        $_SERVER['REQUEST_METHOD'] = $_POST ? 'POST' : 'GET';
        if (!empty($in['user'])) {
            $_SERVER['REMOTE_USER'] = $in['user'];
            $USERINFO = $auth->getUserData($in['user']);
        }
        $INPUT = new \dokuwiki\Input\Input();
        $ID = $in['id'] ?? $conf['start'];
        $ok = null;
        $res = null;
        ob_start();
        switch ($in['act']) {
            case 'register':
                $ok = register();
                break;
            case 'preregister':
                // the POST of the register form that the plugin turned into do=preregistercheck
                $ACT = 'preregistercheck';
                $evt = new \dokuwiki\Extension\Event('TPL_ACT_UNKNOWN', $ACT);
                plugin_load('action', 'preregister')->process_preregister_check($evt, null);
                break;
            case 'prereg_confirm':
                plugin_load('action', 'preregister')->process_registration($in['prereg']);
                break;
            case 'resendpwd':
                $ok = act_resendpwd();
                break;
            case 'captcha_html':
                $res = plugin_load('helper', 'captcha')->getHTML();
                break;
            case 'captcha_code':
                $h = plugin_load('helper', 'captcha');
                $res = $h->generateCaptchaCode($h->fixedIdent(), $h->decrypt($in['secret']));
                break;
            case 'captcha_audio':
                $h = plugin_load('helper', 'captcha');
                $res = base64_encode($h->audioCaptcha($h->generateCaptchaCode($h->fixedIdent(), $h->decrypt($in['secret']))));
                break;
            case 'captcha_check':
                $ok = plugin_load('helper', 'captcha')->check();
                break;
            case 'svg_letter':
                // EasySVG for one letter: {font, char, size, spacing, x, y} -> {xml, width}
                require_once DOKU_PLUGIN . 'captcha/EasySVG.php';
                $svg = new EasySVG();
                $svg->setFontSVG($in['font']);
                $svg->setFontSize($in['size']);
                $svg->setLetterSpacing($in['spacing']);
                $svg->addText($in['char'], $in['x'], $in['y']);
                $res = ['xml' => $svg->asXML(), 'width' => $svg->textDimensions($in['char'])[0]];
                break;
            case 'ipcount':
                $res = (new \dokuwiki\plugin\captcha\IpCounter())->get();
                break;
            case 'login':
                // a login form POST (u, p and captcha fields) through AUTH_LOGIN_CHECK, without setting cookies
                $evdata = ['user' => $INPUT->str('u'), 'password' => $INPUT->str('p'), 'sticky' => false, 'silent' => false];
                $ok = \dokuwiki\Extension\Event::createAndTrigger('AUTH_LOGIN_CHECK', $evdata, fn($d) => (bool)$auth->checkPass($d['user'], $d['password']));
                break;
        }
        $out = ['ok' => $ok, 'res' => $res, 'out' => ob_get_clean(), 'msg' => array_column($GLOBALS['MSG'] ?? [], 'msg')];
        break;
    default:
        fwrite(STDERR, "unknown command $cmd\n");
        exit(2);
}
echo json_encode($out, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
