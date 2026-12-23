#!/usr/bin/env bash
# Builds the desktop app of one stable T3 Code release for Intel Macs, with this fork's fixes.
# Upstream has no server archive for them, only this app, so it is built whole from source.
#
#   build-mac.sh <tag> <source.patch> <out-dir>
#
# <source.patch> is what build.sh wrote for the same tag: the fixes it carried, as one diff.
# Writes <out-dir>/T3-Code-<version>-x64.zip and its .sha256.
#
# The app is not signed with an Apple certificate, and macOS lets only a signed app update
# itself. So it has no update feed: a new build is put in its place by hand.
#
# Needs an Intel Mac with Xcode 26, Rust, pnpm and the Node the release names in package.json.
set -euo pipefail

usage='usage: build-mac.sh <tag> <source.patch> <out-dir>'
tag=${1:?$usage}
patch=$(cd "$(dirname "${2:?$usage}")" && pwd)/$(basename "$2")
mkdir -p "${3:?$usage}"
out=$(cd "$3" && pwd)
upstream=pingdotgg/t3code
version=${tag#v}
archive=T3-Code-$version-x64.zip
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
say() { printf '\n== %s\n' "$*"; }

say "the source of $tag with this fork's fixes"
git clone --quiet --depth 1 --branch "$tag" --filter=blob:none --no-checkout \
  "https://github.com/$upstream.git" "$work/src"
cd "$work/src"
# .repos holds vendored reference copies that no build reads.
git sparse-checkout set --no-cone '/*' '!/.repos/'
git checkout --quiet --detach "$tag"
git apply --index --allow-empty "$patch"
node_wanted=v$(jq -r .engines.node package.json)
if [ "$(node --version)" != "$node_wanted" ]; then
  echo "$tag builds with Node $node_wanted; this is $(node --version)." >&2
  exit 1
fi
# build.sh has checked that the fixes add nothing to the lockfile but their own workspaces.
pnpm install --no-frozen-lockfile --filter 't3...' --filter '@t3tools/web...' \
  --filter '@t3tools/desktop...' --filter '@t3tools/scripts...'
export PATH="$PWD/node_modules/.bin:$PATH"

say "the server, the web client and the app's own code"
cp .env.example .env
node scripts/update-release-package-versions.ts "$version"
T3CODE_TELEMETRY_CHANNEL=dev T3CODE_DESKTOP_UPDATE_REPOSITORY=$upstream vp run build:desktop:bundle

say "the app"
# Either name would give it an update feed.
env -u GITHUB_REPOSITORY -u T3CODE_DESKTOP_UPDATE_REPOSITORY \
  node scripts/build-desktop-artifact.ts --platform mac --target zip --arch x64 \
  --build-version "$version" --skip-build --verbose

say "upstream's launch check of the app"
ditto -x -k "release/$archive" "$work/app"
app=$(ls -d "$work/app/"*.app)
if [ -e "$app/Contents/Resources/app-update.yml" ]; then
  echo "The app has an update feed." >&2
  exit 1
fi
codesign --verify --deep --strict "$app"
node scripts/smoke-desktop-app.ts --artifacts-dir "$out/launch-check" \
  --executable "$app/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")"

mv "release/$archive" "$out/$archive"
(cd "$out" && shasum -a 256 "$archive" > "$archive.sha256")
say "done: $(cat "$out/$archive.sha256")"
