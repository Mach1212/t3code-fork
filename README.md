# T3 Code, with what upstream's releases do not have yet

This is a fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code). It exists to run
stable T3 Code releases with a few changes that those releases do not have. It follows upstream
by itself: nobody merges anything here by hand.

## What it publishes

For each stable release of upstream, a [release here](../../releases) named
`<upstream tag>-t3kube.<n>` with:

- `t3-<version>-linux-x64.tar.gz`: upstream's archive with the server executable and web
  client rebuilt from the release's source plus the changes in [`patches/`](patches). Shared
  packages can affect both, so any carried change rebuilds both. The native modules, resource
  monitor and everything else stay upstream's.
- `SHA256SUMS` for it.
- `T3-Code-<version>-t3kube.<n>-arm64.zip` for Apple Silicon and
  `T3-Code-<version>-t3kube.<n>-x64.zip` for Intel, each with a `.sha256`. Each app updates
  itself to this fork's newest build for its architecture. It is signed with a
  certificate of this fork's own, not with one of Apple's: macOS blocks a copy that a browser
  downloaded (one that `curl` downloaded opens), and asks for the Mac's password once after each
  update, before the app may use the key it keeps in the keychain.

Its notes list what that build carries. [`builds.md`](builds.md) lists the builds.

When nothing is left to carry, the release holds upstream's Linux archive unchanged.

## What it carries

- **Fixes that upstream has merged or replaced, until a stable release has them.** Their folders
  in `patches/` are named by the number of the pull request on upstream.
- **[OmO Native](patches/omo-native-provider) as a provider**, beside Codex, Claude Code and the
  others. It is this fork's own.

## How it follows upstream

[A workflow](.github/workflows/follow-upstream.yml) runs every three hours. It asks upstream
for its latest stable release and, if this fork has no build of it with what `patches/` holds
now, runs [`build.sh`](build.sh) and publishes the result. Then
[`build-mac.sh`](build-mac.sh) builds, signs and launch-tests each Mac app on its native runner.
Once both archives are on the release, the workflow updates the Intel feed
(`mac/latest-mac.yml`) and the Apple Silicon feed (`mac/arm64/latest-mac.yml`) together.
If a Mac build fails, rerun the failed jobs. Both feeds stay on the previous build until then.

`patches/` has one folder per change. For a release:

- a folder named by a number is a pull request of upstream. It is skipped once upstream merged
  it before that release: the release has it. It is skipped too once the release has the pull
  request named in its file `superseded-by`, with which upstream fixed the same problem;
- a folder with any other name is this fork's own, and is carried for as long as it is there.
  The first line of its file `title` names it in a build's notes;
- the `.patch` files of a folder are tried in name order, and the first that applies and
  passes the release's scoped checks on the touched apps and packages and the tests of each
  touched `packages/` workspace is used. Several files are
  the same change written for different releases.

If no file of a folder fits a release, that run fails, GitHub notifies the owner, and no build
of that release appears until `patches/` changes. Earlier builds stay as they are.

## Which OmO Native it works with

The adapter for OmO Native relies on things in OmO that an update can change.
[A workflow](.github/workflows/check-omo.yml) tries npm's newest `omo-ai` once a day, and again when
`patches/` or the checks change: [`omo/check.sh`](omo/check.sh) runs that OmO through the adapter with a
scripted model. [`omo/checked.md`](omo/checked.md) lists the results.

- **It passes**: its version goes into [`omo/approved`](omo/approved). t3kube's machines install
  that version, not npm's newest.
- **It fails twice in a row**: `omo/approved` stays as it is and the run fails.
- **It could not be tried**, for example because npm did not answer: the run fails, nothing is
  noted, and the next run tries again.

To take the machines back to an older version, put it into `omo/approved`. The next version that
passes replaces it.

## Changing what it carries

- **Carry another change**: add `patches/<upstream PR number or a name>/1-<name>.patch`, a
  `git diff` of the change against the release it is for. It may change only `apps/server`,
  `apps/web` and `packages`. It can add a workspace package with tests and link it from other
  packages with `workspace:*`. Leave `pnpm-lock.yaml` out: the build links the patched
  workspace and rejects changes to existing pins or additions to the external dependency graph.
- **A change does not fit a new release**: add a second file to its folder with the change
  written for that release.
- **Stop carrying a change**: delete its folder. This is not needed once upstream ships a fix.

A change to `patches/` or a build script makes the next run build the latest release again, as
build `n+1`. To build another release, run the workflow by hand with its tag.

## Branches

`t3kube` holds what makes the builds. The `fix/…` and `feat/…` branches are changes on
upstream's code, `pr-evidence` holds the screenshots that upstream's issues and pull requests
show, and `main` is where upstream's `main` was when the fork was made, and is not updated.
