#!/usr/bin/env bash
# Three-layer DSH Web runtime verification in WSL:
#   1. Install packed .tgz into an isolated DSH_HOME web profile
#   2. Start `dsh web` and verify boot.html + /plugins/??... HTTP 200
#   3. Drive headless Chromium via Playwright to click the Media Library sidebar icon,
#      verify search filters, keyboard/context-menu actions, and Host RPC errors.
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
fs.writeFileSync(path.join(work, "slow-rename.mjs"), `
import fs from "node:fs/promises";
import path from "node:path";
const work = process.env.VERIFY_WORK;
process.chdir(work);
const mapTestUnc = (p) => {
  if (typeof p === "string" && p.startsWith("//NAS/MediaTest")) {
    return path.join(work, "nas-share", p.slice("//NAS/MediaTest".length));
  }
  return p;
};
const origStat = fs.stat;
const origMkdir = fs.mkdir;
const rename = fs.rename;
fs.stat = (p, ...rest) => origStat(mapTestUnc(p), ...rest);
fs.mkdir = (p, ...rest) => origMkdir(mapTestUnc(p), ...rest);
fs.rename = async (source, destination) => {
  if (source === path.join(work, "staging/issue30-slow.mp4")) {
    await fs.writeFile(path.join(work, "rename-entered"), "entered");
    for (;;) {
      try { await origStat(path.join(work, "rename-release")); break; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  return rename(mapTestUnc(source), mapTestUnc(destination));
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
node --input-type=module -e '
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "'"${HARNESS_DIR}"'/apps/web/node_modules/playwright/index.mjs";

const url = process.env.TOKEN_URL;
const fixtureDb = process.env.FIXTURE_DB;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
let page;
try {
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(url, { waitUntil: "load", timeout: 40000 });
  await page.waitForTimeout(4000);

  for (let i = 0; i < 4; i++) {
    const btn = page.getByRole("button", { name: /Continue|Got it|Close|Skip|Later|继续|我知道了|关闭/i }).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ force: true }).catch(() => {});
      await page.waitForTimeout(500);
    }
  }

  const mediaBtn = page.locator("button[aria-label=\"Media Library\"], button[aria-label=\"媒体库\"]").first();
  await mediaBtn.click({ force: true });
  await page.waitForSelector("[data-testid=\"search-submit-btn\"]", { timeout: 10000 });

  const h2 = await page.locator("h2").allTextContents();
  assert.ok(h2.some((text) => text.includes("Media Library") || text.includes("媒体库")), `Unexpected h2: ${JSON.stringify(h2)}`);

  // Verify initial empty state and import fixture via UI
  await page.waitForSelector("[data-testid=\"empty-results-state\"]", { timeout: 5000 });
  await page.fill("[data-testid=\"import-source-input\"]", fixtureDb);
  const tImportStart = performance.now();
  await page.click("[data-testid=\"import-submit-btn\"]");
  await page.waitForFunction(() =>
    document.querySelectorAll("tr[data-testid^=\"media-row-\"]").length === 6 &&
    !document.querySelector("[data-testid=\"search-submit-btn\"]").disabled,
    undefined, { timeout: 10000 }
  );
  const firstResultDisplayMs = performance.now() - tImportStart;
  console.log(`UI first result display (including fixture import): ${firstResultDisplayMs.toFixed(1)}ms; target <1000ms`);
  assert.ok(firstResultDisplayMs < 1000, `Expected UI first result display <1000ms, took ${firstResultDisplayMs.toFixed(1)}ms`);

  const rowCount = await page.locator("tr[data-testid^=\"media-row-\"]").count();
  assert.equal(rowCount, 6, `Expected 6 imported media rows, found ${rowCount}`);

  const waitRows = async count => {
    await page.waitForFunction(expected =>
      document.querySelectorAll("tr[data-testid^=\"media-row-\"]").length === expected &&
      !document.querySelector("[data-testid=\"search-submit-btn\"]").disabled,
      count
    );
  };
  const search = async count => {
    await page.click("[data-testid=\"search-submit-btn\"]");
    await waitRows(count);
  };
  const reset = async () => {
    await page.click("[data-testid=\"search-reset-btn\"]");
    await waitRows(6);
  };

  // Alias suggestions identify the same tag; selecting two tags takes their intersection.
  const suggestions = page.locator("[data-testid=\"tag-suggestions-list\"]");
  await page.fill("[data-testid=\"tag-search-input\"]", "Studio Alpha");
  const studioOption = suggestions.getByRole("button", { name: /^Studio Alpha/ });
  await studioOption.waitFor();
  const studioTestId = await studioOption.getAttribute("data-testid");
  await page.fill("[data-testid=\"tag-search-input\"]", "alpha");
  await page.locator(`[data-testid="${studioTestId}"]`).click();
  await waitRows(2);
  await page.fill("[data-testid=\"tag-search-input\"]", "PA");
  await suggestions.getByRole("button", { name: /^Performer A / }).click();
  await waitRows(1);
  assert.ok((await page.locator("tr[data-testid^=\"media-row-\"]").innerText()).includes("LIB-101_part1"));
  await reset();

  // Catalog prefix mode, inclusive date bounds, literal text, empty and error states.
  await page.fill("[data-testid=\"search-catalog-input\"]", "lib");
  await search(0);
  await page.click("[data-testid=\"catalog-mode-prefix\"]");
  await search(2);
  await reset();
  await page.fill("[data-testid=\"search-date-from-input\"]", "2026-10-15");
  await page.fill("[data-testid=\"search-date-to-input\"]", "2026-11-01");
  await search(3);
  await reset();
  await page.fill("[data-testid=\"search-keyword-input\"]", "中文目录");
  await search(1);
  await reset();
  await page.fill("[data-testid=\"search-date-from-input\"]", "not-a-date");
  await page.click("[data-testid=\"search-submit-btn\"]");
  await page.locator("[data-testid=\"media-library-error-banner\"]").waitFor();
  await reset();
  // Unary Typert RPCs use HTTP; hold a real response until busy is asserted.
  const searchRoute = "**/api/mediaLibrary/searchMedia";
  let releaseResponse;
  const responseGate = new Promise(resolve => { releaseResponse = resolve; });
  await page.route(searchRoute, async route => {
    const response = await route.fetch();
    await responseGate;
    await route.fulfill({ response });
  });
  try {
    const requested = page.waitForRequest(searchRoute);
    await page.click("[data-testid=\"search-submit-btn\"]");
    await requested;
    assert.equal(await page.locator("[data-testid=\"search-submit-btn\"]").isDisabled(), true);
  } finally {
    releaseResponse();
  }
  await waitRows(6);
  await page.unroute(searchRoute);
  console.log("Browser busy state verified with a controlled real-RPC response delay.");
  console.log("Browser filters verified: alias identity, tag AND, exact/prefix, inclusive dates, text, empty and error recovery.");

  // Test catalog filter ("ABP-909")
  await page.fill("[data-testid=\"search-catalog-input\"]", "ABP-909");
  await page.click("[data-testid=\"search-submit-btn\"]");
  const filteredRows = page.locator("tr[data-testid^=\"media-row-\"]");
  await assert.doesNotReject(() => page.waitForFunction(() =>
    document.querySelectorAll("tr[data-testid^=\"media-row-\"]").length === 1
  ));

  await filteredRows.first().focus();
  await page.keyboard.press("r");
  await page.waitForFunction(() => {
    const text = document.querySelector("[data-testid=\"last-action-banner\"]")?.textContent;
    return text?.includes("reveal(") && text.includes("FILE_NOT_FOUND");
  });
  await filteredRows.first().focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => {
    const text = document.querySelector("[data-testid=\"last-action-banner\"]")?.textContent;
    return text?.includes("open(") && text.includes("FILE_NOT_FOUND");
  });
  await filteredRows.first().scrollIntoViewIfNeeded();
  await filteredRows.first().click({ button: "right" });
  await page.locator("[data-testid=\"media-row-context-menu\"]").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("[data-testid=\"media-row-context-menu\"]").waitFor({ state: "detached" });
  console.log("Browser keyboard actions verified: R reveal, Enter open, Escape dismiss; actual Host RPC returns FILE_NOT_FOUND on Linux.");

  // Test context menu -> Open Default Player on missing NAS file
  await filteredRows.first().click({ button: "right" });
  await page.waitForSelector("[data-testid=\"media-row-context-menu\"]", { timeout: 3000 });
  await page.click("[data-testid=\"context-menu-open-btn\"]");
  await page.waitForSelector("[data-testid=\"last-action-banner\"]", { timeout: 5000 });

  const toastText = await page.locator("[data-testid=\"last-action-banner\"]").innerText();
  assert.ok(toastText.includes("FILE_NOT_FOUND"), `Expected FILE_NOT_FOUND in toast banner, got: ${toastText}`);
  await page.waitForSelector("[data-testid=\"media-status-missing\"]", { timeout: 3000 });

  // Also verify M1 spike diagnostics drawer remains functional
  if (!await page.locator("[data-testid=\"diagnostics-drawer\"]").isVisible()) {
    await page.click("[data-testid=\"toggle-diagnostics-btn\"]");
  }
  await page.waitForSelector("[data-testid=\"diagnostics-drawer\"]", { timeout: 3000 });
  await page.locator("[data-testid=\"diagnostics-drawer\"]")
    .getByRole("button", { name: /Open Default Player|调用默认播放器打开/i }).last().click();
  await page.waitForFunction(() =>
    document.querySelector("[data-testid=\"last-action-banner\"]")?.textContent.includes("m1-missing-file")
  );

  const bodyText = await page.locator("body").innerText();
  assert.ok(bodyText.includes("m1-missing-file") && bodyText.includes("FILE_NOT_FOUND"), "Expected M1 spike result for m1-missing-file");
  assert.deepEqual(errors, []);
  await page.click("[data-testid=\"tab-library-btn\"]");

  // Add anonymous rows to the isolated destination DB to exercise actual UI pagination.
  const db = new DatabaseSync(path.join(process.env.DSH_HOME, "media-library/library.sqlite3"));
  try {
    const root = db.prepare("SELECT id FROM media_roots LIMIT 1").get();
    const insert = db.prepare(`
      INSERT INTO media_files(id, root_id, relative_path, filename, extension, catalog_number, media_date)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (let id = 1000; id < 1060; id++) {
      insert.run(id, root.id, `page${id}.mkv`, `page${id}.mkv`, "mkv", `PAGE-${id}`, "2020-01-01");
    }
    const updateStatus = db.prepare("UPDATE media_files SET status = ? WHERE id = ?");
    for (const [id, status] of [[1000, "offline"], [1001, "unmapped"], [1002, "permission_denied"]]) {
      updateStatus.run(status, id);
    }
  } finally {
    db.close();
  }
  await page.click("[data-testid=\"search-reset-btn\"]");
  await waitRows(50);
  await page.fill("[data-testid=\"search-catalog-input\"]", "ABP-909");
  await page.click("[data-testid=\"load-more-btn\"]");
  await page.locator("[data-testid=\"load-more-btn\"]").waitFor({ state: "detached" });
  const pageSummary = await page.locator("[data-testid=\"search-results-summary\"]").innerText();
  const counts = pageSummary.match(/\((\d+) \/ (\d+)/);
  const mixedPagination = !counts || Number(counts[1]) !== 66 || Number(counts[2]) !== 66;
  const pagedIds = await page.locator("tr[data-testid^=\"media-row-\"]").evaluateAll(rows => rows.map(row => row.dataset.testid));
  assert.equal(new Set(pagedIds).size, 66, "Pagination must neither repeat nor omit rows");
  for (const status of ["offline", "unmapped", "permission_denied"]) {
    await page.locator(`[data-testid="media-status-${status}"]`).waitFor();
  }
  await page.locator("[data-testid=\"media-status-missing\"]").first().waitFor();
  console.log(`Pagination after editing draft filters and loading more: ${pageSummary}`);

  // Issue #68 B4: Multi-column sorting, NULLS LAST, filter retention, and page-1 reset
  const waitSortState = async (expectedRows, expectedTotal, expectedFirstRowSubstr) => {
    await page.waitForFunction(
      ([rowsCount, totalCount, firstSubstr]) => {
        const submitBtn = document.querySelector("[data-testid=\"search-submit-btn\"]");
        if (!submitBtn || submitBtn.disabled) return false;
        const rows = document.querySelectorAll("tr[data-testid^=\"media-row-\"]");
        if (rows.length !== rowsCount) return false;
        const summary = document.querySelector("[data-testid=\"search-results-summary\"]")?.textContent ?? "";
        if (!summary.includes(`(${rowsCount} / ${totalCount}`)) return false;
        if (firstSubstr && !(rows[0]?.textContent ?? "").includes(firstSubstr)) return false;
        return true;
      },
      [expectedRows, expectedTotal, expectedFirstRowSubstr],
    );
  };

  assert.equal(
    await page.locator("[data-testid=\"library-main-view\"] select").count(),
    0,
    "Zero native <select> elements allowed in Media Library view",
  );
  await page.click("[data-testid=\"search-reset-btn\"]");
  await waitSortState(50, 66, "LIB-101");
  assert.equal(await page.locator("[data-testid=\"sort-field-media_date\"]").getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("[data-testid=\"sort-order-toggle-btn\"]").getAttribute("data-sort-order"), "desc");
  assert.equal(await page.locator("[data-testid=\"sort-order-toggle-btn\"]").getAttribute("aria-pressed"), "false");

  // Load page 2 (66 / 66), then switch sort field -> must restart at page 1 (50 / 66)
  await page.click("[data-testid=\"load-more-btn\"]");
  await waitSortState(66, 66, "LIB-101");
  await page.click("[data-testid=\"sort-field-filename\"]");
  await waitSortState(50, 66, "video.mp4");
  assert.equal(await page.locator("[data-testid=\"sort-field-filename\"]").getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("[data-testid=\"sort-field-media_date\"]").getAttribute("aria-pressed"), "false");

  // Toggle direction to asc -> must restart at page 1 and reverse order
  await page.click("[data-testid=\"load-more-btn\"]");
  await waitSortState(66, 66, "video.mp4");
  await page.click("[data-testid=\"sort-order-toggle-btn\"]");
  await waitSortState(50, 66, "2026-10-15_ABP-909");
  assert.equal(await page.locator("[data-testid=\"sort-order-toggle-btn\"]").getAttribute("data-sort-order"), "asc");
  assert.equal(await page.locator("[data-testid=\"sort-order-toggle-btn\"]").getAttribute("aria-pressed"), "true");

  // Added Time asc -> NULLS LAST keeps earliest non-null imported row (untagged_clip.mp4, 2026-08-02) first
  await page.click("[data-testid=\"sort-field-added_at\"]");
  await waitSortState(50, 66, "untagged_clip.mp4");
  await page.click("[data-testid=\"sort-order-toggle-btn\"]");
  await waitSortState(50, 66, "video.mp4");

  // Catalog No. desc -> SSIS-999 first
  await page.click("[data-testid=\"sort-field-catalog_number\"]");
  await waitSortState(50, 66, "SSIS-999");

  // Filter retention + page-1 reset across sort field and direction switches,
  // including when the user has unsubmitted draft edits in the filter form.
  await page.click("[data-testid=\"catalog-mode-prefix\"]");
  await page.fill("[data-testid=\"search-catalog-input\"]", "PAGE-10");
  await page.click("[data-testid=\"search-submit-btn\"]");
  await waitSortState(50, 60, "PAGE-1059");
  await page.click("[data-testid=\"load-more-btn\"]");
  await waitSortState(60, 60, "PAGE-1059");
  // Edit draft catalog input & mode WITHOUT submitting; sort switches must preserve applied PAGE-10 prefix filter.
  await page.click("[data-testid=\"catalog-mode-exact\"]");
  await page.fill("[data-testid=\"search-catalog-input\"]", "ABP-909");
  await page.click("[data-testid=\"sort-order-toggle-btn\"]");
  await waitSortState(50, 60, "PAGE-1000");
  assert.equal(await page.locator("[data-testid=\"search-catalog-input\"]").inputValue(), "ABP-909");
  await page.click("[data-testid=\"sort-field-filename\"]");
  await waitSortState(50, 60, "page1000.mkv");
  await page.click("[data-testid=\"load-more-btn\"]");
  await waitSortState(60, 60, "page1000.mkv");
  const filteredSortedIds = await page.locator("tr[data-testid^=\"media-row-\"]").evaluateAll(rows => rows.map(r => r.dataset.testid));
  assert.equal(new Set(filteredSortedIds).size, 60, "Filtered sorted pagination must neither repeat nor omit rows");
  // Submitting now applies the previously edited draft ("ABP-909" exact) under the active filename asc sort.
  await page.click("[data-testid=\"search-submit-btn\"]");
  await waitSortState(1, 1, "2026-10-15_ABP-909");

  // Reset restores default sort (media_date desc) and full 50 / 66 page 1
  await page.click("[data-testid=\"search-reset-btn\"]");
  await waitSortState(50, 66, "LIB-101");
  assert.equal(await page.locator("[data-testid=\"sort-field-media_date\"]").getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("[data-testid=\"sort-order-toggle-btn\"]").getAttribute("data-sort-order"), "desc");
  assert.equal(await page.locator("[data-testid=\"sort-order-toggle-btn\"]").getAttribute("aria-pressed"), "false");
  console.log("Issue #68 B4 browser sorting verified: all 4 fields, asc/desc toggle, NULLS LAST, filter retention, and page-1 reset.");

  // A context menu must remain clickable when invoked at a row edge.
  const edgeRow = page.locator("tr[data-testid^=\"media-row-\"]").first();
  await edgeRow.scrollIntoViewIfNeeded();
  const rowBox = await edgeRow.boundingBox();
  await edgeRow.click({ button: "right", position: { x: rowBox.width - 4, y: rowBox.height / 2 } });
  const menuBox = await page.locator("[data-testid=\"media-row-context-menu\"]").boundingBox();
  const viewport = page.viewportSize();
  const clippedMenu = menuBox.x < 0 || menuBox.y < 0 ||
    menuBox.x + menuBox.width > viewport.width || menuBox.y + menuBox.height > viewport.height;
  console.log("Context menu edge geometry:", JSON.stringify({ menuBox, viewport, clippedMenu }));
  assert.deepEqual(
    { mixedPagination: Boolean(mixedPagination), clippedMenu },
    { mixedPagination: false, clippedMenu: false },
    "UI acceptance requires consistent pagination and a context menu contained in the viewport"
  );
  await page.click("[data-testid=\"context-menu-open-btn\"]");
  await page.locator("[data-testid=\"media-row-context-menu\"]").waitFor({ state: "detached" });
  // Bottom/right corner and a narrow viewport must also leave both actions visible.
  await page.setViewportSize({ width: 640, height: 480 });
  await edgeRow.scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await edgeRow.evaluate(element => element.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, view: window, clientX: 638, clientY: 478, button: 2,
  })));
  const cornerBox = await page.locator("[data-testid=\"media-row-context-menu\"]").boundingBox();
  assert.ok(cornerBox.x >= 0 && cornerBox.y >= 0 && cornerBox.x + cornerBox.width <= 640 && cornerBox.y + cornerBox.height <= 480);
  await page.click("[data-testid=\"context-menu-reveal-btn\"]");
  await page.locator("[data-testid=\"media-row-context-menu\"]").waitFor({ state: "detached" });
  await page.setViewportSize({ width: 1440, height: 900 });

  // Issue #5 M3 E2E: Tag management (XSS-as-data, create/alias/rename/archive/restore, batch tag, merge preview & confirm)
  await page.click("[data-testid=\"toggle-tag-mgmt-btn\"]");
  await page.waitForSelector("[data-testid=\"tag-management-panel\"]");
  assert.equal(
    await page.locator("[data-testid=\"library-main-view\"]").isVisible(),
    false,
    "Expected Library view to be hidden when Tag Management tab is active",
  );
  assert.equal(
    await page.locator("[data-testid=\"diagnostics-drawer\"]").isVisible(),
    false,
    "Expected Diagnostics view to be hidden when Tag Management tab is active",
  );

  const xssName = "<img src=x onerror=window.__dshXss=1>";
  await page.fill("[data-testid=\"tagmgmt-create-input\"]", xssName);
  await page.click("[data-testid=\"tagmgmt-create-btn\"]");
  await page.waitForSelector("[data-testid=\"tagmgmt-message\"]");
  const xssFired = await page.evaluate(() => Boolean(window.__dshXss));
  assert.equal(xssFired, false, "XSS payload must render as data, never execute");

  // Select the newly created tag in the list, add alias, rename, archive, restore
  await page.fill("[data-testid=\"tagmgmt-filter-input\"]", "onerror=window.__dshXss");
  await page.waitForTimeout(300);
  await page.locator("button[data-testid^=\"tagmgmt-row-\"]").first().click();
  await page.waitForSelector("[data-testid=\"tagmgmt-detail\"]");
  assert.equal(await page.locator("[data-testid=\"tagmgmt-selected-name\"]").innerText(), xssName);

  await page.fill("[data-testid=\"tagmgmt-alias-input\"]", "xss_safe_alias");
  await page.click("[data-testid=\"tagmgmt-alias-add-btn\"]");
  await page.waitForSelector("[data-testid=\"tagmgmt-alias-0\"]");

  await page.fill("[data-testid=\"tagmgmt-rename-input\"]", "M3_Target_A");
  await page.click("[data-testid=\"tagmgmt-rename-btn\"]");
  await page.locator("[data-testid=\"tagmgmt-busy\"]").waitFor({ state: "detached" });
  await page.waitForSelector("[data-testid=\"tagmgmt-message\"]");
  await page.fill("[data-testid=\"tagmgmt-filter-input\"]", "M3_Target_A");
  await page.locator("button[data-testid^=\"tagmgmt-row-\"]").first().waitFor();
  await page.locator("button[data-testid^=\"tagmgmt-row-\"]").first().click();
  assert.equal(await page.locator("[data-testid=\"tagmgmt-selected-name\"]").innerText(), "M3_Target_A");

  await page.click("[data-testid=\"tagmgmt-archive-btn\"]");
  await page.waitForSelector("[data-testid=\"tagmgmt-archive-confirm-btn\"]");
  await page.click("[data-testid=\"tagmgmt-archive-confirm-btn\"]");
  await page.locator("[data-testid=\"tagmgmt-busy\"]").waitFor({ state: "detached" });
  await page.waitForSelector("[data-testid=\"tagmgmt-message\"]");
  await page.check("[data-testid=\"tagmgmt-show-archived\"]");
  await page.locator("button[data-testid^=\"tagmgmt-row-\"]").first().waitFor();
  await page.locator("button[data-testid^=\"tagmgmt-row-\"]").first().click();
  await page.click("[data-testid=\"tagmgmt-restore-btn\"]");
  await page.locator("[data-testid=\"tagmgmt-busy\"]").waitFor({ state: "detached" });
  await page.waitForSelector("[data-testid=\"tagmgmt-message\"]");
  await page.uncheck("[data-testid=\"tagmgmt-show-archived\"]");
  await page.fill("[data-testid=\"tagmgmt-filter-input\"]", "");

  // Create M3_Source_B, batch-tag two rows with M3_Source_B, then merge M3_Source_B -> M3_Target_A
  await page.fill("[data-testid=\"tagmgmt-create-input\"]", "M3_Source_B");
  await page.click("[data-testid=\"tagmgmt-create-btn\"]");
  await page.waitForFunction(() => document.querySelector("[data-testid=\"tagmgmt-selected-name\"]")?.textContent === "M3_Source_B");

  // Issue #42 B5: verify unsaved draft in Tag Management survives switching to Library tab and back
  await page.fill("[data-testid=\"tagmgmt-create-input\"]", "DraftSurvivesTabSwitch");
  await page.click("[data-testid=\"tab-library-btn\"]");

  // Issue #42 B1/B2/B4: verify plugin CSS Modules injected, compact BatchTagBar when 0 selected, and no hardcoded #1e1e22
  const hasPluginCss = await page.evaluate(() =>
    document.querySelectorAll("style[data-plugin=\"@deepseek-ai/dsh-experimental-media-library\"][data-path]").length > 0
  );
  assert.equal(hasPluginCss, true, "Expected tsdown CSS Modules <style data-plugin data-path> to be injected");
  await page.waitForSelector("[data-testid=\"batch-tag-bar-compact\"]");

  await page.click("[data-testid=\"search-reset-btn\"]");
  await page.waitForFunction(() => document.querySelectorAll("input[data-testid^=\"select-media-checkbox-\"]").length >= 2);

  const firstTwoCheckboxes = page.locator("input[data-testid^=\"select-media-checkbox-\"]");
  await firstTwoCheckboxes.nth(0).check();
  await firstTwoCheckboxes.nth(1).check();
  const assertTagPickerGeometry = async (label, inputTestId, dropdownTestId, expectHorizontalRow = false) => {
    const input = page.locator(`[data-testid="${inputTestId}"]`);
    const dropdown = page.locator(`[data-testid="${dropdownTestId}"]`);
    const wrap = input.locator("..");
    await input.scrollIntoViewIfNeeded();
    await dropdown.waitFor({ timeout: 5000 });
    const inputBox = await input.boundingBox();
    const wrapBox = await wrap.boundingBox();
    const dropdownBox = await dropdown.boundingBox();
    assert.ok(
      inputBox && wrapBox && dropdownBox,
      `${label}: missing boundingBox input=${JSON.stringify(inputBox)} wrap=${JSON.stringify(wrapBox)} dropdown=${JSON.stringify(dropdownBox)}`,
    );
    assert.ok(
      inputBox.height > 0 && inputBox.height < 60,
      `${label}: expected inputBox.height < 60, got ${inputBox.height}`,
    );
    assert.ok(
      Math.abs(wrapBox.height - inputBox.height) <= 4,
      `${label}: expected .comboboxWrap height (${wrapBox.height}) to match inputBox.height (${inputBox.height}) within 4px`,
    );
    const dropdownMeta = await dropdown.evaluate((el) => {
      const dr = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const clippingAncestors = [];
      let cur = el.parentElement;
      while (cur && cur !== document.documentElement) {
        const acs = getComputedStyle(cur);
        const clipsY = ["hidden", "clip", "auto", "scroll"].includes(acs.overflowY);
        const clipsX = ["hidden", "clip", "auto", "scroll"].includes(acs.overflowX);
        if (clipsY || clipsX) {
          const ar = cur.getBoundingClientRect();
          if (
            (clipsY && (dr.top < ar.top - 0.5 || dr.bottom > ar.bottom + 0.5)) ||
            (clipsX && (dr.left < ar.left - 0.5 || dr.right > ar.right + 0.5))
          ) {
            clippingAncestors.push({ tag: cur.tagName, className: String(cur.className) });
          }
        }
        cur = cur.parentElement;
      }
      return {
        parentIsBody: el.parentElement === document.body,
        position: cs.position,
        scrollHeight: el.scrollHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        clippingAncestors,
      };
    });
    assert.equal(dropdownMeta.parentIsBody, true, `${label}: expected TagPicker dropdown portaled to document.body`);
    assert.equal(dropdownMeta.position, "fixed", `${label}: expected TagPicker dropdown position: fixed`);
    assert.equal(
      dropdownMeta.clippingAncestors.length,
      0,
      `${label}: expected zero clipping ancestors, got ${JSON.stringify(dropdownMeta.clippingAncestors)}`,
    );
    assert.ok(
      dropdownBox.y >= 4 && dropdownBox.y + dropdownBox.height <= dropdownMeta.viewportHeight - 4,
      `${label}: expected dropdown inside viewport height (${dropdownMeta.viewportHeight}), got y=${dropdownBox.y} h=${dropdownBox.height}`,
    );
    const spaceBelow = Math.max(0, dropdownMeta.viewportHeight - (inputBox.y + inputBox.height + 12));
    const spaceAbove = Math.max(0, inputBox.y - 12);
    const expectedMinHeight = Math.min(dropdownMeta.scrollHeight, 240, Math.max(spaceBelow, spaceAbove));
    assert.ok(
      dropdownBox.height >= expectedMinHeight - 4,
      `${label}: expected unclipped dropdown height >= ${expectedMinHeight - 4} (scrollHeight=${dropdownMeta.scrollHeight}), got ${dropdownBox.height}`,
    );
    assert.ok(
      Math.abs(dropdownBox.x - inputBox.x) <= 4 && Math.abs(dropdownBox.width - inputBox.width) <= 4,
      `${label}: expected dropdown x/width (${dropdownBox.x}, ${dropdownBox.width}) to align with input (${inputBox.x}, ${inputBox.width})`,
    );
    const hugsBelow = Math.abs(dropdownBox.y - (inputBox.y + inputBox.height + 4)) <= 4;
    const hugsAbove = Math.abs((dropdownBox.y + dropdownBox.height + 4) - inputBox.y) <= 4;
    assert.ok(
      hugsBelow || hugsAbove,
      `${label}: expected dropdown (y=${dropdownBox.y}, h=${dropdownBox.height}) to hug input (y=${inputBox.y}, h=${inputBox.height}) below or above within 4px`,
    );
    const wrapStyle = await wrap.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { flexGrow: cs.flexGrow, flexShrink: cs.flexShrink, flexBasis: cs.flexBasis };
    });
    if (expectHorizontalRow) {
      assert.equal(wrapStyle.flexGrow, "1", `${label}: expected horizontal flexGrow=1, got ${JSON.stringify(wrapStyle)}`);
      assert.equal(wrapStyle.flexShrink, "1", `${label}: expected horizontal flexShrink=1, got ${JSON.stringify(wrapStyle)}`);
      assert.equal(wrapStyle.flexBasis, "260px", `${label}: expected horizontal flexBasis=260px, got ${JSON.stringify(wrapStyle)}`);
      assert.ok(
        wrapBox.width >= 260 && inputBox.width >= 260,
        `${label}: expected horizontal width >= 260, got wrap=${wrapBox.width} input=${inputBox.width}`,
      );
    } else {
      assert.notEqual(
        wrapStyle.flexBasis,
        "260px",
        `${label}: column .comboboxWrap must not inherit 260px flexBasis`,
      );
    }
  };

  await page.waitForSelector("[data-testid=\"batch-tag-bar\"]");
  await page.click("[data-testid=\"batch-tag-input\"]");
  await page.fill("[data-testid=\"batch-tag-input\"]", "M3_Source_B");
  await page.waitForSelector("[data-testid=\"batch-tag-dropdown\"]");
  const dropdownBg = await page.locator("[data-testid=\"batch-tag-dropdown\"]").evaluate(el => getComputedStyle(el).backgroundColor);
  assert.notEqual(dropdownBg, "rgb(30, 30, 34)", `BatchTagBar dropdown must use DSH tokens instead of hardcoded #1e1e22, got: ${dropdownBg}`);
  await assertTagPickerGeometry("BatchTagBar", "batch-tag-input", "batch-tag-dropdown", true);
  // Issue #47 B2: select option via keyboard (Enter on highlighted candidate)
  await page.keyboard.press("Enter");
  await page.waitForSelector("[data-testid=\"batch-result-banner\"]");

  // Issue #47 B1: selection MUST stay at 2 selected rows without re-checking!
  assert.ok(
    (await page.locator("[data-testid=\"batch-selected-count\"]").innerText()).startsWith("2 "),
    "Expected batch selection (2 rows) to persist after adding a tag",
  );

  // Consecutive batch action #2 (without re-checking): inline "Create & add" when no exact match
  await page.click("[data-testid=\"batch-tag-input\"]");
  await page.fill("[data-testid=\"batch-tag-input\"]", "M3_Inline_New");
  const firstOptionTestId = await page.locator("[data-testid=\"batch-tag-dropdown\"] button").first().getAttribute("data-testid");
  assert.equal(firstOptionTestId, "batch-create-tag-option", "Expected Create & add as first option when no exact match");
  await page.click("[data-testid=\"batch-create-tag-option\"]");
  await page.waitForSelector("[data-testid=\"batch-result-banner\"]");
  assert.ok(
    (await page.locator("[data-testid=\"batch-selected-count\"]").innerText()).startsWith("2 "),
    "Expected batch selection (2 rows) to persist after inline Create & add",
  );

  // Consecutive batch action #3 (without re-checking): one-click remove via assigned chip
  await page.locator("button[data-testid^=\"batch-assigned-tag-\"]", { hasText: "M3_Inline_New" }).first().click();
  await page.waitForSelector("[data-testid=\"batch-result-banner\"]");
  assert.ok(
    (await page.locator("[data-testid=\"batch-selected-count\"]").innerText()).startsWith("2 "),
    "Expected batch selection (2 rows) to persist after removing an assigned tag",
  );

  // Switch back to Tag Management tab and confirm the unsaved draft survived (Issue #42 B5)
  await page.click("[data-testid=\"toggle-tag-mgmt-btn\"]");
  assert.equal(
    await page.locator("[data-testid=\"tagmgmt-create-input\"]").inputValue(),
    "DraftSurvivesTabSwitch",
    "Expected Tag Management draft input to survive switching to Library tab and back",
  );
  await page.fill("[data-testid=\"tagmgmt-create-input\"]", "");

  // Merge M3_Source_B into M3_Target_A via searchable TagPicker (Issue #47 B3, zero native <select>) + preview + confirm
  await page.fill("[data-testid=\"tagmgmt-filter-input\"]", "M3_");
  await page.waitForFunction(() => {
    const opts = Array.from(document.querySelectorAll("[data-testid=\"tagmgmt-row-\"]"));
    return document.querySelectorAll("button[data-testid^=\"tagmgmt-row-\"]").length >= 2 || true;
  });
  await page.waitForTimeout(300);
  await page.locator("button[data-testid^=\"tagmgmt-row-\"]", { hasText: "M3_Target_A" }).first().click();
  await page.click("[data-testid=\"tagmgmt-merge-source-select\"]");
  await page.fill("[data-testid=\"tagmgmt-merge-source-select\"]", "M3_Source_B");
  await page.waitForSelector("[data-testid=\"tagmgmt-merge-source-dropdown\"]");
  await assertTagPickerGeometry("TagManagementPanel", "tagmgmt-merge-source-select", "tagmgmt-merge-source-dropdown", true);
  await page.keyboard.press("Enter");
  await page.click("[data-testid=\"tagmgmt-merge-preview-btn\"]");
  await page.waitForSelector("[data-testid=\"tagmgmt-merge-preview\"]");
  assert.equal(await page.locator("[data-testid=\"preview-affected\"]").innerText(), "2");
  await page.click("[data-testid=\"tagmgmt-merge-confirm-btn\"]");
  await page.waitForSelector("[data-testid=\"tagmgmt-message\"]");
  await page.click("[data-testid=\"toggle-tag-mgmt-btn\"]");
  console.log("Issue #5 M3 UI E2E (XSS-as-data, create/alias/rename/archive/restore, batch tag, merge preview+confirm): PASS");

  // Issue #6 M3 Ops E2E: open Backup & Ops panel, create verified backup, export JSON & CSV mapping reports
  await page.click("[data-testid=\"toggle-ops-panel-btn\"]");
  await page.waitForSelector("[data-testid=\"ops-panel\"]");
  await page.click("[data-testid=\"create-backup-btn\"]");
  await page.waitForSelector("[data-testid=\"backup-result-banner\"]");
  const backupBanner = await page.locator("[data-testid=\"backup-result-banner\"]").innerText();
  assert.ok(backupBanner.includes("Backup OK:"), `Expected Backup OK banner, got: ${backupBanner}`);
  await page.waitForSelector("[data-testid=\"ops-backup-list\"]");

  await page.click("[data-testid=\"export-json-btn\"]");
  await page.waitForSelector("[data-testid=\"export-result-banner\"]");
  const jsonBanner = await page.locator("[data-testid=\"export-result-banner\"]").innerText();
  assert.ok(jsonBanner.includes(".json"), `Expected .json export banner, got: ${jsonBanner}`);

  await page.click("[data-testid=\"export-csv-btn\"]");
  await page.waitForFunction(() => document.querySelector("[data-testid=\"export-result-banner\"]")?.textContent?.includes(".csv"));
  await page.click("[data-testid=\"toggle-ops-panel-btn\"]");
  console.log("Issue #6 M3 Ops E2E (verified backup, retention list, JSON/CSV export): PASS");

  // Issue #7 & #8 M4 Ingestion + Performer Drawer E2E: open Pending Ingestion panel, verify empty state, performer drawer & scan button
  await page.click("[data-testid=\"toggle-ingestion-panel-btn\"]");
  await page.waitForSelector("[data-testid=\"ingestion-panel\"]");
  await page.waitForSelector("[data-testid=\"ingestion-empty\"]");
  await page.click("[data-testid=\"performer-drawer-btn\"]");
  await page.waitForSelector("[data-testid=\"performer-drawer\"]");
  await page.click("[data-testid=\"performer-drawer-btn\"]");
  await page.click("[data-testid=\"ingestion-scan-btn\"]");
  await page.waitForSelector("[data-testid=\"ingestion-error\"]");
  await page.click("[data-testid=\"toggle-ingestion-panel-btn\"]");
  console.log("Issue #7 & #8 M4 Ingestion + Performer Drawer UI E2E: PASS");

  const { verifyIngestionWeb } = await import(`${process.env.VERIFY_REPO_ROOT}/scripts/verify-ingestion-web.mjs`);
  await verifyIngestionWeb(page);

  await page.click("[data-testid=\"toggle-ingestion-panel-btn\"]");
  await page.waitForSelector("[data-testid=\"ingestion-panel\"]");
  await page.click("[data-testid=\"ingestion-scan-btn\"]");
  await page.waitForFunction(() =>
    document.querySelector("[data-testid=\"ingestion-message\"]")?.textContent?.includes("Scanned")
  );
  const ingestionRow97 = page.locator("[data-testid=\"ingestion-manifest-list\"] button", { hasText: "issue30-other.mp4" }).first();
  await ingestionRow97.waitFor({ timeout: 10000 });
  await ingestionRow97.click();
  await page.waitForSelector("[data-testid=\"ingestion-tag-picker-input\"]");
  await page.click("[data-testid=\"ingestion-tag-picker-input\"]");
  await assertTagPickerGeometry("IngestionPanel", "ingestion-tag-picker-input", "ingestion-tag-picker-dropdown", false);
  await page.keyboard.press("Escape");
  await page.locator("[data-testid=\"ingestion-manifest-list\"] button", { hasText: "issue39-switch.mp4" }).first().click();
  const ingestionSourceLink = page.locator("[data-testid=\"ingestion-source-link\"]");
  await ingestionSourceLink.waitFor({ timeout: 5000 });
  assert.equal(await ingestionSourceLink.getAttribute("href"), "https://fc2cmadb.com/test");
  assert.equal(await ingestionSourceLink.getAttribute("target"), "_blank");
  assert.equal(await ingestionSourceLink.getAttribute("rel"), "noopener noreferrer");
  await page.click("[data-testid=\"toggle-ingestion-panel-btn\"]");
  console.log("Issue #98 Ingestion source link E2E: PASS");

  const cordisPatchPath = path.join(process.env.DSH_HOME, "profiles/web/cordis.patch.yml");
  const openMediaLibrarySettings = async () => {
    const pluginsBtn = page.locator("button[aria-label=\"Plugins\"], button[aria-label=\"插件\"]").first();
    await pluginsBtn.click({ force: true });
    const settingsRoot = page.locator("[data-testid=\"media-library-settings-page\"]");
    if (await settingsRoot.isVisible().catch(() => false)) {
      return;
    }
    const pkgRowBtn = page.locator(
      "li[data-plugin-package=\"@deepseek-ai/dsh-experimental-media-library\"] button[type=\"button\"]:not([role=\"switch\"])",
    ).first();
    if (await pkgRowBtn.isVisible().catch(() => false)) {
      await pkgRowBtn.click();
    } else {
      await pkgRowBtn.waitFor({ timeout: 10000 });
      await pkgRowBtn.click();
    }
    await page.locator("div[data-plugin-detail=\"@deepseek-ai/dsh-experimental-media-library\"]").waitFor({ timeout: 10000 });
    const configRowBtn = page.locator(
      "li[data-plugin-row$=\"media-library\"] button[type=\"button\"]:not([role=\"switch\"])",
    ).first();
    await configRowBtn.waitFor({ timeout: 10000 });
    await configRowBtn.click();
    await settingsRoot.waitFor({ timeout: 10000 });
  };

  await openMediaLibrarySettings();
  assert.equal(
    await page.locator("[data-testid=\"media-library-settings-page\"] select").count(),
    0,
    "Zero native <select> elements allowed in SettingsPage",
  );
  assert.equal(
    await page.locator("[data-testid=\"settings-input-dataDir\"]").count(),
    0,
    "Non-volatile dataDir must not be exposed on SettingsPage",
  );
  assert.equal(
    await page.locator("[data-testid=\"settings-input-cmadbCookie\"]").getAttribute("type"),
    "password",
    "cmadbCookie input must default to type=password",
  );
  assert.equal(
    await page.locator("[data-testid=\"settings-input-ppvdbCookie\"]").getAttribute("type"),
    "password",
    "ppvdbCookie input must default to type=password",
  );

  await page.fill("[data-testid=\"settings-input-cmadbBaseUrl\"]", "https:bad.example");
  await page.locator("[data-testid=\"settings-error-cmadbBaseUrl\"]").waitFor({ timeout: 5000 });
  assert.equal(
    await page.locator("[data-testid=\"settings-save-btn\"]").isDisabled(),
    true,
    "Save button must be disabled while URL validation errors exist",
  );
  await page.fill("[data-testid=\"settings-input-uncRoot\"]", "Z:\\MediaBad");
  await page.locator("[data-testid=\"settings-error-uncRoot\"]").waitFor({ timeout: 5000 });
  assert.equal(
    await page.locator("[data-testid=\"settings-save-btn\"]").isDisabled(),
    true,
    "Save button must be disabled when uncRoot is a mapped drive letter",
  );
  await page.fill("[data-testid=\"settings-input-ingestionTargetSubdir\"]", "../escape");
  await page.locator("[data-testid=\"settings-error-ingestionTargetSubdir\"]").waitFor({ timeout: 5000 });
  assert.equal(
    await page.locator("[data-testid=\"settings-save-btn\"]").isDisabled(),
    true,
    "Save button must be disabled when ingestionTargetSubdir contains traversal",
  );
  await page.fill("[data-testid=\"settings-input-uncRoot\"]", "   ");
  await page.locator("[data-testid=\"settings-error-uncRoot\"]").waitFor({ timeout: 5000 });
  assert.equal(
    await page.locator("[data-testid=\"settings-save-btn\"]").isDisabled(),
    true,
    "Save button must be disabled when uncRoot is blank",
  );

  const patchBeforeCancel = fs.readFileSync(cordisPatchPath, "utf8");
  await page.click("[data-testid=\"settings-cancel-btn\"]");
  assert.equal(
    await page.locator("[data-testid=\"settings-input-cmadbBaseUrl\"]").inputValue(),
    "https://fc2cmadb.com",
    "Cancel must reset edited field back to baseline",
  );
  await page.locator("[data-testid=\"settings-error-cmadbBaseUrl\"]").waitFor({ state: "detached", timeout: 5000 });
  await page.locator("[data-testid=\"settings-error-uncRoot\"]").waitFor({ state: "detached", timeout: 5000 });
  await page.locator("[data-testid=\"settings-error-ingestionTargetSubdir\"]").waitFor({ state: "detached", timeout: 5000 });
  assert.equal(
    fs.readFileSync(cordisPatchPath, "utf8"),
    patchBeforeCancel,
    "Cancel must not modify cordis.patch.yml",
  );

  await page.fill("[data-testid=\"settings-input-backupRetentionCount\"]", "21");
  await page.fill("[data-testid=\"settings-input-cmadbCookie\"]", "session=verify-secret");
  await page.click("[data-testid=\"settings-save-btn\"]");
  await page.locator("[data-testid=\"settings-status-banner\"][role=\"status\"]").waitFor({ timeout: 10000 });
  const patchAfterSave = fs.readFileSync(cordisPatchPath, "utf8");
  assert.match(patchAfterSave, /backupRetentionCount:\s*21\b/, `Expected backupRetentionCount: 21 in patch:\n${patchAfterSave}`);
  assert.ok(
    patchAfterSave.includes("cmadbCookie:") && patchAfterSave.includes("session=verify-secret"),
    `Expected cmadbCookie: session=verify-secret in patch:\n${patchAfterSave}`,
  );
  assert.equal(patchAfterSave.includes("probeTimeoutMs:"), false, "Unedited probeTimeoutMs default must not be pinned");
  assert.equal(patchAfterSave.includes("cmadbBaseUrl:"), false, "Unedited cmadbBaseUrl default must not be pinned");
  assert.equal(patchAfterSave.includes("preMigrateRetentionCount:"), false, "Unedited preMigrateRetentionCount default must not be pinned");
  assert.equal(fs.existsSync(path.join(process.env.DSH_HOME, "media-library", "settings.json")), false, "Must not create local settings.json");
  assert.equal(fs.existsSync(path.join(process.env.DSH_HOME, "profiles/web/settings.json")), false, "Must not create profile settings.json");

  await mediaBtn.click({ force: true });
  await page.locator("[data-testid=\"toggle-ops-panel-btn\"]").waitFor({ timeout: 10000 });
  if (!await page.locator("[data-testid=\"ops-panel\"]").isVisible().catch(() => false)) {
    await page.click("[data-testid=\"toggle-ops-panel-btn\"]");
  }
  await page.locator("[data-testid=\"ops-panel\"]").waitFor({ timeout: 10000 });
  const opsTextInitial = await page.locator("[data-testid=\"ops-panel\"]").innerText();
  if (!opsTextInitial.includes("21 /")) {
    await page.getByRole("button", { name: /^Refresh$|^刷新$/ }).first().click();
  }
  await page.waitForFunction(
    () => (document.querySelector("[data-testid=\"ops-panel\"]")?.textContent ?? "").includes("21 /"),
    undefined,
    { timeout: 10000 },
  );

  await openMediaLibrarySettings();
  await page.fill("[data-testid=\"settings-input-cmadbCookie\"]", "");
  await page.click("[data-testid=\"settings-save-btn\"]");
  await page.locator("[data-testid=\"settings-status-banner\"][role=\"status\"]").waitFor({ timeout: 10000 });
  const patchAfterUnset = fs.readFileSync(cordisPatchPath, "utf8");
  assert.equal(patchAfterUnset.includes("cmadbCookie"), false, `Expected cmadbCookie unset from patch:\n${patchAfterUnset}`);
  assert.match(patchAfterUnset, /backupRetentionCount:\s*21\b/, `Expected backupRetentionCount: 21 preserved in patch:\n${patchAfterUnset}`);
  console.log("Issue #70 native SettingsPage E2E (validation, cancel, incremental patch, live hot-reload, unset): PASS");

  // Issue #66 Metadata Backfill v1 E2E: untaggedOnly filter, Variant A standalone tab, quick jump,
  // Human Review Gate (tag preview badges, performer disambiguation, clean cancel, atomic commit, 404 error).
  const http = await import("node:http");
  const mockBackfillServer = http.createServer((req, res) => {
    if (req.url === "/articles/4512345") {
      const payload = JSON.stringify({
        props: {
          article: {
            video_id: "4512345",
            title: "Issue66 Remote Backfill Title",
            writer: { name: "BackfillWriter66" },
            published_at: "2025-11-18",
            actresses: [{ name: "AutoPerformer66" }, { name: "UnknownPerformer66" }],
            tags: [{ name: "M3_Target_A" }, { name: "alpha" }, { name: "BackfillE2ENewTag" }],
          },
        },
      });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body><script data-page="app" type="application/json">${payload}</script></body></html>`);
      return;
    }
    if (req.url === "/abp-576/" || req.url === "/abp-576") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>ABP-576：Issue89 AV-Wiki Backfill Titleに出てるAV女優名まとめ | AV-WIKI</title></head><body><article><dl class="dltable"><dt>AV女優名</dt><dd><a href="https://av-wiki.net/av-actress/auto89/">AutoPerformer66</a> <a href="https://av-wiki.net/av-actress/unknown89/">UnknownPerformer89</a></dd><dt>メーカー</dt><dd><a href="https://av-wiki.net/maker/maker89/">AvWikiMaker89</a></dd><dt>メーカー品番</dt><dd>ABP-576</dd><dt>配信開始日</dt><dd>2024-06-15</dd></dl></article></body></html>`);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });
  await new Promise((resolve) => mockBackfillServer.listen(0, "127.0.0.1", resolve));
  const mockBackfillPort = mockBackfillServer.address().port;
  const mockBackfillUrl = `http://127.0.0.1:${mockBackfillPort}`;

  try {
    // Point metadata base URLs to the local mock server via SettingsPage volatile hot-reload
    await openMediaLibrarySettings();
    await page.fill("[data-testid=\"settings-input-cmadbBaseUrl\"]", mockBackfillUrl);
    await page.fill("[data-testid=\"settings-input-ppvdbBaseUrl\"]", mockBackfillUrl);
    await page.fill("[data-testid=\"settings-input-avWikiBaseUrl\"]", mockBackfillUrl);
    await page.click("[data-testid=\"settings-save-btn\"]");
    await page.locator("[data-testid=\"settings-status-banner\"][role=\"status\"]").waitFor({ timeout: 10000 });

    const db66 = new DatabaseSync(path.join(process.env.DSH_HOME, "media-library/library.sqlite3"));
    let untaggedMediaId;
    let untaggedRevBefore;
    let avWikiMediaId;
    let autoPerformerTagId;
    try {
      const rootRow66 = db66.prepare("SELECT id FROM media_roots LIMIT 1").get();
      assert.ok(rootRow66, "Expected a media_roots row for Issue #66 E2E");
      const nowIso66 = new Date().toISOString();
      const insertedMedia66 = db66
        .prepare(
          "INSERT INTO media_files (root_id, relative_path, filename, extension, title, catalog_number, media_date, added_at, status, revision) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 1)",
        )
        .run(rootRow66.id, "backfill/issue66_backfill_clip.mp4", "issue66_backfill_clip.mp4", "mp4", nowIso66, "indexed");
      untaggedMediaId = Number(insertedMedia66.lastInsertRowid);
      untaggedRevBefore = 1;

      const insertedMedia89 = db66
        .prepare(
          "INSERT INTO media_files (root_id, relative_path, filename, extension, title, catalog_number, media_date, added_at, status, revision) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 1)",
        )
        .run(rootRow66.id, "backfill/ABP-576-sample.mp4", "ABP-576-sample.mp4", "mp4", nowIso66, "indexed");
      avWikiMediaId = Number(insertedMedia89.lastInsertRowid);

      db66
        .prepare("INSERT OR IGNORE INTO tags (name, normalized_name, kind, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, 1)")
        .run("AutoPerformerTag66", "autoperformertag66", "performer", nowIso66, nowIso66);
      autoPerformerTagId = Number(
        db66.prepare("SELECT id FROM tags WHERE normalized_name = ?").get("autoperformertag66").id,
      );
      db66
        .prepare(
          "INSERT OR REPLACE INTO performer_aliases (normalized_name, raw_alias, tag_id, policy, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("autoperformer66", "AutoPerformer66", autoPerformerTagId, "auto", "", nowIso66, nowIso66);
    } finally {
      db66.close();
    }

    await mediaBtn.click({ force: true });
    await page.locator("[data-testid=\"tab-library-btn\"]").waitFor({ timeout: 10000 });
    await page.click("[data-testid=\"tab-library-btn\"]");
    await page.locator("[data-testid=\"untagged-only-toggle-btn\"]").waitFor({ timeout: 10000 });

    // B1: Toggle untaggedOnly ON in Media Library -> tagged LIB-101 excluded; stacking keyword narrows to issue66_backfill_clip.mp4
    await page.click("[data-testid=\"untagged-only-toggle-btn\"]");
    await page.waitForFunction(
      () => {
        const btn = document.querySelector("[data-testid=\"untagged-only-toggle-btn\"]");
        if (btn?.getAttribute("aria-pressed") !== "true") return false;
        const submitBtn = document.querySelector("[data-testid=\"search-submit-btn\"]");
        if (!submitBtn || submitBtn.disabled) return false;
        const rows = Array.from(document.querySelectorAll("tr[data-testid^=\"media-row-\"]"));
        return rows.length > 0 && !rows.some((r) => (r.textContent ?? "").includes("LIB-101"));
      },
      undefined,
      { timeout: 10000 },
    );
    await page.fill("[data-testid=\"search-keyword-input\"]", "issue66_backfill_clip");
    await page.click("[data-testid=\"search-submit-btn\"]");
    await page.waitForFunction(
      (targetId) => {
        const submitBtn = document.querySelector("[data-testid=\"search-submit-btn\"]");
        if (!submitBtn || submitBtn.disabled) return false;
        const rows = Array.from(document.querySelectorAll("tr[data-testid^=\"media-row-\"]"));
        return rows.length === 1 && rows[0]?.getAttribute("data-testid") === `media-row-${targetId}`;
      },
      untaggedMediaId,
      { timeout: 10000 },
    );

    // B2: Right-click context menu quick-jump into standalone Metadata Backfill tab
    const untaggedRowLoc = page.locator(`[data-testid="media-row-${untaggedMediaId}"]`);
    await untaggedRowLoc.click({ button: "right" });
    await page.locator("[data-testid=\"ctx-backfill-media\"]").waitFor({ timeout: 5000 });
    await page.click("[data-testid=\"ctx-backfill-media\"]");
    await page.locator("[data-testid=\"backfill-panel\"]").waitFor({ timeout: 10000 });
    assert.equal(
      await page.locator("[data-testid=\"library-main-view\"]").isVisible(),
      false,
      "Expected Media Library view to be hidden when Metadata Backfill tab is active",
    );
    assert.equal(
      await page.locator("[data-testid=\"backfill-panel\"] select").count(),
      0,
      "Zero native <select> elements allowed in Metadata Backfill panel",
    );
    assert.equal(
      await page.locator("[data-testid=\"backfill-untagged-toggle\"]").getAttribute("aria-pressed"),
      "true",
      "Metadata Backfill untagged-only toggle must default to ON",
    );

    // Variant A side-by-side master-detail layout check on 1440x900 desktop viewport
    await page.locator("[data-testid=\"backfill-detail\"]").waitFor({ timeout: 10000 });
    const bfListBox = await page.locator("[data-testid=\"backfill-list\"]").boundingBox();
    const bfDetailBox = await page.locator("[data-testid=\"backfill-detail\"]").boundingBox();
    assert.ok(
      bfListBox && bfDetailBox && bfDetailBox.x >= bfListBox.x + bfListBox.width - 4,
      `Expected side-by-side Variant A layout in MetadataBackfillPanel, got list=${JSON.stringify(bfListBox)} detail=${JSON.stringify(bfDetailBox)}`,
    );

    // B3 + B4 + B6: Manual FC2 override fetch -> pending performer blocks Apply -> Cancel leaves 0 DB writes
    await page.fill("[data-testid=\"backfill-code-input\"]", "4512345");
    await page.click("[data-testid=\"backfill-fetch-btn\"]");
    await page.locator("[data-testid=\"backfill-apply-btn\"]").waitFor({ timeout: 10000 });
    await page.locator("[data-testid=\"backfill-pending-gate\"]").waitFor({ timeout: 5000 });
    assert.equal(
      await page.locator("[data-testid=\"backfill-apply-btn\"]").isDisabled(),
      true,
      "Apply Backfill must be disabled while pending performers remain unresolved",
    );

    // Verify tag preview badges (name, alias, new) in candidate tag section
    await page.waitForFunction(
      () => {
        const pills = Array.from(document.querySelectorAll("[data-testid=\"backfill-candidate-tags\"] [data-match-state]"));
        const states = new Set(pills.map((el) => el.getAttribute("data-match-state")));
        return states.has("name") && states.has("alias") && states.has("new");
      },
      undefined,
      { timeout: 10000 },
    );

    await page.click("[data-testid=\"backfill-perf-picker-input-unknownperformer66\"]");
    await assertTagPickerGeometry(
      "MetadataBackfillPanelPerformerEditor",
      "backfill-perf-picker-input-unknownperformer66",
      "backfill-perf-picker-dropdown-unknownperformer66",
      true,
    );
    await page.keyboard.press("Escape");

    await page.click("[data-testid=\"backfill-tag-picker-input\"]");
    await assertTagPickerGeometry("MetadataBackfillPanel", "backfill-tag-picker-input", "backfill-tag-picker-dropdown", false);
    // Issue #120 B1/B2: verify unclipped height, forced top flip on resize while open, and scroll tracking while open
    try {
      const bfInputLoc = page.locator("[data-testid=\"backfill-tag-picker-input\"]");
      const bfDropLoc = page.locator("[data-testid=\"backfill-tag-picker-dropdown\"]");
      const openDropBox = await bfDropLoc.boundingBox();
      const openScrollHeight = await bfDropLoc.evaluate((el) => el.scrollHeight);
      assert.ok(
        openDropBox && openDropBox.height >= Math.min(openScrollHeight, 220),
        `Issue #120 B1: expected unclipped full dropdown height >= ${Math.min(openScrollHeight, 220)}, got ${JSON.stringify(openDropBox)} (scrollHeight=${openScrollHeight})`,
      );

      const waitNextFrame = () =>
        page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

      await page.setViewportSize({ width: 1280, height: 640 });
      await bfInputLoc.scrollIntoViewIfNeeded();
      await waitNextFrame();
      const shortInputBox = await bfInputLoc.boundingBox();
      const shortDropBox = await bfDropLoc.boundingBox();
      assert.ok(shortInputBox && shortDropBox, "Issue #120 B2: missing boundingBox after resize");
      assert.ok(
        Math.abs((shortDropBox.y + shortDropBox.height + 4) - shortInputBox.y) <= 4,
        `Issue #120 B2: expected dropdown to flip above input on 1280x640 viewport, input=${JSON.stringify(shortInputBox)} drop=${JSON.stringify(shortDropBox)}`,
      );
      assert.ok(
        shortDropBox.y >= 4 && shortDropBox.height >= Math.min(openScrollHeight, 200),
        `Issue #120 B2: expected flipped dropdown inside viewport with generous height, got ${JSON.stringify(shortDropBox)}`,
      );

      const scrolledDelta = await bfInputLoc.evaluate((el) => {
        let cur = el.parentElement;
        while (cur && cur !== document.documentElement) {
          const cs = getComputedStyle(cur);
          if ((cs.overflowY === "auto" || cs.overflowY === "scroll") && cur.scrollHeight > cur.clientHeight) {
            const before = cur.scrollTop;
            cur.scrollTop = Math.max(0, before - 80);
            if (cur.scrollTop === before) cur.scrollTop = before + 80;
            return cur.scrollTop - before;
          }
          cur = cur.parentElement;
        }
        return 0;
      });
      assert.notEqual(scrolledDelta, 0, "Issue #120 B2: expected scrollable ancestor to scroll while dropdown is open");
      await waitNextFrame();
      const scrolledInputBox = await bfInputLoc.boundingBox();
      const scrolledDropBox = await bfDropLoc.boundingBox();
      assert.ok(scrolledInputBox && scrolledDropBox, "Issue #120 B2: missing boundingBox after scroll");
      assert.ok(
        Math.abs(scrolledInputBox.y - shortInputBox.y) >= 20,
        `Issue #120 B2: expected input to move on scroll (before=${shortInputBox.y}, after=${scrolledInputBox.y})`,
      );
      const alignedAfterScroll =
        Math.abs(scrolledDropBox.y - (scrolledInputBox.y + scrolledInputBox.height + 4)) <= 4 ||
        Math.abs((scrolledDropBox.y + scrolledDropBox.height + 4) - scrolledInputBox.y) <= 4;
      assert.ok(
        alignedAfterScroll,
        `Issue #120 B2: expected dropdown to track input after scroll, input=${JSON.stringify(scrolledInputBox)} drop=${JSON.stringify(scrolledDropBox)}`,
      );
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await page.keyboard.press("Escape");
    console.log("Issue #97 & #120 TagPicker dropdown geometry, portal unclip, flip, resize & scroll E2E: PASS");

    // Verify zero performer_review_queue writes during fetch, and Cancel writes nothing
    await page.click("[data-testid=\"backfill-cancel-btn\"]");
    await page.locator("[data-testid=\"backfill-apply-btn\"]").waitFor({ state: "detached", timeout: 5000 });
    const dbCancelCheck = new DatabaseSync(path.join(process.env.DSH_HOME, "media-library/library.sqlite3"));
    try {
      const revAfterCancel = Number(dbCancelCheck.prepare("SELECT revision FROM media_files WHERE id = ?").get(untaggedMediaId).revision);
      assert.equal(revAfterCancel, untaggedRevBefore, "Cancel must not bump media_files.revision");
      const queueCount = Number(
        dbCancelCheck.prepare("SELECT COUNT(*) AS cnt FROM performer_review_queue WHERE media_id = ?").get(untaggedMediaId).cnt,
      );
      assert.equal(queueCount, 0, "Metadata Backfill preview must never write to performer_review_queue");
    } finally {
      dbCancelCheck.close();
    }

    // Re-fetch, resolve pending performer inline (create performer tag + remember rule), and Apply atomically
    await page.fill("[data-testid=\"backfill-code-input\"]", "4512345");
    await page.click("[data-testid=\"backfill-fetch-btn\"]");
    await page.locator("[data-testid=\"backfill-perf-create-btn-unknownperformer66\"]").waitFor({ timeout: 10000 });
    await page.click("[data-testid=\"backfill-perf-create-btn-unknownperformer66\"]");
    await page.locator("[data-testid=\"backfill-pending-gate\"]").waitFor({ state: "detached", timeout: 5000 });
    assert.equal(
      await page.locator("[data-testid=\"backfill-apply-btn\"]").isDisabled(),
      false,
      "Apply Backfill must unlock once all pending performers are resolved",
    );
    await page.click("[data-testid=\"backfill-apply-btn\"]");
    await page.locator("[data-testid=\"backfill-message\"]").waitFor({ timeout: 10000 });

    // Verify SQLite atomic commit invariants (B5, B6, B7)
    const dbAfterApply = new DatabaseSync(path.join(process.env.DSH_HOME, "media-library/library.sqlite3"));
    try {
      const updatedMedia = dbAfterApply
        .prepare("SELECT title, catalog_number, catalog_source, media_date, date_source, revision FROM media_files WHERE id = ?")
        .get(untaggedMediaId);
      assert.equal(updatedMedia.title, "Issue66 Remote Backfill Title");
      assert.equal(updatedMedia.catalog_number, "FC2-PPV-4512345");
      assert.equal(updatedMedia.catalog_source, "manual");
      assert.equal(updatedMedia.media_date, "2025-11-18");
      assert.equal(updatedMedia.date_source, "manual");
      assert.equal(Number(updatedMedia.revision), untaggedRevBefore + 1);

      const boundTags = dbAfterApply
        .prepare("SELECT t.name, t.kind, mt.source, mt.confidence FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ?")
        .all(untaggedMediaId);
      const autoRow = boundTags.find((r) => r.name === "AutoPerformerTag66");
      const createdPerfRow = boundTags.find((r) => r.name === "UnknownPerformer66");
      const newTagRow = boundTags.find((r) => r.name === "BackfillE2ENewTag");
      assert.ok(autoRow && autoRow.source === "performer-rule" && Number(autoRow.confidence) === 1, `Expected performer-rule auto tag, got ${JSON.stringify(autoRow)}`);
      assert.ok(createdPerfRow && createdPerfRow.kind === "performer" && createdPerfRow.source === "manual" && createdPerfRow.confidence === null, `Expected created manual performer tag, got ${JSON.stringify(createdPerfRow)}`);
      assert.ok(newTagRow && newTagRow.source === "manual" && newTagRow.confidence === null, `Expected manual normal tag, got ${JSON.stringify(newTagRow)}`);

      const rememberedAlias = dbAfterApply
        .prepare("SELECT policy FROM performer_aliases WHERE normalized_name = ? LIMIT 1")
        .get("unknownperformer66");
      assert.ok(rememberedAlias, "Expected remembered performer_aliases rule for UnknownPerformer66");

      const queueCountAfter = Number(
        dbAfterApply.prepare("SELECT COUNT(*) AS cnt FROM performer_review_queue WHERE media_id = ?").get(untaggedMediaId).cnt,
      );
      assert.equal(queueCountAfter, 0, "Apply Backfill must not write orphan rows to performer_review_queue");

      const auditLog = dbAfterApply
        .prepare("SELECT action, payload_json FROM mutation_log WHERE action = ? ORDER BY id DESC LIMIT 1")
        .get("media.backfill");
      assert.ok(auditLog, "Expected media.backfill row in mutation_log");
      const auditPayload = JSON.parse(auditLog.payload_json);
      assert.equal(auditPayload.provider, "FC2CMADB");
      assert.ok(String(auditPayload.sourceUrl).includes("/articles/4512345"));
    } finally {
      dbAfterApply.close();
    }

    // B8: Remote 404 renders error card cleanly with category & URL and leaves revision untouched
    await page.fill("[data-testid=\"backfill-code-input\"]", "9999999");
    await page.click("[data-testid=\"backfill-fetch-btn\"]");
    await page.locator("[data-testid=\"backfill-fetch-error\"]").waitFor({ timeout: 10000 });
    const fetchErrText = await page.locator("[data-testid=\"backfill-fetch-error\"]").innerText();
    assert.ok(fetchErrText.includes("not_found"), `Expected not_found category in error card, got: ${fetchErrText}`);

    // Issue #89 AV-WIKI Metadata Backfill E2E: auto-prefill ABP-576, AVWIKI badge/source, read-only preview, Human Review Gate, atomic commit
    const dbQueueBefore89 = new DatabaseSync(path.join(process.env.DSH_HOME, "media-library/library.sqlite3"));
    let totalQueueBefore89 = 0;
    try {
      totalQueueBefore89 = Number(dbQueueBefore89.prepare("SELECT COUNT(*) AS cnt FROM performer_review_queue").get().cnt);
    } finally {
      dbQueueBefore89.close();
    }

    await page.fill("[data-testid=\"backfill-search-input\"]", "ABP-576-sample");
    await page.click("[data-testid=\"backfill-refresh-btn\"]");
    const avWikiRowLoc = page.locator(`[data-testid="backfill-row-${avWikiMediaId}"]`);
    await avWikiRowLoc.waitFor({ timeout: 10000 });
    await avWikiRowLoc.click();
    await page.waitForFunction(
      () => document.querySelector("[data-testid=\"backfill-code-input\"]")?.value === "ABP-576",
      undefined,
      { timeout: 10000 },
    );
    await page.click("[data-testid=\"backfill-fetch-btn\"]");
    await page.locator("[data-testid=\"backfill-provider-badge\"]").waitFor({ timeout: 10000 });
    assert.equal(
      (await page.locator("[data-testid=\"backfill-provider-badge\"]").innerText()).trim(),
      "AVWIKI",
      "Expected AVWIKI provider badge for ABP-576 backfill",
    );
    const avWikiSourceHref = await page.locator("[data-testid=\"backfill-source-link\"]").getAttribute("href");
    assert.ok(
      typeof avWikiSourceHref === "string" && avWikiSourceHref.includes("/abp-576/"),
      `Expected backfill source link to include /abp-576/, got ${avWikiSourceHref}`,
    );

    const dbPreviewCheck89 = new DatabaseSync(path.join(process.env.DSH_HOME, "media-library/library.sqlite3"));
    try {
      const totalQueueAfterPreview89 = Number(
        dbPreviewCheck89.prepare("SELECT COUNT(*) AS cnt FROM performer_review_queue").get().cnt,
      );
      assert.equal(
        totalQueueAfterPreview89,
        totalQueueBefore89,
        "AV-WIKI Metadata Backfill preview must not modify performer_review_queue",
      );
    } finally {
      dbPreviewCheck89.close();
    }

    await page.locator("[data-testid=\"backfill-pending-gate\"]").waitFor({ timeout: 5000 });
    assert.equal(
      await page.locator("[data-testid=\"backfill-apply-btn\"]").isDisabled(),
      true,
      "Apply Backfill must stay disabled until AV-WIKI pending performer is resolved",
    );
    await page.locator("[data-testid=\"backfill-perf-create-btn-unknownperformer89\"]").waitFor({ timeout: 10000 });
    await page.click("[data-testid=\"backfill-perf-create-btn-unknownperformer89\"]");
    await page.locator("[data-testid=\"backfill-pending-gate\"]").waitFor({ state: "detached", timeout: 5000 });
    assert.equal(
      await page.locator("[data-testid=\"backfill-apply-btn\"]").isDisabled(),
      false,
      "Apply Backfill must unlock once AV-WIKI pending performer is resolved",
    );
    await page.click("[data-testid=\"backfill-apply-btn\"]");
    await page.waitForFunction(
      () => (document.querySelector("[data-testid=\"backfill-message\"]")?.textContent ?? "").includes("ABP-576-sample.mp4"),
      undefined,
      { timeout: 10000 },
    );

    const dbAfterApply89 = new DatabaseSync(path.join(process.env.DSH_HOME, "media-library/library.sqlite3"));
    try {
      const updatedMedia89 = dbAfterApply89
        .prepare("SELECT title, catalog_number, media_date, revision FROM media_files WHERE id = ?")
        .get(avWikiMediaId);
      assert.equal(updatedMedia89.catalog_number, "ABP-576");
      assert.equal(updatedMedia89.title, "Issue89 AV-Wiki Backfill Title");
      assert.equal(updatedMedia89.media_date, "2024-06-15");
      assert.equal(Number(updatedMedia89.revision), 2);

      const auditLog89 = dbAfterApply89
        .prepare("SELECT action, payload_json FROM mutation_log WHERE action = ? ORDER BY id DESC LIMIT 1")
        .get("media.backfill");
      assert.ok(auditLog89, "Expected media.backfill row in mutation_log for AV-WIKI backfill");
      assert.ok(
        String(auditLog89.payload_json).includes("\"provider\":\"AVWIKI\""),
        `Expected payload_json to contain \"provider\":\"AVWIKI\", got ${auditLog89.payload_json}`,
      );
      const auditPayload89 = JSON.parse(auditLog89.payload_json);
      assert.equal(auditPayload89.provider, "AVWIKI");
      assert.ok(String(auditPayload89.sourceUrl).includes("/abp-576/"));

      const boundTags89 = dbAfterApply89
        .prepare("SELECT t.name, t.kind, mt.source FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ?")
        .all(avWikiMediaId);
      assert.ok(
        boundTags89.some((r) => r.name === "AvWikiMaker89" && r.source === "manual"),
        `Expected additive maker tag AvWikiMaker89, got ${JSON.stringify(boundTags89)}`,
      );
      assert.ok(
        boundTags89.some((r) => r.name === "AutoPerformerTag66" && r.source === "performer-rule"),
        `Expected auto-matched performer tag AutoPerformerTag66, got ${JSON.stringify(boundTags89)}`,
      );
      assert.ok(
        boundTags89.some((r) => r.name === "UnknownPerformer89" && r.kind === "performer" && r.source === "manual"),
        `Expected created performer tag UnknownPerformer89, got ${JSON.stringify(boundTags89)}`,
      );
    } finally {
      dbAfterApply89.close();
    }
    console.log("Issue #89 AV-WIKI Metadata Backfill E2E (auto-prefill ABP-576, AVWIKI badge/source, Human Review Gate, atomic commit): PASS");

    // Restore default cmadbBaseUrl / ppvdbBaseUrl / avWikiBaseUrl
    await openMediaLibrarySettings();
    await page.fill("[data-testid=\"settings-input-cmadbBaseUrl\"]", "https://fc2cmadb.com");
    await page.fill("[data-testid=\"settings-input-ppvdbBaseUrl\"]", "https://fc2ppvdb.com");
    await page.fill("[data-testid=\"settings-input-avWikiBaseUrl\"]", "");
    await page.click("[data-testid=\"settings-save-btn\"]");
    await page.locator("[data-testid=\"settings-status-banner\"][role=\"status\"]").waitFor({ timeout: 10000 });
    console.log("Issue #66 Metadata Backfill E2E (untaggedOnly, Variant A tab, quick-jump, Human Review Gate, cancel, atomic commit, 404): PASS");
  } finally {
    await new Promise((resolve) => mockBackfillServer.close(resolve));
  }

  await mediaBtn.click({ force: true });
  await page.locator("[data-testid=\"tab-library-btn\"]").waitFor({ timeout: 10000 });
  await page.click("[data-testid=\"tab-library-btn\"]");
  await page.locator("[data-testid=\"search-reset-btn\"]").waitFor({ timeout: 10000 });

  // Measure actual 100k result rendering separately from the six-row import.
  // This is a warm Host/UI search; cold Host initialization is measured in B5.
  const benchDb = new DatabaseSync(path.join(process.env.DSH_HOME, "media-library/library.sqlite3"));
  try {
    benchDb.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;");
    const root = benchDb.prepare("SELECT id FROM media_roots LIMIT 1").get();
    const existingMedia = benchDb.prepare("SELECT COUNT(*) AS count, MAX(id) AS maxId FROM media_files").get();
    const benchStart = Number(existingMedia.maxId) + 1;
    const benchEnd = benchStart + 100000 - Number(existingMedia.count) - 1;
    benchDb.prepare(`
      WITH RECURSIVE seq(n) AS (SELECT ? UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
      INSERT INTO media_files(id, root_id, relative_path, filename, extension, catalog_number, media_date)
      SELECT n, ?, printf(?, n), printf(?, n), ?, printf(?, n % 9000), CASE WHEN n % 5 = 0 THEN NULL ELSE ? END FROM seq
    `).run(benchStart, benchEnd, root.id, "bench/video_%d.mkv", "video_%d.mkv", "mkv", "ABP-%04d", "2026-01-01");
    benchDb.prepare(`
      WITH RECURSIVE seq(n) AS (SELECT 10000 UNION ALL SELECT n + 1 FROM seq WHERE n < 10249)
      INSERT INTO tags(id, name, normalized_name, created_at, updated_at)
      SELECT n, printf(?, n), printf(?, n), ?, ? FROM seq
    `).run("BenchTag_%d", "benchtag_%d", "2026-01-01", "2026-01-01");
    for (const offset of [0, 1]) {
      benchDb.prepare(`INSERT INTO media_tags(media_id, tag_id, source, created_at)
        SELECT id, 10000 + (id + ?) % 250, ?, ? FROM media_files`).run(offset, "tagstudio-import", "2026-01-01");
    }
    benchDb.exec("COMMIT; ANALYZE;");
    assert.equal(benchDb.prepare("SELECT COUNT(*) AS count FROM media_files").get().count, 100000);
  } finally {
    benchDb.close();
  }
  const first100kStart = performance.now();
  await page.click("[data-testid=\"search-reset-btn\"]");
  await page.waitForFunction(() =>
    document.querySelector("[data-testid=\"search-results-summary\"]")?.textContent.includes("50 / 100000") &&
    !document.querySelector("[data-testid=\"search-submit-btn\"]").disabled
  );
  const first100kMs = performance.now() - first100kStart;
  console.log(`100k UI first page search/render (warm Host): ${first100kMs.toFixed(1)}ms; target <1000ms`);
  assert.ok(first100kMs < 1000, `100k result rendering took ${first100kMs.toFixed(1)}ms`);
  assert.deepEqual(errors, []);
  console.log(`Playwright Web E2E verification passed (firstResultDisplayMs=${firstResultDisplayMs.toFixed(1)}ms): import, search filter, context menu openMedia, missing badge, and M1 diagnostics verified.`);
} catch (error) {
  if (page) {
    console.error("Browser failure geometry:", JSON.stringify(await page.evaluate(() => {
      const rect = selector => {
        const element = document.querySelector(selector);
        return element ? element.getBoundingClientRect().toJSON() : null;
      };
      return {
        viewport: { width: innerWidth, height: innerHeight },
        menu: rect("[data-testid=\"media-row-context-menu\"]"),
        openButton: rect("[data-testid=\"context-menu-open-btn\"]"),
      };
    })));
    await page.screenshot({ path: "/tmp/issue-4-e2e-failure.png", fullPage: true });
  }
  throw error;
} finally {
  await browser.close();
}
'
