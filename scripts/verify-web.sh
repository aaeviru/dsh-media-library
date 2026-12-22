#!/usr/bin/env bash
# Three-layer DSH Web runtime verification in WSL:
#   1. Install packed .tgz into an isolated DSH_HOME web profile
#   2. Start `dsh web` and verify boot.html + /plugins/??... HTTP 200
#   3. Drive headless Chromium via Playwright (`scripts/verify-web/run.mjs`) to verify
#      search, sorting, tag/ops management, ingestion, SettingsPage, backfill, and 100k scale.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
if [[ -n "${DSH_HARNESS_DIR:-}" ]]; then
  HARNESS_DIR="${DSH_HARNESS_DIR}"
elif [[ -n "${DSH_CHECKOUT:-}" ]]; then
  HARNESS_DIR="${DSH_CHECKOUT}"
elif [[ -d "$REPO_ROOT/../deepseek-harness" ]]; then
  HARNESS_DIR="$(cd -- "$REPO_ROOT/../deepseek-harness" && pwd)"
elif [[ -d "$HOME/projects/project/deepseek-harness" ]]; then
  HARNESS_DIR="$HOME/projects/project/deepseek-harness"
else
  HARNESS_DIR="$HOME/projects/deepseek-harness"
fi
export DSH_HARNESS_DIR="$HARNESS_DIR"
VERSION="$(node -p "require('$REPO_ROOT/bundle/package.json').version")"
SHORT_SHA="$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
TGZ="${1:-$REPO_ROOT/dist/dsh-media-library-${VERSION}-${SHORT_SHA}.tgz}"
PORT="${DSH_VERIFY_PORT:-3199}"

if [[ ! -f "$TGZ" ]]; then
  echo "Error: tarball not found at $TGZ (run ./scripts/pack.sh first)" >&2
  exit 1
fi
TGZ="$(realpath "$TGZ")"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/dsh-media-web-verify.XXXXXX")"
WEB_PID=""
cleanup() {
  if [[ -n "$WEB_PID" ]]; then
    kill "$WEB_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$WORK/home" "$WORK/data" "$WORK/cache" "$WORK/fixture"
export DSH_HOME="$WORK/home"
export XDG_DATA_HOME="$WORK/data"
export XDG_CACHE_HOME="$WORK/cache"
export PLAYWRIGHT_BROWSERS_PATH="$HARNESS_DIR/node_modules/.cache/ms-playwright"
export PATH="$HARNESS_DIR/node_modules/.bin:$PATH"
export FIXTURE_DB="$WORK/fixture/ts_library.sqlite"

export VERIFY_REPO_ROOT="$REPO_ROOT"
export VERIFY_WORK="$WORK"
node --experimental-strip-types --input-type=module -e '
const { createM2ImportTagStudioFixture } = await import(
  `${process.env.VERIFY_REPO_ROOT}/tests/fixtures/tagstudio-fixture-builder.ts`
);
createM2ImportTagStudioFixture(process.env.FIXTURE_DB);
'

cd "$HARNESS_DIR"
echo "==> [Web 1/3] Installing $(basename "$TGZ") into isolated DSH web profile..."
node --import tsx/esm apps/cli/src/bin.ts plugin --profile web add "$TGZ" >/dev/null

if grep -q '"link:' "$DSH_HOME/profiles/web/package.json"; then
  echo "Error: profile recorded a link: dependency instead of file: tarball" >&2
  exit 1
fi

# Test-only external filesystem boundary: hold one fixture rename without changing the installed plugin.
node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
const work = process.env.VERIFY_WORK;
fs.writeFileSync(path.join(process.env.DSH_HOME, "profiles/web/cordis.patch.yml"),
  "- id: media-library\n  config: " + JSON.stringify({ stagingDir: path.join(work, "staging"), autoDailyBackup: false }) + "\n");
fs.mkdirSync(path.join(work, "nas-share"), { recursive: true });
fs.writeFileSync(path.join(work, "slow-rename.mjs"), `
import fs from "node:fs/promises";
import path from "node:path";
const work = process.env.VERIFY_WORK;
process.chdir(work);
const mapTestUnc = (p) => {
  if (typeof p !== "string") return p;
  for (const prefix of ["//NAS/MediaTest", "/NAS/MediaTest"]) {
    if (p === prefix) return path.join(work, "nas-share");
    if (p.startsWith(prefix + "/")) {
      return path.join(work, "nas-share", p.slice(prefix.length + 1));
    }
  }
  return p;
};
const origStat = fs.stat;
const origLstat = fs.lstat;
const origRealpath = fs.realpath;
const origMkdir = fs.mkdir;
const origLink = fs.link;
const origUnlink = fs.unlink;
const origRename = fs.rename;
const holdSlowMove = async (source) => {
  if (source === path.join(work, "staging/issue30-slow.mp4")) {
    await fs.writeFile(path.join(work, "rename-entered"), "entered");
    for (;;) {
      try { await origStat(path.join(work, "rename-release")); break; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
};
fs.stat = (p, ...rest) => origStat(mapTestUnc(p), ...rest);
fs.lstat = (p, ...rest) => origLstat(mapTestUnc(p), ...rest);
fs.realpath = (p, ...rest) => origRealpath(mapTestUnc(p), ...rest);
fs.mkdir = (p, ...rest) => origMkdir(mapTestUnc(p), ...rest);
fs.unlink = (p, ...rest) => origUnlink(mapTestUnc(p), ...rest);
fs.link = async (source, destination) => {
  await holdSlowMove(source);
  return origLink(mapTestUnc(source), mapTestUnc(destination));
};
fs.rename = async (source, destination) => {
  await holdSlowMove(source);
  return origRename(mapTestUnc(source), mapTestUnc(destination));
};
`);
'

echo "==> [Web 2/3] Starting dsh web on port $PORT and verifying boot payload + client bundle route..."
node --import tsx/esm --import "$WORK/slow-rename.mjs" "$HARNESS_DIR/apps/cli/src/bin.ts" web --port "$PORT" --no-open > "$WORK/web.log" 2>&1 &
WEB_PID=$!

for _ in $(seq 1 40); do
  if grep -q "http://127.0.0.1:$PORT" "$WORK/web.log" 2>/dev/null; then
    break
  fi
  if ! kill -0 "$WEB_PID" 2>/dev/null; then
    cat "$WORK/web.log" >&2
    exit 1
  fi
  sleep 0.5
done

if grep -q "entry did not activate" "$WORK/web.log"; then
  echo "Error: plugin failed to activate in Host:" >&2
  cat "$WORK/web.log" >&2
  exit 1
fi

export TOKEN_URL="$(grep -oE "http://127\.0\.0\.1:$PORT/\?token=[^[:space:]]+" "$WORK/web.log" | head -n 1)"
if [[ -z "$TOKEN_URL" ]]; then
  echo "Error: failed to obtain TOKEN_URL from dsh web log:" >&2
  cat "$WORK/web.log" >&2
  exit 1
fi

curl -sL -c "$WORK/cj" -b "$WORK/cj" -o "$WORK/boot.html" "$TOKEN_URL"
REV="$(grep -oE 'dsh-experimental-media-library/client\.js&rev=[0-9a-f]+' "$WORK/boot.html" | head -n 1 | cut -d= -f2)"
if [[ -z "$REV" ]]; then
  echo "Error: @deepseek-ai/dsh-experimental-media-library missing from boot.html" >&2
  exit 1
fi

HTTP_CODE="$(curl -s -b "$WORK/cj" -o "$WORK/mod.js" -w "%{http_code}" \
  "http://127.0.0.1:$PORT/plugins/??@deepseek-ai/dsh-experimental-media-library/client.js&rev=$REV")"
if [[ "$HTTP_CODE" != "200" ]]; then
  echo "Error: module route returned HTTP $HTTP_CODE" >&2
  exit 1
fi

echo "==> [Web 3/3] Running Playwright headless Chromium E2E click & RPC verification..."
node "$REPO_ROOT/scripts/verify-web/run.mjs"
