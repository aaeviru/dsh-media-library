#!/usr/bin/env bash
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

if [[ ! -d "$HARNESS_DIR/packages/typert/protocol" || ! -d "$HARNESS_DIR/packages/client" ]]; then
  echo "build-bundle: deepseek-harness not found at $HARNESS_DIR (set DSH_HARNESS_DIR or DSH_CHECKOUT)" >&2
  exit 1
fi

if [[ ! -d "$HARNESS_DIR/vendor/cordis/lib" ]]; then
  echo "build-bundle: deepseek-harness at $HARNESS_DIR has no built artifacts (run 'pnpm install && pnpm run build:artifacts' in $HARNESS_DIR first)" >&2
  exit 1
fi

link_pnpm_pkg() {
  local pkg="$1"
  local dest="$2"
  local direct="$HARNESS_DIR/node_modules/$pkg"
  local resolved=""
  if [[ -e "$direct" ]]; then
    resolved="$(realpath "$direct" 2>/dev/null || true)"
  fi
  if [[ -z "$resolved" || ! -d "$resolved" ]]; then
    local hoisted="$HARNESS_DIR/node_modules/.pnpm/node_modules/$pkg"
    if [[ -e "$hoisted" ]]; then
      resolved="$(realpath "$hoisted" 2>/dev/null || true)"
    fi
  fi
  if [[ -z "$resolved" || ! -d "$resolved" ]]; then
    resolved="$(find "$HARNESS_DIR/node_modules/.pnpm" -maxdepth 5 -path "*/node_modules/$pkg" -type d | head -n 1)"
  fi
  if [[ -n "$resolved" && -d "$resolved" ]]; then
    mkdir -p "$(dirname "$dest")"
    ln -sfn "$resolved" "$dest"
    return 0
  fi
  return 1
}

setup_local_node_modules() {
  local nm="$REPO_ROOT/node_modules"
  mkdir -p "$nm/@deepseek-ai" "$nm/@types" "$nm/@testing-library" "$nm/.bin"

  ln -sfn "$HARNESS_DIR/vendor/cordis" "$nm/@deepseek-ai/cordis"
  ln -sfn "$HARNESS_DIR/vendor/schemastery" "$nm/@deepseek-ai/schemastery"
  ln -sfn "$HARNESS_DIR/packages/client/locale" "$nm/@deepseek-ai/dsh-client-locale"
  ln -sfn "$HARNESS_DIR/packages/client/ui-layout" "$nm/@deepseek-ai/dsh-client-ui-layout"
  ln -sfn "$HARNESS_DIR/packages/client/ui-plugin-manager" "$nm/@deepseek-ai/dsh-client-ui-plugin-manager"
  ln -sfn "$HARNESS_DIR/packages/client/ui-settings" "$nm/@deepseek-ai/dsh-client-ui-settings"
  ln -sfn "$HARNESS_DIR/packages/client/ui-renderer" "$nm/@deepseek-ai/dsh-client-ui-renderer"
  ln -sfn "$HARNESS_DIR/packages/client/ui-sidebar" "$nm/@deepseek-ai/dsh-client-ui-sidebar"
  ln -sfn "$HARNESS_DIR/packages/client/ui-primitives" "$nm/@deepseek-ai/dsh-client-ui-primitives"
  ln -sfn "$HARNESS_DIR/packages/client/ui-slots" "$nm/@deepseek-ai/dsh-client-ui-slots"
  ln -sfn "$HARNESS_DIR/packages/api/remotes" "$nm/@deepseek-ai/dsh-api-remotes"
  ln -sfn "$HARNESS_DIR/packages/typert/protocol" "$nm/@deepseek-ai/dsh-typert-protocol"
  ln -sfn "$HARNESS_DIR/packages/util/native-command" "$nm/@deepseek-ai/dsh-native-command"
  ln -sfn "$REPO_ROOT" "$nm/@deepseek-ai/dsh-experimental-media-library"

  for pkg in zod react react-dom tsdown @types/node @types/react @types/react-dom vitest jsdom @testing-library/react @testing-library/dom; do
    link_pnpm_pkg "$pkg" "$nm/$pkg" || echo "build-bundle: warning: could not locate $pkg in $HARNESS_DIR/node_modules" >&2
  done

  for bin in vitest tsc tsdown oxlint tsgolint; do
    if [[ -x "$HARNESS_DIR/node_modules/.bin/$bin" ]]; then
      ln -sfn "$HARNESS_DIR/node_modules/.bin/$bin" "$nm/.bin/$bin"
    fi
  done
}

echo "==> Linking read-only harness dependencies into local node_modules..."
setup_local_node_modules

cd "$REPO_ROOT"
rm -rf "$REPO_ROOT/lib" "$REPO_ROOT/tsconfig.host.tsbuildinfo" "$REPO_ROOT/tsconfig.client.tsbuildinfo"

echo "==> Generating Typert metadata (lib/typert.*)..."
node --experimental-strip-types "$REPO_ROOT/scripts/generate-typert.ts"

echo "==> Typechecking and emitting declarations (tsc -b)..."
"$HARNESS_DIR/node_modules/.bin/tsc" -b .

echo "==> Bundling Host, Typert, and Client outputs (tsdown)..."
DSH_HARNESS_DIR="$HARNESS_DIR" "$HARNESS_DIR/node_modules/.bin/tsdown"
rm -f "$REPO_ROOT/lib/"*.src.js

echo "==> Syncing lib/ and locale/ into bundle/..."
rm -rf "$REPO_ROOT/bundle/lib" "$REPO_ROOT/bundle/locale"
mkdir -p "$REPO_ROOT/bundle/lib" "$REPO_ROOT/bundle/locale"
cp -R "$REPO_ROOT/lib/." "$REPO_ROOT/bundle/lib/"
rm -f \
  "$REPO_ROOT/bundle/lib/"*.src.js \
  "$REPO_ROOT/bundle/lib/"tsconfig.*.tsbuildinfo
cp -R "$REPO_ROOT/locale/." "$REPO_ROOT/bundle/locale/"
cp "$REPO_ROOT/cordis.patch.yml" "$REPO_ROOT/bundle/cordis.patch.yml"

echo "==> Auditing external imports in bundle/lib/*.js (AST via ts.preProcessFile)..."
HARNESS_DIR="$HARNESS_DIR" node --input-type=module -e '
  import fs from "node:fs";
  import path from "node:path";
  import { createRequire } from "node:module";
  const require = createRequire(import.meta.url);
  const ts = require(`${process.env.HARNESS_DIR}/node_modules/typescript`);
  const libDir = "bundle/lib";
  const jsFiles = fs.readdirSync(libDir)
    .filter(name => name.endsWith(".js"))
    .sort()
    .map(name => path.join(libDir, name));
  for (const required of ["index.js", "client.js", "typert.host.js", "typert.remote-client.js"]) {
    if (!jsFiles.includes(path.join(libDir, required))) {
      console.error(`Missing expected bundle artifact: ${path.join(libDir, required)}`);
      process.exit(1);
    }
  }
  const clientAllowed = new Set([
    "react",
    "react/jsx-runtime",
    "react-dom",
    "react-dom/client",
    "zod",
    "@deepseek-ai/dsh-client-ui-primitives/client",
  ]);
  for (const file of jsFiles) {
    const isClient = file === path.join(libDir, "client.js");
    const allowed = isClient
      ? clientAllowed
      : file === path.join(libDir, "index.js")
        ? new Set(["@deepseek-ai/cordis"])
        : new Set();
    const code = fs.readFileSync(file, "utf8");
    const { importedFiles } = ts.preProcessFile(code, true, true);
    const disallowed = importedFiles
      .map(entry => entry.fileName)
      .filter(spec => isClient
        ? !allowed.has(spec)
        : !spec.startsWith("node:") && !spec.startsWith("./") && !allowed.has(spec));
    if (disallowed.length > 0) {
      console.error(`Disallowed external imports in ${file}:`, [...new Set(disallowed)]);
      process.exit(1);
    }
  }
  console.log(`Bundle import audit passed (${jsFiles.length} files checked, including client.js).`);
'
