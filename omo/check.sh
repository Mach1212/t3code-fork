#!/usr/bin/env bash
# Runs checks.test.ts with one version of OmO Native and T3 Code's adapter for it.
#
#   check.sh <version> <source>     for example: check.sh 5.1.164 src
#
# <version> is one of npm's omo-ai, or a folder with that package installed. <source> is T3 Code's
# source with patches/ applied and its packages installed. OMO_NODE names the Node OmO runs on.
# Exit 0: every check passed. 1: one failed, in two runs. 2: this version could not be tried.
set -uo pipefail

version=${1:?usage: check.sh <version> <source>}
source=$(cd "${2:?usage: check.sh <version> <source>}" && pwd) || exit 2
here=$(cd "$(dirname "$0")" && pwd)
node=${OMO_NODE:-$(command -v node)}
work=$(mktemp -d)
adapter=$source/packages/provider-omo
test=src/server/omo-checks-$$.test.ts
trap 'chmod -R u+w "$work"; rm -rf "$work" "$adapter/$test"' EXIT
export PATH="$source/node_modules/.bin:$PATH"

package=$version
if [ ! -d "$package" ]; then
  npm install --global --prefix "$work/npm" --no-fund --no-audit --loglevel=error "omo-ai@$version" || exit 2
  package=$work/npm/lib/node_modules/omo-ai
fi
package=$(cd "$package" && pwd -P)
printf '#!/bin/sh\nexport OMO_RUNTIME=node\nexec "%s" "%s/bin/omo.js" "$@"\n' "$node" "$package" > "$work/omo"
printf '#!/bin/sh\nexec "%s" "%s/late-compaction.mjs" "%s/omo" "$@"\n' "$node" "$here" "$work" > "$work/omo-late"
chmod +x "$work/omo" "$work/omo-late"
"$work/omo" --version < /dev/null || exit 1

mkdir -p "$work/models"
HOME=$work/models OMO_CODING_AGENT_DIR=$work/models timeout 180 "$work/omo" update --models < /dev/null > "$work/models.log" 2>&1
[ -s "$work/models/models-store.json" ] || { echo "No list of models:"; tail -n 5 "$work/models.log"; exit 2; }

cp "$here/checks.test.ts" "$adapter/$test"
for try in 1 2; do
  dir=$work/run-$try
  mkdir -p "$dir/agent" "$dir/home"
  cp "$work/models/models-store.json" "$dir/agent/"
  (cd "$adapter" && OMO_CHECK_BIN=$work/omo OMO_CHECK_LATE_BIN=$work/omo-late \
    OMO_CHECK_PACKAGE=$package OMO_CHECK_DIR=$dir \
    vp test run "$test") > "$work/test.log" 2>&1
  code=$?
  echo "== run $try"
  cat "$dir/results.txt" 2> /dev/null
  [ "$code" = 0 ] && exit 0
  tail -n 60 "$work/test.log" | cut -c1-400
done
exit 1
