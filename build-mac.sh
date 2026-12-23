#!/usr/bin/env bash
# Build the fork’s desktop app from source for the current Mac.
#
#   build-mac.sh <name> <source.patch> <out-dir>     for example: build-mac.sh v0.1.17-t3kube.6 ...
#
# <source.patch> is what build.sh wrote for the same build: the fixes it carried, as one diff.
# Writes <out-dir>/T3-Code-<version>-<arch>.zip, its .sha256 and latest-mac.yml.
#
# The app updates itself from this fork: it reads the matching feed on t3kube, and
# macOS installs a build only when the certificate of the one before signed it too. The
# certificate is this fork's own, not Apple's: its key is in the secrets MAC_SIGNING_P12 (base64)
# and MAC_SIGNING_PASSWORD, and a build signed with another one has to be installed by hand.
#
# Needs a Mac with Xcode 26, Rust, pnpm and the Node the release names in package.json.
set -euo pipefail

usage='usage: build-mac.sh <name> <source.patch> <out-dir>'
name=${1:?$usage}
patch=$(cd "$(dirname "${2:?$usage}")" && pwd)/$(basename "$2")
mkdir -p "${3:?$usage}"
out=$(cd "$3" && pwd)
: "${MAC_SIGNING_P12:?the certificate is missing}" "${MAC_SIGNING_PASSWORD:?its password is missing}"
certificate=6EF9A12176837C82869E83CC112E9BABA4EC66E4
upstream=pingdotgg/t3code
fork=Mach1212/t3code-fork
tag=${name%-t3kube.*}
# The app's own version counts the fork's builds, so that it sees the next one as newer.
version=${name#v}
# Keep the original feed for existing Intel installations.
case $(uname -m) in
  x86_64) arch=x64; feed=mac ;;
  arm64) arch=arm64; feed=mac/arm64 ;;
  *) echo "Unsupported Mac architecture: $(uname -m)" >&2; exit 1 ;;
esac
archive=T3-Code-$version-$arch.zip
work=$(mktemp -d)
keychain=$work/signing.keychain-db
cleanup() {
  security delete-keychain "$keychain" 2> /dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
say() { printf '\n== %s\n' "$*"; }

say "the source of $tag with this fork's fixes"
git clone --quiet --depth 1 --branch "$tag" --filter=blob:none --no-checkout \
  "https://github.com/$upstream.git" "$work/src"
cd "$work/src"
# .repos holds vendored reference copies that no build reads.
git sparse-checkout set --no-cone '/*' '!/.repos/'
git checkout --quiet --detach "$tag"
git apply --index --allow-empty "$patch"
# The app starts T3 on other machines over SSH with upstream's archive of its own version, and
# upstream has none of the fork's versions. The server in the app keeps upstream's.
ssh=apps/desktop/src/ssh/DesktopSshEnvironment.ts
sed -i '' 's/archiveVersion: environment\.appVersion,/archiveVersion: serverPackageJson.version,/' "$ssh"
grep -q 'archiveVersion: serverPackageJson\.version,' "$ssh"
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
node scripts/update-release-package-versions.ts "${tag#v}"
T3CODE_TELEMETRY_CHANNEL=dev T3CODE_DESKTOP_UPDATE_REPOSITORY=$fork vp run build:desktop:bundle

say "the app"
# Either name would give it upstream's kind of update feed.
env -u GITHUB_REPOSITORY -u T3CODE_DESKTOP_UPDATE_REPOSITORY \
  node scripts/build-desktop-artifact.ts --platform mac --target zip --arch "$arch" \
  --build-version "$version" --skip-build --verbose
ditto -x -k "release/$archive" "$work/app"
app=$(ls -d "$work/app/"*.app)
executable="$app/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")"
lipo -verify_arch "$(uname -m)" "$executable"

say "where it looks for updates, and its signature"
cat > "$app/Contents/Resources/app-update.yml" << YML
provider: generic
url: https://raw.githubusercontent.com/$fork/t3kube/$feed
updaterCacheDirName: t3code-updater
YML
password=$(openssl rand -hex 16)
base64 -D <<< "$MAC_SIGNING_P12" > "$work/signing.p12"
security create-keychain -p "$password" "$keychain"
security set-keychain-settings "$keychain"
security unlock-keychain -p "$password" "$keychain"
security import "$work/signing.p12" -k "$keychain" -P "$MAC_SIGNING_PASSWORD" -T /usr/bin/codesign
rm "$work/signing.p12"
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" > /dev/null
# codesign finds the key only in a keychain of the search list.
security list-keychains -d user | tr -d ' "' | tr '\n' '\0' |
  xargs -0 security list-keychains -d user -s "$keychain"
codesign --force --deep --preserve-metadata=entitlements --keychain "$keychain" \
  --sign "$certificate" "$app"
identifier=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist")
codesign --verify --deep --strict \
  -R="identifier \"$identifier\" and certificate leaf = H\"$certificate\"" "$app"

say "upstream's launch check of the app"
node scripts/smoke-desktop-app.ts --artifacts-dir "$out/launch-check" \
  --executable "$executable"

say "the archive and the update file that names it"
ditto -c -k --sequesterRsrc --keepParent "$app" "$out/$archive"
(cd "$out" && shasum -a 256 "$archive" > "$archive.sha256")
url=https://github.com/$fork/releases/download/$name/$archive
sha512=$(openssl dgst -sha512 -binary "$out/$archive" | openssl base64 -A)
cat > "$out/latest-mac.yml" << YML
version: $version
files:
  - url: $url
    sha512: $sha512
    size: $(stat -f %z "$out/$archive")
path: $url
sha512: $sha512
releaseDate: '$(date -u +%Y-%m-%dT%H:%M:%S.000Z)'
YML
say "done: $(cat "$out/$archive.sha256")"
