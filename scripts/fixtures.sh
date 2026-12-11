#!/usr/bin/env bash
# Builds the public test fixtures into $KUDO_FIXTURES (default .fixtures/):
#   dw-dl/      the pinned DokuWiki release tarball and its unpacked tree
#   plugins/    the plugins the c3lingo wiki runs, at the versions it runs
#   dwref/      DokuWiki plus plugins, a synthetic c3lingo-like conf and
#               test/samples/pages saved through DokuWiki
# Needs curl, git, tar and php.
set -euo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
OUT=${KUDO_FIXTURES:-$REPO/.fixtures}

DW_VERSION=2026-07-14d
DW_URL=https://download.dokuwiki.org/src/dokuwiki/dokuwiki-$DW_VERSION.tgz
DW_SHA256=7fcbffd115f53155525f243e591b492198df47c7244fc67a47cbe767e4a608b1

# name repo commit
PLUGINS="
captcha https://github.com/splitbrain/dokuwiki-plugin-captcha d2598570c3c29bcaf4038bf55102b7ff7866ca64
gitbacked https://github.com/woolfg/dokuwiki-plugin-gitbacked e52198da6d0d7f0b387d1d2b46da91b5a604c75b
move https://github.com/michitux/dokuwiki-plugin-move 5316a909509f2fe5e8b1df181bcf88781a787dfe
nspages https://codeberg.org/gturri/nspages f59bce67182d4bd625eaf6cfd2dcbec23332755d
preregister https://github.com/c3lingo/dokuwiki-preregister b4804c8a8c1346b6801cc2f3c041740cdd83af5c
"

STAMP=$(cat "$0" "$REPO/compat/dw.php" <(cd "$REPO/test/samples/pages" && find . -type f | sort | xargs cat) | sha256sum | cut -d' ' -f1)
if [ -f "$OUT/.public-fixture" ] && [ "$(cat "$OUT/.public-fixture")" = "$STAMP" ]; then
  echo "fixtures up to date in $OUT"
  exit 0
fi
# only ever rebuild a directory this script created; KUDO_FIXTURES may point at private data
if [ -d "$OUT" ] && [ -n "$(ls -A "$OUT")" ] && [ ! -f "$OUT/.public-fixture" ]; then
  echo "$OUT is not empty and was not built by this script" >&2
  exit 1
fi
mkdir -p "$OUT"
rm -rf "$OUT/dw-dl" "$OUT/plugins" "$OUT/dwref" "$OUT/.public-fixture"

mkdir -p "$OUT/dw-dl"
TGZ=$OUT/dw-dl/dokuwiki-stable.tgz
curl -fsSL -o "$TGZ" "$DW_URL"
echo "$DW_SHA256  $TGZ" | sha256sum -c --quiet
tar -C "$OUT/dw-dl" -xzf "$TGZ"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$OUT/plugins/lib/plugins"
while read -r name url commit; do
  [ -n "$name" ] || continue
  git init -q "$TMP/$name"
  git -C "$TMP/$name" fetch -q --depth 1 "$url" "$commit"
  mkdir "$OUT/plugins/lib/plugins/$name"
  git -C "$TMP/$name" archive "$commit" | tar -x -C "$OUT/plugins/lib/plugins/$name"
done <<<"$PLUGINS"

REF=$OUT/dwref
cp -a "$OUT/dw-dl/dokuwiki-$DW_VERSION" "$REF"
for p in gitbacked move nspages preregister; do cp -a "$OUT/plugins/lib/plugins/$p" "$REF/lib/plugins/"; done
mkdir -p "$REF/data/gitrepo/wiki/pages" "$REF/data/gitrepo/wiki/media"

cat >"$REF/conf/local.php" <<'EOF'
<?php
$conf['title'] = 'Interpreting team';
$conf['tagline'] = 'Live interpretation of talks';
$conf['license'] = 'cc-by-sa';
$conf['basedir'] = '/';
$conf['baseurl'] = 'https://wiki.example.org';
$conf['useacl'] = 1;
$conf['superuser'] = '@admin';
$conf['userewrite'] = '1';
$conf['useslash'] = 1;
$conf['plugin']['gitbacked']['pushAfterCommit'] = 1;
$conf['plugin']['gitbacked']['repoPath'] = './data/gitrepo';
$conf['plugin']['gitbacked']['emailAddressOnError'] = 'wiki-admin@example.org';
$conf['plugin']['move']['allowrename'] = '@team';
$conf['datadir'] = './data/gitrepo/wiki/pages';
$conf['mediadir'] = './data/gitrepo/wiki/media';
$conf['mailfrom'] = 'wiki@example.org';
EOF
: >"$REF/conf/local.protected.php"
# gitbacked stays installed but disabled so saves here never commit or push
cat >"$REF/conf/plugins.local.php" <<'EOF'
<?php
/*
 * Local plugin enable/disable settings
 * Auto-generated through plugin/extension manager
 *
 * NOTE: Plugins will not be added to this file unless there is a need to override a default setting. Plugins are
 *       enabled by default.
 */
$plugins['authmysql'] = 0;
$plugins['authpgsql'] = 0;
$plugins['authldap'] = 0;
$plugins['authpdo'] = 0;
$plugins['authad'] = 0;
$plugins['gitbacked'] = 0;
EOF
printf 'mp3\taudio/mpeg\nogg\t!application/ogg\noga\t!audio/ogg\nogv\t!video/ogg\n' >"$REF/conf/mime.local.conf"
cat >"$REF/conf/acl.auth.php" <<'EOF'
# acl.auth.php
# <?php exit()?>
# Don't modify the lines above
#
# Access Control Lists
#
*	@ALL	1
*	@team	8
team:*	@ALL	0
team:*	@team	8
EOF
# passwords: alice wonderland, bob builder, carol carousel
cat >"$REF/conf/users.auth.php" <<'EOF'
# users.auth.php
# <?php exit()?>
# Don't modify the lines above
#
# Userfile
#
# Format:
#
# login:passwordhash:Real Name:email:groups,comma,separated

alice:$2y$10$Az5bDkGxzoF9k7Z6P5PWK.zgroX53AO5aa5UpIQmLH341ikvvMtBi:Alice A:alice@example.org:admin,user
bob:$2y$10$LU8VrP1pPx69l9ct9A7ch.thRP7WkDNzv7enKQHdqgmCgv1SkFSF2:Bob B:bob@example.org:user,team
carol:$2y$10$XfUvE3WvemifDSjPWVSv5OSrY02q6FrL9zEixMrHf0F.H6VLuFol2:Carol C:carol@example.org:user,team
EOF

DW="php $REPO/compat/dw.php $REF"
# rewrite local.php through the config manager so it has the config-manager-written format
echo '{"user": "alice"}' | $DW saveconf >/dev/null
rm -f "$REF/conf/local.php.bak.php"

# two revisions per page so attic, changelog and metadata come from DokuWiki itself
save() { # id file summary user suffix
  php -r 'echo json_encode(["id" => $argv[1], "text" => file_get_contents($argv[2]) . $argv[5], "summary" => $argv[3], "user" => $argv[4]]);' \
    "$@" | $DW save >/dev/null
}
mapfile -t PAGES < <(cd "$REPO/test/samples/pages" && find . -name '*.txt' | sort)
for f in "${PAGES[@]}"; do
  id=$(echo "${f#./}" | sed 's/\.txt$//; s,/,:,g')
  save "$id" "$REPO/test/samples/pages/$f" "first draft" bob $'\nDraft, to be reviewed.\n'
done
sleep 1
for f in "${PAGES[@]}"; do
  id=$(echo "${f#./}" | sed 's/\.txt$//; s,/,:,g')
  save "$id" "$REPO/test/samples/pages/$f" "reviewed" carol ''
done

echo "$STAMP" >"$OUT/.public-fixture"
echo "fixtures built in $OUT"
