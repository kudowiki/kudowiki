# kudowiki

Website: [kudowiki.org](https://kudowiki.org/)

A wiki server that runs directly on an existing DokuWiki installation's `conf/` and `data/` directories. kudowiki reads and writes the pages, attic revisions, changelogs, metadata, media, locks, users and ACLs that DokuWiki uses, in DokuWiki's formats, without an import step. DokuWiki can run on the same data at the same time, and you can go back to it at any point.

## What it does

- Pages: view, section edit, full edit, preview, save with conflict detection and locks, revert, delete. Each save writes an attic file, a `.changes` line and a `.meta` update in DokuWiki's formats. A page file changed outside the wiki is logged as an external edit.
- Rendering: DokuWiki syntax through a port of DokuWiki's lexer, handler and XHTML renderer. On a production wiki with 77 pages, the output matches DokuWiki's on 76 (the RSS syntax is not rendered yet).
- Editor: a WYSIWYG editor (ProseMirror) that round-trips DokuWiki markup losslessly. Syntax it has no visual form for, including plugin syntax, stays as an editable opaque block. A source mode is one click away.
- Revisions with line and word diffs, recent changes, full-text search with suggestions, a namespace tree, media upload and media revisions. Images are resized and cropped on request with DokuWiki's fetch tokens, so image URLs rendered by either side work on both.
- Auth: users from `conf/users.auth.php` (DokuWiki's password hashes are checked as they are, new hashes use the configured `passcrypt`), ACLs from `conf/acl.auth.php` with `%USER%` and `%GROUP%`. Registration, profile changes, account deletion and password resets work as in DokuWiki, including its mails and reset tokens.
- Appearance: light and dark mode following the system or chosen per user, and a choice of band colors. Signed-in users' choices are stored under `data/meta/_kudowiki/`, a path DokuWiki page ids cannot reach; visitors' stay in the browser.
- URLs: DokuWiki's scheme keeps working (`/ns/page`, `doku.php?id=`, `?do=...`, `/_media/...`, `lib/exe/fetch.php`, `/_export/raw/...`), so existing links and bookmarks stay valid.
- Plugins, compatible with the DokuWiki plugins of the same name and their configuration:
  - gitbacked: commits each page and media change to the configured repository in the plugin's author and message format, pushes in the background and pulls periodically.
  - move: page rename with link rewriting in all referring pages; it also applies moves DokuWiki's move plugin left pending.
  - nspages: the `<nspages>` syntax.
  - preregister: registration with an emailed confirmation link and the card-matching captcha; pending entries are shared with DokuWiki's plugin.
  - captcha: the challenge on registration, password reset, anonymous edits and (after failed attempts) login, in the js, text, math, question, svg and svgaudio modes. Challenges, one-time cookies and failure counters are stored in the plugin's own files, so DokuWiki and kudowiki accept each other's challenges.
- APIs: a JSON REST API under `/api/`, and DokuWiki's JSON-RPC API (v14) at `lib/exe/jsonrpc.php` as the `jsonrpc` plugin for existing clients. Disable the latter with `$plugins['jsonrpc'] = 0;` in `conf/plugins.local.php` once nothing depends on it.

Plugins and features are switched with DokuWiki's own `conf/plugins.local.php` and `conf/local.php`.

## Differences from DokuWiki

- kudowiki keeps its own search index in memory and does not update DokuWiki's `data/index/`. While both run, DokuWiki's search and backlinks pick up pages saved by kudowiki when DokuWiki next indexes them (on the next view in DokuWiki).
- Missing pages are answered with HTTP 404, as DokuWiki does with `$conf['send404']` enabled.
- External images are redirected to their source; DokuWiki's `fetchsize` download cache is not implemented.
- Not implemented yet: the `{{rss>...}}` syntax, DokuWiki's admin pages (configuration, user and ACL management, extensions), XML-RPC.

## Running

```sh
docker build -t kudowiki .
docker run -p 8080:8080 -v /path/to/dokuwiki:/var/www/html kudowiki
```

`/path/to/dokuwiki` is the DokuWiki directory containing `conf/` and `data/`. The container runs as `www-data` (uid 33), the owner of DokuWiki's files in the official images. To replace a `dokuwiki` compose service, give kudowiki the same volumes and point the router at port 8080.

To try kudowiki next to a running DokuWiki on the same data, run it as a second service with `KUDO_BASE=/kudo/` and route that path to it. Both wikis then read and write the same pages, so edits in either show up in the other, including gitbacked commits (kudowiki waits for DokuWiki's `index.lock`).

Registration and password mails go through `sendmail` (`KUDO_SENDMAIL`, default `/usr/sbin/sendmail`). The image ships msmtp for that; mount its configuration at `/etc/msmtprc`.

Environment:

| Variable | Default | |
|---|---|---|
| `KUDO_ROOT` | `/var/www/html` | DokuWiki directory |
| `KUDO_CONF` | `$KUDO_ROOT/conf` | config directory |
| `KUDO_BASE` | `$conf['basedir']` or `/` | URL path the wiki is served under |
| `KUDO_TRUST_PROXY` | `1` in the image | take the client IP from `X-Forwarded-For` |
| `KUDO_SENDMAIL` | `/usr/sbin/sendmail` | MTA for account mails, called as `sendmail -t -i` like PHP's `mail()` |
| `PORT` | `8080` | |

Without Docker: Node 24, `npm ci && npm run build && KUDO_ROOT=/path/to/dokuwiki npm start`.

## Stack

- Node.js 24 runs the TypeScript directly through type stripping, so the server has no build step. It is one `node:http` process with a router of a few hundred lines.
- DokuWiki's files are the only storage. A database or cache kept in sync with them could drift from the files, and DokuWiki would no longer see the same data. The search index (MiniSearch) is built in memory at startup and refreshed by file mtime; for a wiki of a few thousand pages that takes well under a second.
- Server-rendered HTML with small client scripts. Pages work without JavaScript; the editor, search suggestions and tree need it.
- ProseMirror for the editor: its schema-based document model converts to and from DokuWiki markup.
- esbuild bundles the client code and CSS.
- bcryptjs for DokuWiki's default password hash; the other hash formats DokuWiki supports for reading are implemented with `node:crypto`.

The tests run a stock DokuWiki through `compat/dw.php`. They write with kudowiki and read with DokuWiki, and the other way round, for pages, revisions, metadata, locks, logins, ACL checks, move, media and rendering.

## Development

```sh
npm ci
npm run build -- --watch   # client assets
KUDO_ROOT=/path/to/dokuwiki npm start
npm run fixtures           # stock DokuWiki and plugins, pinned and checksummed, into .fixtures/
npm test                   # needs php-cli
```

The tests drive a stock DokuWiki through `compat/dw.php` (PHP 8.3 CLI). `npm run fixtures` downloads the DokuWiki release and the plugins kudowiki is compatible with at pinned versions and sets up a test installation with sample pages. Set `KUDO_FIXTURES` to use another fixture directory, for example one with a copy of a real wiki's `data/`.

The website is in `site/`: `node site/build.mjs` builds it into `_site/`, and the Pages workflow publishes it.

## License

GPL-2.0-only (see [LICENSE](LICENSE)). The parser, renderer and storage code are ported from DokuWiki, which is GPL 2.

Bundled third-party files:

- `public/lib/images/` (file icons, smileys, interwiki icons), `defaults/conf/` and `defaults/lang/`: from DokuWiki, GPL-2.0.
- `defaults/captcha/`: from the DokuWiki captcha plugin. The audio samples are by Michael Klier, voice Christian Spellenberg, under Creative Commons Sampling Plus 1.0 ([defaults/captcha/audio/LICENSE](defaults/captcha/audio/LICENSE)); the SVG fonts Ostrich Sans and Goudy Bookletter 1911 are by The League of Moveable Type under the SIL Open Font License.
- `test/samples/dokuwiki/`: wiki text from DokuWiki's parser tests, GPL-2.0.
- `public/fonts/`: Atkinson Hyperlegible Next and Mono by the Braille Institute, SIL Open Font License 1.1 ([public/fonts/OFL.txt](public/fonts/OFL.txt)).
