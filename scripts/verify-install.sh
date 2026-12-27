#!/usr/bin/env bash
# Prove the packed bundle installs cleanly into an isolated profile.
#
# Two properties matter and neither is visible to unit tests:
#   1. the install must not be a `link:` dependency, which never resolves deps;
#   2. it must not pull Host core packages into the profile, which would
#      materialize a second copy of Host singletons.
# The Host supplies `@deepseek-ai/cordis`; every other import is inlined in lib.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -n "${DSH_HARNESS_DIR:-}" ]]; then
  CHECKOUT="${DSH_HARNESS_DIR}"
elif [[ -n "${DSH_CHECKOUT:-}" ]]; then
  CHECKOUT="${DSH_CHECKOUT}"
elif [[ -d "$ROOT/../deepseek-harness" ]]; then
  CHECKOUT="$(cd -- "$ROOT/../deepseek-harness" && pwd)"
elif [[ -d "$HOME/projects/project/deepseek-harness" ]]; then
  CHECKOUT="$HOME/projects/project/deepseek-harness"
else
  CHECKOUT="$HOME/projects/deepseek-harness"
fi

if [[ ! -d "$CHECKOUT/apps/cli" ]]; then
  echo "verify-install: deepseek-harness not found at $CHECKOUT (set DSH_HARNESS_DIR or DSH_CHECKOUT)" >&2
  exit 1
fi

PACKAGE="@deepseek-ai/dsh-experimental-media-library"
TGZ_ARG="${1:-}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/dsh-media-install-verify.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

export DSH_HOME="$WORK/home"
export XDG_CACHE_HOME="$WORK/cache"
export NPM_CONFIG_CACHE="$WORK/npm-cache"
export PATH="$CHECKOUT/node_modules/.bin:$PATH"
mkdir -p "$DSH_HOME"

echo "verify-install: checking the manifest keeps Host packages out of dependencies"
node -e "
const manifest = require('$ROOT/bundle/package.json');
const host = Object.keys(manifest.dependencies ?? {}).filter(
  name => name.startsWith('@deepseek-ai/dsh-') || name === '@deepseek-ai/cordis'
);
if (host.length > 0) {
  console.error('verify-install: Host packages must be peer/inlined, found dependencies: ' + host.join(', '));
  process.exit(1);
}
"

if [[ -n "$TGZ_ARG" ]]; then
  if [[ ! -f "$TGZ_ARG" ]]; then
    echo "verify-install: tarball not found at $TGZ_ARG" >&2
    exit 1
  fi
  TGZ="$(realpath "$TGZ_ARG")"
else
  echo "verify-install: packing $ROOT/bundle"
  (cd "$ROOT/bundle" && npm pack --quiet --pack-destination "$WORK" >/dev/null)
  TGZ="$(ls "$WORK"/*.tgz)"
fi

echo "verify-install: installing $(basename "$TGZ") into a throwaway profile"
(cd "$CHECKOUT" && node --import tsx/esm apps/cli/src/bin.ts plugin --profile verify add "$TGZ" >/dev/null)

PROFILE="$DSH_HOME/profiles/verify"
if grep -q '"link:' "$PROFILE/package.json"; then
  echo "verify-install: profile recorded a link: dependency; install must use the packed tarball" >&2
  exit 1
fi

POLLUTION="$(node -e "
const manifest = require('$PROFILE/package.json');
const host = Object.keys(manifest.dependencies ?? {})
  .filter(name => name.startsWith('@deepseek-ai/') && name !== '$PACKAGE');
console.log(host.join(' '));
")"
if [[ -n "$POLLUTION" ]]; then
  echo "verify-install: the install pulled Host packages into the profile: $POLLUTION" >&2
  exit 1
fi

CORDIS_PEER="$(node -p "require('$ROOT/bundle/package.json').peerDependencies['@deepseek-ai/cordis']")"
echo "verify-install: providing the Host peer @deepseek-ai/cordis@${CORDIS_PEER}"
if ! (cd "$CHECKOUT" && node --import tsx/esm apps/cli/src/bin.ts plugin --profile verify add "@deepseek-ai/cordis@${CORDIS_PEER}" >/dev/null 2>&1); then
  if [[ -d "$CHECKOUT/vendor/cordis/lib" ]]; then
    echo "verify-install: registry unavailable; falling back to local harness peer $CHECKOUT/vendor/cordis" >&2
    mkdir -p "$PROFILE/node_modules/@deepseek-ai"
    ln -sfn "$CHECKOUT/vendor/cordis" "$PROFILE/node_modules/@deepseek-ai/cordis"
  else
    echo "verify-install: failed to install @deepseek-ai/cordis@${CORDIS_PEER} and no local vendor/cordis fallback exists" >&2
    exit 1
  fi
fi

echo "verify-install: importing $PACKAGE, $PACKAGE/typert, and $PACKAGE/remote from the profile"
(cd "$PROFILE" && node -e "
Promise.all([
  import('$PACKAGE'),
  import('$PACKAGE/typert'),
  import('$PACKAGE/remote'),
]).then(
  () => console.log('IMPORT_OK'),
  error => { console.error('IMPORT_FAIL:', error.message); process.exit(1); },
)")
