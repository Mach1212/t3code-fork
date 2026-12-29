#!/usr/bin/env bash
# Builds one stable T3 Code release the way this fork ships it: upstream's own Linux x64
# archive of that release, with its server and web client rebuilt from the release's source plus
# the fixes in patches/. With no fix left to carry, the result is upstream's archive itself.
#
#   build.sh <tag> <out-dir>        for example: build.sh v0.1.9 out
#
# Writes <out-dir>/t3-<version>-linux-x64.tar.gz, SHA256SUMS and notes.md, and source.patch:
# the fixes it carries as one diff, for build-mac.sh.
# Exit 3 means a fix does not fit this release; any other failure is the build's.
#
# Needs git, curl, jq, tar, patchelf, pnpm and the Node the release names in package.json.
# GH_TOKEN, when set, signs the calls to GitHub's API (60 an hour are free without it).
set -euo pipefail

tag=${1:?usage: build.sh <tag> <out-dir>}
mkdir -p "${2:?usage: build.sh <tag> <out-dir>}"
out=$(cd "$2" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
upstream=pingdotgg/t3code
version=${tag#v}
archive=t3-$version-linux-x64.tar.gz
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

api() {
  curl -fsSL ${GH_TOKEN:+-H "Authorization: Bearer $GH_TOKEN"} \
    -H "Accept: application/vnd.github+json" "https://api.github.com/$1"
}
say() { printf '\n== %s\n' "$*"; }

say "upstream's archive of $tag, checked against the checksums of its release"
curl -fsSL -o "$work/$archive" "https://github.com/$upstream/releases/download/$tag/$archive"
curl -fsSL "https://github.com/$upstream/releases/download/$tag/SHA256SUMS" |
  grep " $archive\$" | (cd "$work" && sha256sum -c -)

say "the source of $tag"
git clone --quiet --depth 1 --branch "$tag" --filter=blob:none --no-checkout \
  "https://github.com/$upstream.git" "$work/src"
cd "$work/src"
# .repos holds vendored reference copies that no build reads.
git sparse-checkout set --no-cone '/*' '!/.repos/'
git checkout --quiet --detach "$tag"
tree=$(git write-tree)

# The release's own tools, only once there is a fix to try: a release that needs none is not built.
tools_ready=
filters=(--filter 't3...' --filter '@t3tools/web...' --filter '@t3tools/desktop...'
  --filter '@t3tools/scripts...' --filter '@t3tools/oxlint-plugin-t3code...')
need_tools() {
  [ -z "$tools_ready" ] || return 0
  local node_wanted
  node_wanted=v$(jq -r .engines.node package.json)
  if [ "$(node --version)" != "$node_wanted" ]; then
    echo "$tag builds with Node $node_wanted; this is $(node --version)." >&2
    exit 1
  fi
  pnpm install --frozen-lockfile "${filters[@]}"
  export PATH="$PWD/node_modules/.bin:$PATH"
  tools_ready=yes
}

# The lockfile without the peer ranges its packages declare. Those pin nothing, and pnpm writes some
# of them anew whenever it adds a workspace.
pins() { awk '/^    peerDependencies:$/ { peers = 1; next } peers && /^      / { next } { peers = 0; print }'; }

# A fix stands when it applies and the packages it touches still typecheck and pass their tests.
stands() {
  local dir outside dirs
  outside=$(git diff --cached --no-renames --name-only "$tree" | grep -v -E '^(apps/(server|web)|packages)/' || true)
  if [ -n "$outside" ]; then
    echo "A fix changes files this build does not rebuild: $outside" >&2
    exit 1
  fi

  # Link new workspaces, but allow only additions to the lockfile's workspace importers.
  say "link the patched workspace"
  pnpm install --no-frozen-lockfile "${filters[@]}" || return 1
  git show "$tag:pnpm-lock.yaml" | pins > "$work/pins.before"
  pins < pnpm-lock.yaml > "$work/pins.after"
  { git diff --no-index -U0 "$work/pins.before" "$work/pins.after" || true; } | awk '
    /^@@ / && !/@@ importers:$/ || /^-[^-]/ { print "Unexpected lockfile change:", $0; exit 1 }
  ' || return 1

  mapfile -t dirs < <(git diff --cached --no-renames --name-only "$tree" |
    sed -n 's#^\(packages/[^/]*\|apps/server\|apps/web\)/.*#\1#p' | sort -u)
  say "check ${dirs[*]}"
  effect-tsgo vp check "${dirs[@]}" || return 1
  for dir in "${dirs[@]}"; do
    case $dir in packages/*) say "test $dir"; (cd "$dir" && vp run test) || return 1 ;; esac
  done
}

# Whether the release has a pull request of upstream: merged, and its merge commit is in the tag.
released() {
  local pull
  pull=$(api "repos/$upstream/pulls/$1")
  [ "$(jq -r .merged <<< "$pull")" = true ] &&
    [ "$(api "repos/$upstream/compare/$(jq -r .merge_commit_sha <<< "$pull")...$tag" | jq -r .behind_by)" = 0 ]
}

: > "$work/fixes.md"
carried=0
for dir in "$here"/patches/*/; do
  [ -d "$dir" ] || continue
  name=$(basename "$dir")
  case $name in
    *[!0-9]*)
      # Not a pull request of upstream: this fork's own, carried for as long as its folder is here.
      title=$(head -n 1 "$dir/title" 2> /dev/null || true)
      what="patches/$name"
      entry="- ${title:-$name} (this fork's own, \`patches/$name\`)"
      say "$what: ${title:-$name}"
      ;;
    *)
      title=$(api "repos/$upstream/pulls/$name" | jq -r .title)
      what="$upstream#$name"
      entry="- [#$name](https://github.com/$upstream/pull/$name) $title"
      say "$what: $title"
      # A fix upstream merged before this release is in the release already.
      if released "$name"; then
        echo "in upstream's $tag: not carried"
        echo "$entry: part of upstream's $tag, no longer carried" >> "$work/fixes.md"
        continue
      fi
      # So is one that upstream fixed with another pull request, named in the file superseded-by.
      other=$(tr -dc 0-9 < "$dir/superseded-by" 2> /dev/null || true)
      if [ -n "$other" ] && released "$other"; then
        echo "upstream's $tag has #$other for it: not carried"
        echo "$entry: upstream's $tag has [#$other](https://github.com/$upstream/pull/$other) for it, no longer carried" >> "$work/fixes.md"
        continue
      fi
      ;;
  esac
  need_tools
  fitted=
  for patch in "$dir"*.patch; do
    if git apply --index --3way "$patch" > "$work/apply.log" 2>&1 &&
      [ -z "$(git diff --name-only --diff-filter=U)" ] && stands; then
      fitted=$(basename "$patch")
      break
    fi
    echo "$(basename "$patch") does not fit:"
    tail -n 3 "$work/apply.log" | cut -c1-200
    git read-tree --reset -u "$tree"
    git clean --quiet -fd -- apps packages
  done
  if [ -z "$fitted" ]; then
    echo "No version of $what fits $tag. Add one to patches/$name/." >&2
    exit 3
  fi
  tree=$(git write-tree)
  echo "carried as $fitted"
  echo "$entry" >> "$work/fixes.md"
  carried=$((carried + 1))
done
git diff --binary "$tag" "$tree" > "$out/source.patch"

if [ "$carried" = 0 ]; then
  say "nothing to carry: upstream's archive as it is"
  cp "$work/$archive" "$out/$archive"
  echo "Upstream's own archive of $tag, unchanged: there is no fix left to carry." > "$out/notes.md"
else
  say "the web client, from $tag with $carried fix(es)"
  mkdir "$work/unpacked"
  tar -xzf "$work/$archive" -C "$work/unpacked"
  # The archive holds one folder, whose name upstream has changed before.
  folder=$(ls "$work/unpacked")
  client=$work/unpacked/$folder/client
  # The release also ships public relay tracing settings not in .env.example.
  cp .env.example .env
  grep -hoE 'VITE_RELAY_OTLP_TRACES_(URL|DATASET|TOKEN):`[^`]+`' "$client"/assets/*.js |
    sort -u | sed 's/:`/=/;s/`$//' >> .env
  node scripts/update-release-package-versions.ts "$version"
  export T3CODE_TELEMETRY_CHANNEL=dev T3CODE_DESKTOP_UPDATE_REPOSITORY=$upstream
  vp run --filter t3 build
  node scripts/apply-web-brand-assets.ts production apps/server/dist/client
  # Upstream's artifact transfer omits hidden files except the Vite manifest.
  rm -rf "$client"
  mv apps/server/dist/client "$client"
  find "$client" -mindepth 1 -name '.*' ! -name .vite -prune -exec rm -rf {} +
  find "$client" -name '*.map' -delete

  say "the server executable"
  node apps/server/scripts/cli.ts build-exe

  say "upstream's archive with that executable and client in it"
  cp apps/server/dist-exe/t3 "$work/unpacked/$folder/t3"
  # As upstream's own packaging does: the executable finds libatomic in lib/ beside it.
  patchelf --set-rpath '$ORIGIN/lib' "$work/unpacked/$folder/t3"
  chmod 755 "$work/unpacked/$folder/t3"
  tar --hard-dereference --sort=name --owner=0 --group=0 --numeric-owner \
    -czf "$out/$archive" -C "$work/unpacked" "$folder"

  say "upstream's smoke test of an archive"
  node scripts/smoke-cli-archive.ts --archive "$out/$archive" --expect-version "$version"
  echo "Upstream's archive of $tag, with its server and web client rebuilt from $tag plus these fixes:" > "$out/notes.md"
fi
{ echo; cat "$work/fixes.md"; } >> "$out/notes.md"

(cd "$out" && sha256sum "$archive" > SHA256SUMS)
say "done: $(cat "$out/SHA256SUMS")"
