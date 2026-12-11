# kudowiki

Website: [kudowiki.org](https://kudowiki.org/)

A wiki server that runs directly on an existing DokuWiki installation's `conf/` and `data/` directories. There is no import step and no second copy of the content: kudowiki reads and writes the same pages, attic revisions, changelogs, metadata, media, locks, users and ACLs that DokuWiki uses, in the same formats. DokuWiki can keep running on the same data, before, during and after a switch, so moving back is always possible.

## What it does

- Pages: view, section edit, full edit, preview, save with conflict detection and locks, revert, delete. Saves produce the attic file, `.changes` line and `.meta` update DokuWiki would write, and external edits (a page file changed behind the wiki's back) are recorded the way DokuWiki records them.
- Rendering: DokuWiki syntax through a port of DokuWiki's lexer, handler and XHTML renderer. On the c3lingo wiki, the output matches DokuWiki on 76 of 77 pages (the RSS syntax is not rendered yet).
- Editor: a WYSIWYG editor (ProseMirror) that round-trips DokuWiki markup losslessly. Syntax it has no visual form for, including plugin syntax, stays as an editable opaque block. A source mode is one click away.
- Revisions with line and word diffs, recent changes, full-text search with suggestions, a namespace tree, media upload and media revisions. Images are resized and cropped on request with DokuWiki's fetch tokens, so image URLs rendered by either side work on both.
- Auth: users from `conf/users.auth.php` (DokuWiki's password hashes are checked as they are, new hashes use the configured `passcrypt`), ACLs from `conf/acl.auth.php` with `%USER%` and `%GROUP%`. Registration, profile changes, account deletion and password resets work as in DokuWiki, including its mails and reset tokens.
- Appearance: light and dark mode following the system or chosen per user, and a choice of band colors. Signed-in users' choices are stored under `data/meta/_kudowiki/`, a path DokuWiki page ids cannot reach; visitors' stay in the browser.
- URLs: DokuWiki's scheme keeps working (`/ns/page`, `doku.php?id=`, `?do=...`, `/_media/...`, `lib/exe/fetch.php`, `/_export/raw/...`), so existing links and bookmarks stay valid.
- Plugins, compatible with the DokuWiki plugins of the same name and their configuration:
  - gitbacked: commits every page and media change to the configured repository with the same author and message format, pushes asynchronously, pulls periodically.
  - move: page rename with link rewriting in all referring pages; it also applies moves DokuWiki's move plugin left pending.
  - nspages: the `<nspages>` syntax.
  - preregister: registration with an emailed confirmation link and the card-matching captcha; pending entries are shared with DokuWiki's plugin.
  - captcha: the challenge on registration, password reset, anonymous edits and (after failed attempts) login, in the js, text, math, question, svg and svgaudio modes. Challenges, one-time cookies and failure counters are the plugin's files, so either side can check them.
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

`/path/to/dokuwiki` is the DokuWiki directory containing `conf/` and `data/`. The container runs as `www-data` (uid 33), the owner of DokuWiki's files in the official images. [deploy/docker-compose.yml](deploy/docker-compose.yml) is a drop-in replacement for a `dokuwiki` compose service behind Traefik.

To try kudowiki next to a running DokuWiki on the same data, [deploy/docker-compose.kudowiki.yml](deploy/docker-compose.kudowiki.yml) adds it as a second service at `/kudo/` on the same host, without changing the main compose file; [deploy/stage.sh](deploy/stage.sh) builds the committed tree locally, loads the image on the host and starts the service. Both wikis then read and write the same pages, so edits in either show up in the other, including gitbacked commits (kudowiki waits for DokuWiki's `index.lock`).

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

- Node.js 24, TypeScript run directly by Node's type stripping. One process, no build step for the server, no framework. The server is `node:http` plus a router of a few hundred lines; the work in a wiki is in parsing and file formats, and a framework would add nothing there.
- Plain files as the only store, exactly as DokuWiki has them. A database or a cache that has to be kept in sync would break the guarantee that DokuWiki can run on the same data at any time. The search index (MiniSearch) is built in memory at startup and refreshed by file mtime; for a wiki of a few thousand pages that takes well under a second.
- Server-rendered HTML with small client scripts. Pages are fast to load and work without JavaScript; the editor, search suggestions and tree are enhancements.
- ProseMirror for the editor: a schema-driven document model makes a lossless markup round trip feasible, which contenteditable wrappers that emit HTML do not.
- esbuild bundles the client code and CSS.
- bcryptjs for DokuWiki's default password hash; the other hash formats DokuWiki supports for reading are implemented with `node:crypto`.

Compatibility is tested against DokuWiki itself: `compat/dw.php` drives a stock DokuWiki installation, and the tests write with one side and read with the other (pages, revisions, metadata, locks, logins, ACL checks, move, media, rendering).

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

GPL-2.0-only (see [LICENSE](LICENSE)), as DokuWiki, from which the parser, renderer and storage logic are ported.

Bundled third-party files:

- `public/lib/images/` (file icons, smileys, interwiki icons), `defaults/conf/` and `defaults/lang/`: from DokuWiki, GPL-2.0.
- `defaults/captcha/`: from the DokuWiki captcha plugin. The audio samples are by Michael Klier, voice Christian Spellenberg, under Creative Commons Sampling Plus 1.0 ([defaults/captcha/audio/LICENSE](defaults/captcha/audio/LICENSE)); the SVG fonts Ostrich Sans and Goudy Bookletter 1911 are by The League of Moveable Type under the SIL Open Font License.
- `test/samples/dokuwiki/`: wiki text from DokuWiki's parser tests, GPL-2.0.
- `public/fonts/`: Atkinson Hyperlegible Next and Mono by the Braille Institute, SIL Open Font License 1.1 ([public/fonts/OFL.txt](public/fonts/OFL.txt)).
