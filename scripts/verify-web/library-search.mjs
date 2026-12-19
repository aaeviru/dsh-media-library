import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export async function verifyLibrarySearch({ page, fixtureDb, dshHome, errors }) {
  const h2 = await page.locator('h2').allTextContents();
  assert.ok(h2.some((text) => text.includes('Media Library') || text.includes('媒体库')), `Unexpected h2: ${JSON.stringify(h2)}`);

  // Verify initial empty state and import fixture via UI
  await page.waitForSelector('[data-testid="empty-results-state"]', { timeout: 5000 });
  await page.fill('[data-testid="import-source-input"]', fixtureDb);
  const tImportStart = performance.now();
  await page.click('[data-testid="import-submit-btn"]');
  await page.waitForFunction(
    () =>
      document.querySelectorAll('tr[data-testid^="media-row-"]').length === 6 &&
      !document.querySelector('[data-testid="search-submit-btn"]').disabled,
    undefined,
    { timeout: 10000 },
  );
  const firstResultDisplayMs = performance.now() - tImportStart;
  console.log(`UI first result display (including fixture import): ${firstResultDisplayMs.toFixed(1)}ms; target <1000ms`);
  assert.ok(firstResultDisplayMs < 1000, `Expected UI first result display <1000ms, took ${firstResultDisplayMs.toFixed(1)}ms`);

  const rowCount = await page.locator('tr[data-testid^="media-row-"]').count();
  assert.equal(rowCount, 6, `Expected 6 imported media rows, found ${rowCount}`);

  const waitRows = async (count) => {
    await page.waitForFunction(
      (expected) =>
        document.querySelectorAll('tr[data-testid^="media-row-"]').length === expected &&
        !document.querySelector('[data-testid="search-submit-btn"]').disabled,
      count,
    );
  };
  const search = async (count) => {
    await page.click('[data-testid="search-submit-btn"]');
    await waitRows(count);
  };
  const reset = async () => {
    await page.click('[data-testid="search-reset-btn"]');
    await waitRows(6);
  };

  // Alias suggestions identify the same tag; selecting two tags takes their intersection.
  const suggestions = page.locator('[data-testid="tag-suggestions-list"]');
  await page.fill('[data-testid="tag-search-input"]', 'Studio Alpha');
  const studioOption = suggestions.getByRole('button', { name: /^Studio Alpha/ });
  await studioOption.waitFor();
  const studioTestId = await studioOption.getAttribute('data-testid');
  await page.fill('[data-testid="tag-search-input"]', 'alpha');
  await page.locator(`[data-testid="${studioTestId}"]`).click();
  // Studio Alpha is parent of Performer A in the M2 fixture -> matches 3 rows transitively
  await waitRows(3);
  await page.fill('[data-testid="tag-search-input"]', 'fav');
  await suggestions.getByRole('button', { name: /^Favorite / }).click();
  await waitRows(1);
  assert.ok((await page.locator('tr[data-testid^="media-row-"]').innerText()).includes('LIB-101_part1'));
  await reset();

  // Catalog prefix mode, inclusive date bounds, literal text, empty and error states.
  await page.fill('[data-testid="search-catalog-input"]', 'lib');
  await search(0);
  await page.click('[data-testid="catalog-mode-prefix"]');
  await search(2);
  await reset();
  await page.fill('[data-testid="search-date-from-input"]', '2026-10-15');
  await page.fill('[data-testid="search-date-to-input"]', '2026-11-01');
  await search(3);
  await reset();
  await page.fill('[data-testid="search-keyword-input"]', '中文目录');
  await search(1);
  await reset();
  await page.fill('[data-testid="search-date-from-input"]', 'not-a-date');
  await page.click('[data-testid="search-submit-btn"]');
  await page.locator('[data-testid="media-library-error-banner"]').waitFor();
  await reset();

  // Unary Typert RPCs use HTTP; hold a real response until busy is asserted.
  const searchRoute = '**/api/mediaLibrary/searchMedia';
  let releaseResponse;
  const responseGate = new Promise((resolve) => {
    releaseResponse = resolve;
  });
  await page.route(searchRoute, async (route) => {
    const response = await route.fetch();
    await responseGate;
    await route.fulfill({ response });
  });
  try {
    const requested = page.waitForRequest(searchRoute);
    await page.click('[data-testid="search-submit-btn"]');
    await requested;
    assert.equal(await page.locator('[data-testid="search-submit-btn"]').isDisabled(), true);
  } finally {
    releaseResponse();
  }
  await waitRows(6);
  await page.unroute(searchRoute);
  console.log('Browser busy state verified with a controlled real-RPC response delay.');
  console.log('Browser filters verified: alias identity, tag AND, exact/prefix, inclusive dates, text, empty and error recovery.');

  // Test catalog filter ("ABP-909")
  await page.fill('[data-testid="search-catalog-input"]', 'ABP-909');
  await page.click('[data-testid="search-submit-btn"]');
  const filteredRows = page.locator('tr[data-testid^="media-row-"]');
  await assert.doesNotReject(() =>
    page.waitForFunction(() => document.querySelectorAll('tr[data-testid^="media-row-"]').length === 1),
  );

  await filteredRows.first().focus();
  await page.keyboard.press('r');
  await page.waitForFunction(() => {
    const text = document.querySelector('[data-testid="last-action-banner"]')?.textContent;
    return text?.includes('reveal(') && text.includes('FILE_NOT_FOUND');
  });
  await filteredRows.first().focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => {
    const text = document.querySelector('[data-testid="last-action-banner"]')?.textContent;
    return text?.includes('open(') && text.includes('FILE_NOT_FOUND');
  });
  await filteredRows.first().scrollIntoViewIfNeeded();
  await filteredRows.first().locator('td').nth(1).click({ button: 'right' });
  await page.locator('[data-testid="media-row-context-menu"]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-testid="media-row-context-menu"]').waitFor({ state: 'detached' });
  console.log('Browser keyboard actions verified: R reveal, Enter open, Escape dismiss; actual Host RPC returns FILE_NOT_FOUND on Linux.');

  // Test context menu -> Open Default Player on missing NAS file
  await filteredRows.first().locator('td').nth(1).click({ button: 'right' });
  await page.waitForSelector('[data-testid="media-row-context-menu"]', { timeout: 3000 });
  await page.click('[data-testid="context-menu-open-btn"]');
  await page.waitForSelector('[data-testid="last-action-banner"]', { timeout: 5000 });

  const toastText = await page.locator('[data-testid="last-action-banner"]').innerText();
  assert.ok(toastText.includes('FILE_NOT_FOUND'), `Expected FILE_NOT_FOUND in toast banner, got: ${toastText}`);
  await page.waitForSelector('[data-testid="media-status-missing"]', { timeout: 3000 });

  // Also verify M1 spike diagnostics drawer remains functional
  if (!(await page.locator('[data-testid="diagnostics-drawer"]').isVisible())) {
    await page.click('[data-testid="toggle-diagnostics-btn"]');
  }
  await page.waitForSelector('[data-testid="diagnostics-drawer"]', { timeout: 3000 });
  await page
    .locator('[data-testid="diagnostics-drawer"]')
    .getByRole('button', { name: /Open Default Player|调用默认播放器打开/i })
    .last()
    .click();
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="last-action-banner"]')?.textContent.includes('m1-missing-file'),
  );

  const bodyText = await page.locator('body').innerText();
  assert.ok(bodyText.includes('m1-missing-file') && bodyText.includes('FILE_NOT_FOUND'), 'Expected M1 spike result for m1-missing-file');
  assert.deepEqual(errors, []);
  await page.click('[data-testid="tab-library-btn"]');

  // Add anonymous rows to the isolated destination DB to exercise actual UI pagination.
  const db = new DatabaseSync(path.join(dshHome, 'media-library/library.sqlite3'));
  try {
    const root = db.prepare('SELECT id FROM media_roots LIMIT 1').get();
    const insert = db.prepare(`
      INSERT INTO media_files(id, root_id, relative_path, filename, extension, catalog_number, media_date)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (let id = 1000; id < 1060; id++) {
      insert.run(id, root.id, `page${id}.mkv`, `page${id}.mkv`, 'mkv', `PAGE-${id}`, '2020-01-01');
    }
    const updateStatus = db.prepare('UPDATE media_files SET status = ? WHERE id = ?');
    for (const [id, status] of [[1000, 'offline'], [1001, 'unmapped'], [1002, 'permission_denied']]) {
      updateStatus.run(status, id);
    }
  } finally {
    db.close();
  }
  await page.click('[data-testid="search-reset-btn"]');
  await waitRows(50);
  await page.fill('[data-testid="search-catalog-input"]', 'ABP-909');
  await page.click('[data-testid="load-more-btn"]');
  await page.locator('[data-testid="load-more-btn"]').waitFor({ state: 'detached' });
  const pageSummary = await page.locator('[data-testid="search-results-summary"]').innerText();
  const counts = pageSummary.match(/\((\d+) \/ (\d+)/);
  const mixedPagination = !counts || Number(counts[1]) !== 66 || Number(counts[2]) !== 66;
  const pagedIds = await page.locator('tr[data-testid^="media-row-"]').evaluateAll((rows) => rows.map((row) => row.dataset.testid));
  assert.equal(new Set(pagedIds).size, 66, 'Pagination must neither repeat nor omit rows');
  for (const status of ['offline', 'unmapped', 'permission_denied']) {
    await page.locator(`[data-testid="media-status-${status}"]`).waitFor();
  }
  await page.locator('[data-testid="media-status-missing"]').first().waitFor();
  console.log(`Pagination after editing draft filters and loading more: ${pageSummary}`);

  // Issue #68 B4: Multi-column sorting, NULLS LAST, filter retention, and page-1 reset
  const waitSortState = async (expectedRows, expectedTotal, expectedFirstRowSubstr) => {
    await page.waitForFunction(
      ([rowsCount, totalCount, firstSubstr]) => {
        const submitBtn = document.querySelector('[data-testid="search-submit-btn"]');
        if (!submitBtn || submitBtn.disabled) return false;
        const rows = document.querySelectorAll('tr[data-testid^="media-row-"]');
        if (rows.length !== rowsCount) return false;
        const summary = document.querySelector('[data-testid="search-results-summary"]')?.textContent ?? '';
        if (!summary.includes(`(${rowsCount} / ${totalCount}`)) return false;
        if (firstSubstr && !(rows[0]?.textContent ?? '').includes(firstSubstr)) return false;
        return true;
      },
      [expectedRows, expectedTotal, expectedFirstRowSubstr],
    );
  };

  assert.equal(
    await page.locator('[data-testid="library-main-view"] select').count(),
    0,
    'Zero native <select> elements allowed in Media Library view',
  );
  await page.click('[data-testid="search-reset-btn"]');
  await waitSortState(50, 66, 'LIB-101');
  assert.equal(await page.locator('[data-testid="sort-field-media_date"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('[data-testid="sort-order-toggle-btn"]').getAttribute('data-sort-order'), 'desc');
  assert.equal(await page.locator('[data-testid="sort-order-toggle-btn"]').getAttribute('aria-pressed'), 'false');

  // Load page 2 (66 / 66), then switch sort field -> must restart at page 1 (50 / 66)
  await page.click('[data-testid="load-more-btn"]');
  await waitSortState(66, 66, 'LIB-101');
  await page.click('[data-testid="sort-field-filename"]');
  await waitSortState(50, 66, 'video.mp4');
  assert.equal(await page.locator('[data-testid="sort-field-filename"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('[data-testid="sort-field-media_date"]').getAttribute('aria-pressed'), 'false');

  // Toggle direction to asc -> must restart at page 1 and reverse order
  await page.click('[data-testid="load-more-btn"]');
  await waitSortState(66, 66, 'video.mp4');
  await page.click('[data-testid="sort-order-toggle-btn"]');
  await waitSortState(50, 66, '2026-10-15_ABP-909');
  assert.equal(await page.locator('[data-testid="sort-order-toggle-btn"]').getAttribute('data-sort-order'), 'asc');
  assert.equal(await page.locator('[data-testid="sort-order-toggle-btn"]').getAttribute('aria-pressed'), 'true');

  // Added Time asc -> NULLS LAST keeps earliest non-null imported row (untagged_clip.mp4, 2026-08-02) first
  await page.click('[data-testid="sort-field-added_at"]');
  await waitSortState(50, 66, 'untagged_clip.mp4');
  await page.click('[data-testid="sort-order-toggle-btn"]');
  await waitSortState(50, 66, 'video.mp4');

  // Catalog No. desc -> SSIS-999 first
  await page.click('[data-testid="sort-field-catalog_number"]');
  await waitSortState(50, 66, 'SSIS-999');

  // Filter retention + page-1 reset across sort field and direction switches,
  // including when the user has unsubmitted draft edits in the filter form.
  await page.click('[data-testid="catalog-mode-prefix"]');
  await page.fill('[data-testid="search-catalog-input"]', 'PAGE-10');
  await page.click('[data-testid="search-submit-btn"]');
  await waitSortState(50, 60, 'PAGE-1059');
  await page.click('[data-testid="load-more-btn"]');
  await waitSortState(60, 60, 'PAGE-1059');
  // Edit draft catalog input & mode WITHOUT submitting; sort switches must preserve applied PAGE-10 prefix filter.
  await page.click('[data-testid="catalog-mode-exact"]');
  await page.fill('[data-testid="search-catalog-input"]', 'ABP-909');
  await page.click('[data-testid="sort-order-toggle-btn"]');
  await waitSortState(50, 60, 'PAGE-1000');
  assert.equal(await page.locator('[data-testid="search-catalog-input"]').inputValue(), 'ABP-909');
  await page.click('[data-testid="sort-field-filename"]');
  await waitSortState(50, 60, 'page1000.mkv');
  await page.click('[data-testid="load-more-btn"]');
  await waitSortState(60, 60, 'page1000.mkv');
  const filteredSortedIds = await page.locator('tr[data-testid^="media-row-"]').evaluateAll((rows) => rows.map((r) => r.dataset.testid));
  assert.equal(new Set(filteredSortedIds).size, 60, 'Filtered sorted pagination must neither repeat nor omit rows');
  // Submitting now applies the previously edited draft ("ABP-909" exact) under the active filename asc sort.
  await page.click('[data-testid="search-submit-btn"]');
  await waitSortState(1, 1, '2026-10-15_ABP-909');

  // Reset restores default sort (media_date desc) and full 50 / 66 page 1
  await page.click('[data-testid="search-reset-btn"]');
  await waitSortState(50, 66, 'LIB-101');
  assert.equal(await page.locator('[data-testid="sort-field-media_date"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('[data-testid="sort-order-toggle-btn"]').getAttribute('data-sort-order'), 'desc');
  assert.equal(await page.locator('[data-testid="sort-order-toggle-btn"]').getAttribute('aria-pressed'), 'false');
  console.log('Issue #68 B4 browser sorting verified: all 4 fields, asc/desc toggle, NULLS LAST, filter retention, and page-1 reset.');

  // A context menu must remain clickable when invoked at a row edge.
  const edgeRow = page.locator('tr[data-testid^="media-row-"]').first();
  await edgeRow.scrollIntoViewIfNeeded();
  const rowBox = await edgeRow.boundingBox();
  await edgeRow.click({ button: 'right', position: { x: rowBox.width - 4, y: rowBox.height / 2 } });
  const menuBox = await page.locator('[data-testid="media-row-context-menu"]').boundingBox();
  const viewport = page.viewportSize();
  const clippedMenu =
    menuBox.x < 0 ||
    menuBox.y < 0 ||
    menuBox.x + menuBox.width > viewport.width ||
    menuBox.y + menuBox.height > viewport.height;
  console.log('Context menu edge geometry:', JSON.stringify({ menuBox, viewport, clippedMenu }));
  assert.deepEqual(
    { mixedPagination: Boolean(mixedPagination), clippedMenu },
    { mixedPagination: false, clippedMenu: false },
    'UI acceptance requires consistent pagination and a context menu contained in the viewport',
  );
  await page.click('[data-testid="context-menu-open-btn"]');
  await page.locator('[data-testid="media-row-context-menu"]').waitFor({ state: 'detached' });

  // Bottom/right corner and a narrow viewport must also leave both actions visible.
  await page.setViewportSize({ width: 640, height: 480 });
  await edgeRow.scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await edgeRow.evaluate((element) =>
    element.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: 638,
        clientY: 478,
        button: 2,
      }),
    ),
  );
  const cornerBox = await page.locator('[data-testid="media-row-context-menu"]').boundingBox();
  assert.ok(cornerBox.x >= 0 && cornerBox.y >= 0 && cornerBox.x + cornerBox.width <= 640 && cornerBox.y + cornerBox.height <= 480);
  await page.click('[data-testid="context-menu-reveal-btn"]');
  await page.locator('[data-testid="media-row-context-menu"]').waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1440, height: 900 });

  return { firstResultDisplayMs };
}
