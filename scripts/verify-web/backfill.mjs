import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertTagPickerGeometry, openMediaLibrarySettings } from './helpers.mjs';

export async function verifyBackfill({ page, mediaBtn, dshHome }) {
  // Issue #66 Metadata Backfill v1 E2E: untaggedOnly filter, Variant A standalone tab, quick jump,
  // Human Review Gate (tag preview badges, performer disambiguation, clean cancel, atomic commit, 404 error).
  const mockBackfillServer = http.createServer((req, res) => {
    if (req.url === '/articles/4512345') {
      const payload = JSON.stringify({
        props: {
          article: {
            video_id: '4512345',
            title: 'Issue66 Remote Backfill Title',
            writer: { name: 'BackfillWriter66' },
            published_at: '2025-11-18',
            actresses: [{ name: 'AutoPerformer66' }, { name: 'UnknownPerformer66' }],
            tags: [{ name: 'M3_Target_A' }, { name: 'alpha' }, { name: 'BackfillE2ENewTag' }],
          },
        },
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body><script data-page="app" type="application/json">${payload}</script></body></html>`);
      return;
    }
    if (req.url === '/abp-576/' || req.url === '/abp-576') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>ABP-576：Issue89 AV-Wiki Backfill Titleに出てるAV女優名まとめ | AV-WIKI</title></head><body><article><dl class="dltable"><dt>AV女優名</dt><dd><a href="https://av-wiki.net/av-actress/auto89/">AutoPerformer66</a> <a href="https://av-wiki.net/av-actress/unknown89/">UnknownPerformer89</a></dd><dt>メーカー</dt><dd><a href="https://av-wiki.net/maker/maker89/">AvWikiMaker89</a></dd><dt>メーカー品番</dt><dd>ABP-576</dd><dt>配信開始日</dt><dd>2024-06-15</dd></dl></article></body></html>');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });
  await new Promise((resolve) => mockBackfillServer.listen(0, '127.0.0.1', resolve));
  const mockBackfillPort = mockBackfillServer.address().port;
  const mockBackfillUrl = `http://127.0.0.1:${mockBackfillPort}`;

  const dbPath = path.join(dshHome, 'media-library/library.sqlite3');

  try {
    // Point metadata base URLs to the local mock server via SettingsPage volatile hot-reload
    await openMediaLibrarySettings(page);
    await page.fill('[data-testid="settings-input-cmadbBaseUrl"]', mockBackfillUrl);
    await page.fill('[data-testid="settings-input-ppvdbBaseUrl"]', mockBackfillUrl);
    await page.fill('[data-testid="settings-input-avWikiBaseUrl"]', mockBackfillUrl);
    await page.click('[data-testid="settings-save-btn"]');
    await page.locator('[data-testid="settings-status-banner"][role="status"]').waitFor({ timeout: 10000 });

    const db66 = new DatabaseSync(dbPath);
    let untaggedMediaId;
    let untaggedRevBefore;
    let avWikiMediaId;
    let autoPerformerTagId;
    try {
      const rootRow66 = db66.prepare('SELECT id FROM media_roots LIMIT 1').get();
      assert.ok(rootRow66, 'Expected a media_roots row for Issue #66 E2E');
      const nowIso66 = new Date().toISOString();
      const insertedMedia66 = db66
        .prepare(
          'INSERT INTO media_files (root_id, relative_path, filename, extension, title, catalog_number, media_date, added_at, status, revision) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 1)',
        )
        .run(rootRow66.id, 'backfill/issue66_backfill_clip.mp4', 'issue66_backfill_clip.mp4', 'mp4', nowIso66, 'indexed');
      untaggedMediaId = Number(insertedMedia66.lastInsertRowid);
      untaggedRevBefore = 1;

      const insertedMedia89 = db66
        .prepare(
          'INSERT INTO media_files (root_id, relative_path, filename, extension, title, catalog_number, media_date, added_at, status, revision) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 1)',
        )
        .run(rootRow66.id, 'backfill/ABP-576-sample.mp4', 'ABP-576-sample.mp4', 'mp4', nowIso66, 'indexed');
      avWikiMediaId = Number(insertedMedia89.lastInsertRowid);

      db66
        .prepare('INSERT OR IGNORE INTO tags (name, normalized_name, kind, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, 1)')
        .run('AutoPerformerTag66', 'autoperformertag66', 'performer', nowIso66, nowIso66);
      autoPerformerTagId = Number(
        db66.prepare('SELECT id FROM tags WHERE normalized_name = ?').get('autoperformertag66').id,
      );
      db66
        .prepare(
          'INSERT OR REPLACE INTO performer_aliases (normalized_name, raw_alias, tag_id, policy, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run('autoperformer66', 'AutoPerformer66', autoPerformerTagId, 'auto', '', nowIso66, nowIso66);
    } finally {
      db66.close();
    }

    await mediaBtn.click({ force: true });
    await page.locator('[data-testid="tab-library-btn"]').waitFor({ timeout: 10000 });
    await page.click('[data-testid="tab-library-btn"]');
    await page.locator('[data-testid="untagged-only-toggle-btn"]').waitFor({ timeout: 10000 });

    // B1: Toggle untaggedOnly ON in Media Library -> tagged LIB-101 excluded; stacking keyword narrows to issue66_backfill_clip.mp4
    await page.click('[data-testid="untagged-only-toggle-btn"]');
    await page.waitForFunction(
      () => {
        const btn = document.querySelector('[data-testid="untagged-only-toggle-btn"]');
        if (btn?.getAttribute('aria-pressed') !== 'true') return false;
        const submitBtn = document.querySelector('[data-testid="search-submit-btn"]');
        if (!submitBtn || submitBtn.disabled) return false;
        const rows = Array.from(document.querySelectorAll('tr[data-testid^="media-row-"]'));
        return rows.length > 0 && !rows.some((r) => (r.textContent ?? '').includes('LIB-101'));
      },
      undefined,
      { timeout: 10000 },
    );
    await page.fill('[data-testid="search-keyword-input"]', 'issue66_backfill_clip');
    await page.click('[data-testid="search-submit-btn"]');
    await page.waitForFunction(
      (targetId) => {
        const submitBtn = document.querySelector('[data-testid="search-submit-btn"]');
        if (!submitBtn || submitBtn.disabled) return false;
        const rows = Array.from(document.querySelectorAll('tr[data-testid^="media-row-"]'));
        return rows.length === 1 && rows[0]?.getAttribute('data-testid') === `media-row-${targetId}`;
      },
      untaggedMediaId,
      { timeout: 10000 },
    );

    // Verify compact single-line row action buttons with descriptive tooltips in Media Library table
    const rowActionIds = [
      `open-media-btn-${untaggedMediaId}`,
      `reveal-media-btn-${untaggedMediaId}`,
      `backfill-media-btn-${untaggedMediaId}`,
      `move-media-btn-${untaggedMediaId}`,
      `delete-media-btn-${untaggedMediaId}`,
    ];
    const rowActionExpected = [
      /^(Open|打开)$/,
      /^(Reveal|定位)$/,
      /^(Backfill|补全)$/,
      /^(Move|移动)$/,
      /^(Delete|删除)$/,
    ];
    const rowActionBoxes = [];
    for (let i = 0; i < rowActionIds.length; i++) {
      const btnLoc = page.locator(`[data-testid="${rowActionIds[i]}"]`);
      await btnLoc.waitFor({ timeout: 5000 });
      const text = (await btnLoc.innerText()).trim();
      assert.match(text, rowActionExpected[i], `Expected compact action label for ${rowActionIds[i]}, got: ${text}`);
      const titleAttr = (await btnLoc.getAttribute('title')) ?? '';
      assert.ok(titleAttr.trim().length > 0, `Expected non-empty title tooltip on ${rowActionIds[i]}`);
      const box = await btnLoc.boundingBox();
      assert.ok(box && box.height <= 36, `Expected single-line button height for ${rowActionIds[i]}, got ${JSON.stringify(box)}`);
      rowActionBoxes.push(box);
    }
    const firstActionY = rowActionBoxes[0].y;
    for (let i = 1; i < rowActionBoxes.length; i++) {
      assert.ok(
        Math.abs(rowActionBoxes[i].y - firstActionY) <= 2,
        `Expected all row action buttons on one horizontal line, got ${JSON.stringify(rowActionBoxes)}`,
      );
    }

    // B2: Right-click context menu quick-jump into standalone Metadata Backfill tab
    const untaggedRowLoc = page.locator(`[data-testid="media-row-${untaggedMediaId}"]`);
    await untaggedRowLoc.click({ button: 'right' });
    await page.locator('[data-testid="ctx-backfill-media"]').waitFor({ timeout: 5000 });
    await page.click('[data-testid="ctx-backfill-media"]');
    await page.locator('[data-testid="backfill-panel"]').waitFor({ timeout: 10000 });
    assert.equal(
      await page.locator('[data-testid="library-main-view"]').isVisible(),
      false,
      'Expected Media Library view to be hidden when Metadata Backfill tab is active',
    );
    assert.equal(
      await page.locator('[data-testid="backfill-panel"] select').count(),
      0,
      'Zero native <select> elements allowed in Metadata Backfill panel',
    );
    assert.equal(
      await page.locator('[data-testid="backfill-untagged-toggle"]').getAttribute('aria-pressed'),
      'true',
      'Metadata Backfill untagged-only toggle must default to ON',
    );

    // Variant A side-by-side master-detail layout check on 1440x900 desktop viewport
    await page.locator('[data-testid="backfill-detail"]').waitFor({ timeout: 10000 });
    const bfListBox = await page.locator('[data-testid="backfill-list"]').boundingBox();
    const bfDetailBox = await page.locator('[data-testid="backfill-detail"]').boundingBox();
    assert.ok(
      bfListBox && bfDetailBox && bfDetailBox.x >= bfListBox.x + bfListBox.width - 4,
      `Expected side-by-side Variant A layout in MetadataBackfillPanel, got list=${JSON.stringify(bfListBox)} detail=${JSON.stringify(bfDetailBox)}`,
    );

    // B3 + B4 + B6: Manual FC2 override fetch -> pending performer blocks Apply -> Cancel leaves 0 DB writes
    await page.fill('[data-testid="backfill-code-input"]', '4512345');
    await page.click('[data-testid="backfill-fetch-btn"]');
    await page.locator('[data-testid="backfill-apply-btn"]').waitFor({ timeout: 10000 });
    await page.locator('[data-testid="backfill-pending-gate"]').waitFor({ timeout: 5000 });
    assert.equal(
      await page.locator('[data-testid="backfill-apply-btn"]').isDisabled(),
      true,
      'Apply Backfill must be disabled while pending performers remain unresolved',
    );

    // Verify tag preview badges (name, alias, new) in candidate tag section
    await page.waitForFunction(
      () => {
        const pills = Array.from(document.querySelectorAll('[data-testid="backfill-candidate-tags"] [data-match-state]'));
        const states = new Set(pills.map((el) => el.getAttribute('data-match-state')));
        return states.has('name') && states.has('alias') && states.has('new');
      },
      undefined,
      { timeout: 10000 },
    );

    await page.click('[data-testid="backfill-perf-picker-input-unknownperformer66"]');
    await assertTagPickerGeometry(
      page,
      'MetadataBackfillPanelPerformerEditor',
      'backfill-perf-picker-input-unknownperformer66',
      'backfill-perf-picker-dropdown-unknownperformer66',
      true,
    );
    await page.keyboard.press('Escape');

    await page.click('[data-testid="backfill-tag-picker-input"]');
    await assertTagPickerGeometry(page, 'MetadataBackfillPanel', 'backfill-tag-picker-input', 'backfill-tag-picker-dropdown', false);
    // Issue #120 B1/B2: verify unclipped height, forced top flip on resize while open, and scroll tracking while open
    try {
      const bfInputLoc = page.locator('[data-testid="backfill-tag-picker-input"]');
      const bfDropLoc = page.locator('[data-testid="backfill-tag-picker-dropdown"]');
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
      assert.ok(shortInputBox && shortDropBox, 'Issue #120 B2: missing boundingBox after resize');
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
          if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && cur.scrollHeight > cur.clientHeight) {
            const before = cur.scrollTop;
            cur.scrollTop = Math.max(0, before - 80);
            if (cur.scrollTop === before) cur.scrollTop = before + 80;
            return cur.scrollTop - before;
          }
          cur = cur.parentElement;
        }
        return 0;
      });
      assert.notEqual(scrolledDelta, 0, 'Issue #120 B2: expected scrollable ancestor to scroll while dropdown is open');
      await waitNextFrame();
      const scrolledInputBox = await bfInputLoc.boundingBox();
      const scrolledDropBox = await bfDropLoc.boundingBox();
      assert.ok(scrolledInputBox && scrolledDropBox, 'Issue #120 B2: missing boundingBox after scroll');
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
    await page.keyboard.press('Escape');
    console.log('Issue #97 & #120 TagPicker dropdown geometry, portal unclip, flip, resize & scroll E2E: PASS');

    // Verify zero performer_review_queue writes during fetch, and Cancel writes nothing
    await page.click('[data-testid="backfill-cancel-btn"]');
    await page.locator('[data-testid="backfill-apply-btn"]').waitFor({ state: 'detached', timeout: 5000 });
    const dbCancelCheck = new DatabaseSync(dbPath);
    try {
      const revAfterCancel = Number(dbCancelCheck.prepare('SELECT revision FROM media_files WHERE id = ?').get(untaggedMediaId).revision);
      assert.equal(revAfterCancel, untaggedRevBefore, 'Cancel must not bump media_files.revision');
      const queueCount = Number(
        dbCancelCheck.prepare('SELECT COUNT(*) AS cnt FROM performer_review_queue WHERE media_id = ?').get(untaggedMediaId).cnt,
      );
      assert.equal(queueCount, 0, 'Metadata Backfill preview must never write to performer_review_queue');
    } finally {
      dbCancelCheck.close();
    }

    // Re-fetch, resolve pending performer inline (create performer tag + remember rule), and Apply atomically
    await page.fill('[data-testid="backfill-code-input"]', '4512345');
    await page.click('[data-testid="backfill-fetch-btn"]');
    await page.locator('[data-testid="backfill-perf-create-btn-unknownperformer66"]').waitFor({ timeout: 10000 });
    await page.click('[data-testid="backfill-perf-create-btn-unknownperformer66"]');
    await page.locator('[data-testid="backfill-pending-gate"]').waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await page.locator('[data-testid="backfill-apply-btn"]').isDisabled(),
      false,
      'Apply Backfill must unlock once all pending performers are resolved',
    );
    await page.click('[data-testid="backfill-apply-btn"]');
    await page.locator('[data-testid="backfill-message"]').waitFor({ timeout: 10000 });

    // Verify SQLite atomic commit invariants (B5, B6, B7)
    const dbAfterApply = new DatabaseSync(dbPath);
    try {
      const updatedMedia = dbAfterApply
        .prepare('SELECT title, catalog_number, catalog_source, media_date, date_source, revision FROM media_files WHERE id = ?')
        .get(untaggedMediaId);
      assert.equal(updatedMedia.title, 'Issue66 Remote Backfill Title');
      assert.equal(updatedMedia.catalog_number, 'FC2-PPV-4512345');
      assert.equal(updatedMedia.catalog_source, 'manual');
      assert.equal(updatedMedia.media_date, '2025-11-18');
      assert.equal(updatedMedia.date_source, 'manual');
      assert.equal(Number(updatedMedia.revision), untaggedRevBefore + 1);

      const boundTags = dbAfterApply
        .prepare('SELECT t.name, t.kind, mt.source, mt.confidence FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ?')
        .all(untaggedMediaId);
      const autoRow = boundTags.find((r) => r.name === 'AutoPerformerTag66');
      const createdPerfRow = boundTags.find((r) => r.name === 'UnknownPerformer66');
      const newTagRow = boundTags.find((r) => r.name === 'BackfillE2ENewTag');
      assert.ok(autoRow && autoRow.source === 'performer-rule' && Number(autoRow.confidence) === 1, `Expected performer-rule auto tag, got ${JSON.stringify(autoRow)}`);
      assert.ok(createdPerfRow && createdPerfRow.kind === 'performer' && createdPerfRow.source === 'manual' && createdPerfRow.confidence === null, `Expected created manual performer tag, got ${JSON.stringify(createdPerfRow)}`);
      assert.ok(newTagRow && newTagRow.source === 'manual' && newTagRow.confidence === null, `Expected manual normal tag, got ${JSON.stringify(newTagRow)}`);

      const rememberedAlias = dbAfterApply
        .prepare('SELECT policy FROM performer_aliases WHERE normalized_name = ? LIMIT 1')
        .get('unknownperformer66');
      assert.ok(rememberedAlias, 'Expected remembered performer_aliases rule for UnknownPerformer66');

      const queueCountAfter = Number(
        dbAfterApply.prepare('SELECT COUNT(*) AS cnt FROM performer_review_queue WHERE media_id = ?').get(untaggedMediaId).cnt,
      );
      assert.equal(queueCountAfter, 0, 'Apply Backfill must not write orphan rows to performer_review_queue');

      const auditLog = dbAfterApply
        .prepare('SELECT action, payload_json FROM mutation_log WHERE action = ? ORDER BY id DESC LIMIT 1')
        .get('media.backfill');
      assert.ok(auditLog, 'Expected media.backfill row in mutation_log');
      const auditPayload = JSON.parse(auditLog.payload_json);
      assert.equal(auditPayload.provider, 'FC2CMADB');
      assert.ok(String(auditPayload.sourceUrl).includes('/articles/4512345'));
    } finally {
      dbAfterApply.close();
    }

    // B8: Remote 404 renders error card cleanly with category & URL and leaves revision untouched
    await page.fill('[data-testid="backfill-code-input"]', '9999999');
    await page.click('[data-testid="backfill-fetch-btn"]');
    await page.locator('[data-testid="backfill-fetch-error"]').waitFor({ timeout: 10000 });
    const fetchErrText = await page.locator('[data-testid="backfill-fetch-error"]').innerText();
    assert.ok(fetchErrText.includes('not_found'), `Expected not_found category in error card, got: ${fetchErrText}`);

    // Verify direct manual edit from 404 error state + TagQuickBrowser group tabs & 1-click quick pick
    await page.locator('[data-testid="backfill-manual-edit-btn"]').waitFor({ timeout: 5000 });
    await page.click('[data-testid="backfill-manual-edit-btn"]');
    await page.locator('[data-testid="backfill-tag-browser-group-bar"]').waitFor({ timeout: 10000 });
    await page.locator('[data-testid="backfill-tag-browser-group-kind:performer"]').waitFor({ timeout: 5000 });
    await page.click('[data-testid="backfill-tag-browser-group-all"]');
    const manualQuickPill = page
      .locator('button[data-testid^="backfill-tag-browser-quick-"]:not([disabled])')
      .first();
    await manualQuickPill.waitFor({ timeout: 10000 });
    await manualQuickPill.click();
    assert.equal(
      await manualQuickPill.getAttribute('aria-pressed'),
      'true',
      'Expected 1-click quick tag pick to mark pill active in manual Backfill mode',
    );

    // Issue #136 E2E: two-way synced backfill-tags-input, Clear New Tags, Clear All, and 1-click ⊘ blacklist + Undo + TagMgmt sync
    const bfTagsInput = page.locator('[data-testid="backfill-tags-input"]');
    await bfTagsInput.fill('E2ENoiseA, E2ENoiseB');
    await page.locator('[data-testid="backfill-candidate-tags"] [data-tag-name="E2ENoiseA"]').waitFor({ timeout: 5000 });
    await page.locator('[data-testid="backfill-candidate-tags"] [data-tag-name="E2ENoiseB"]').waitFor({ timeout: 5000 });

    // 1-click ⊘ blacklist on E2ENoiseA -> Undo restores -> blacklist again
    const e2eNoiseAChip = page.locator('[data-testid="backfill-candidate-tags"] [data-tag-name="E2ENoiseA"]');
    await e2eNoiseAChip.locator('button[data-testid^="backfill-blacklist-tag-"]').click();
    await page.locator('[data-testid="backfill-blacklist-undo-bar"]').waitFor({ timeout: 5000 });
    assert.equal(await e2eNoiseAChip.count(), 0, 'Expected E2ENoiseA removed from candidate tags after blacklisting');

    await page.click('[data-testid="backfill-blacklist-undo-btn"]');
    await page.locator('[data-testid="backfill-candidate-tags"] [data-tag-name="E2ENoiseA"]').waitFor({ timeout: 5000 });

    await page
      .locator('[data-testid="backfill-candidate-tags"] [data-tag-name="E2ENoiseA"] button[data-testid^="backfill-blacklist-tag-"]')
      .click();
    await page.locator('[data-testid="backfill-blacklist-undo-bar"]').waitFor({ timeout: 5000 });

    // Clear New Tags and Clear All buttons
    await page.locator('[data-testid="backfill-clear-new-tags-btn"]').click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="backfill-candidate-tags"] [data-match-state="new"]').length === 0,
      undefined,
      { timeout: 5000 },
    );
    await bfTagsInput.fill('E2EClearAllProbe');
    await page.locator('[data-testid="backfill-clear-all-tags-btn"]').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="backfill-tags-input"]')?.value === '',
      undefined,
      { timeout: 5000 },
    );

    // Verify E2ENoiseA synced into TagManagementPanel Scraped Blacklist sub-tab, then remove it
    await page.click('[data-testid="toggle-tag-mgmt-btn"]');
    const blTabBtn = page.locator('[data-testid="tagmgmt-subtab-blacklist"]');
    await blTabBtn.waitFor({ timeout: 5000 });
    await blTabBtn.click();
    await page.locator('[data-testid="tagmgmt-blacklist-list"] [data-normalized-name="e2enoisea"]').waitFor({ timeout: 10000 });
    await page
      .locator('[data-testid="tagmgmt-blacklist-list"] [data-normalized-name="e2enoisea"] button[data-testid^="tagmgmt-blacklist-remove-"]')
      .click();
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="tagmgmt-blacklist-count"]')?.textContent ?? '').trim() === '0',
      undefined,
      { timeout: 10000 },
    );
    await page.click('[data-testid="tagmgmt-subtab-tags"]');

    // Verify TagManagementPanel "Archive & Blacklist" atomically archives + blacklists a tag
    await page.fill('[data-testid="tagmgmt-create-input"]', 'E2EArchiveBlacklistTag');
    await page.click('[data-testid="tagmgmt-create-btn"]');
    await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
    await page.fill('[data-testid="tagmgmt-filter-input"]', 'E2EArchiveBlacklistTag');
    const e2eArchBlRow = page.locator('button[data-testid^="tagmgmt-row-"]', { hasText: 'E2EArchiveBlacklistTag' }).first();
    await e2eArchBlRow.waitFor({ timeout: 10000 });
    await e2eArchBlRow.click();
    await page.locator('[data-testid="tagmgmt-archive-blacklist-btn"]').click();
    await page.locator('[data-testid="tagmgmt-archive-blacklist-confirm-btn"]').click();
    await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
    await page.fill('[data-testid="tagmgmt-filter-input"]', '');
    await page.click('[data-testid="tagmgmt-subtab-blacklist"]');
    await page.locator('[data-testid="tagmgmt-blacklist-list"] [data-normalized-name="e2earchiveblacklisttag"]').waitFor({ timeout: 10000 });
    await page
      .locator('[data-testid="tagmgmt-blacklist-list"] [data-normalized-name="e2earchiveblacklisttag"] button[data-testid^="tagmgmt-blacklist-remove-"]')
      .click();
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="tagmgmt-blacklist-count"]')?.textContent ?? '').trim() === '0',
      undefined,
      { timeout: 10000 },
    );
    await page.click('[data-testid="tagmgmt-subtab-tags"]');
    await page.click('[data-testid="toggle-backfill-panel-btn"]');
    console.log('Issue #136 E2E (two-way backfill-tags-input, Clear New/All, ⊘ blacklist + Undo + TagMgmt sub-tab & Archive+Blacklist): PASS');

    await page.click('[data-testid="backfill-cancel-btn"]');
    await page.locator('[data-testid="backfill-manual-edit-btn"]').waitFor({ timeout: 5000 });

    // Issue #89 AV-WIKI Metadata Backfill E2E: auto-prefill ABP-576, AVWIKI badge/source, read-only preview, Human Review Gate, atomic commit
    const dbQueueBefore89 = new DatabaseSync(dbPath);
    let totalQueueBefore89 = 0;
    try {
      totalQueueBefore89 = Number(dbQueueBefore89.prepare('SELECT COUNT(*) AS cnt FROM performer_review_queue').get().cnt);
    } finally {
      dbQueueBefore89.close();
    }

    await page.fill('[data-testid="backfill-search-input"]', 'ABP-576-sample');
    await page.click('[data-testid="backfill-refresh-btn"]');
    const avWikiRowLoc = page.locator(`[data-testid="backfill-row-${avWikiMediaId}"]`);
    await avWikiRowLoc.waitFor({ timeout: 10000 });
    await avWikiRowLoc.click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="backfill-code-input"]')?.value === 'ABP-576',
      undefined,
      { timeout: 10000 },
    );
    await page.click('[data-testid="backfill-fetch-btn"]');
    await page.locator('[data-testid="backfill-provider-badge"]').waitFor({ timeout: 10000 });
    assert.equal(
      (await page.locator('[data-testid="backfill-provider-badge"]').innerText()).trim(),
      'AVWIKI',
      'Expected AVWIKI provider badge for ABP-576 backfill',
    );
    const avWikiSourceHref = await page.locator('[data-testid="backfill-source-link"]').getAttribute('href');
    assert.ok(
      typeof avWikiSourceHref === 'string' && avWikiSourceHref.includes('/abp-576/'),
      `Expected backfill source link to include /abp-576/, got ${avWikiSourceHref}`,
    );

    const dbPreviewCheck89 = new DatabaseSync(dbPath);
    try {
      const totalQueueAfterPreview89 = Number(
        dbPreviewCheck89.prepare('SELECT COUNT(*) AS cnt FROM performer_review_queue').get().cnt,
      );
      assert.equal(
        totalQueueAfterPreview89,
        totalQueueBefore89,
        'AV-WIKI Metadata Backfill preview must not modify performer_review_queue',
      );
    } finally {
      dbPreviewCheck89.close();
    }

    await page.locator('[data-testid="backfill-pending-gate"]').waitFor({ timeout: 5000 });
    assert.equal(
      await page.locator('[data-testid="backfill-apply-btn"]').isDisabled(),
      true,
      'Apply Backfill must stay disabled until AV-WIKI pending performer is resolved',
    );
    await page.locator('[data-testid="backfill-perf-create-btn-unknownperformer89"]').waitFor({ timeout: 10000 });
    await page.click('[data-testid="backfill-perf-create-btn-unknownperformer89"]');
    await page.locator('[data-testid="backfill-pending-gate"]').waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await page.locator('[data-testid="backfill-apply-btn"]').isDisabled(),
      false,
      'Apply Backfill must unlock once AV-WIKI pending performer is resolved',
    );
    await page.click('[data-testid="backfill-apply-btn"]');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="backfill-message"]')?.textContent ?? '').includes('ABP-576-sample.mp4'),
      undefined,
      { timeout: 10000 },
    );

    const dbAfterApply89 = new DatabaseSync(dbPath);
    try {
      const updatedMedia89 = dbAfterApply89
        .prepare('SELECT title, catalog_number, media_date, revision FROM media_files WHERE id = ?')
        .get(avWikiMediaId);
      assert.equal(updatedMedia89.catalog_number, 'ABP-576');
      assert.equal(updatedMedia89.title, 'Issue89 AV-Wiki Backfill Title');
      assert.equal(updatedMedia89.media_date, '2024-06-15');
      assert.equal(Number(updatedMedia89.revision), 2);

      const auditLog89 = dbAfterApply89
        .prepare('SELECT action, payload_json FROM mutation_log WHERE action = ? ORDER BY id DESC LIMIT 1')
        .get('media.backfill');
      assert.ok(auditLog89, 'Expected media.backfill row in mutation_log for AV-WIKI backfill');
      assert.ok(
        String(auditLog89.payload_json).includes('"provider":"AVWIKI"'),
        `Expected payload_json to contain "provider":"AVWIKI", got ${auditLog89.payload_json}`,
      );
      const auditPayload89 = JSON.parse(auditLog89.payload_json);
      assert.equal(auditPayload89.provider, 'AVWIKI');
      assert.ok(String(auditPayload89.sourceUrl).includes('/abp-576/'));

      const boundTags89 = dbAfterApply89
        .prepare('SELECT t.name, t.kind, mt.source FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ?')
        .all(avWikiMediaId);
      assert.ok(
        boundTags89.some((r) => r.name === 'AvWikiMaker89' && r.source === 'manual'),
        `Expected additive maker tag AvWikiMaker89, got ${JSON.stringify(boundTags89)}`,
      );
      assert.ok(
        boundTags89.some((r) => r.name === 'AutoPerformerTag66' && r.source === 'performer-rule'),
        `Expected auto-matched performer tag AutoPerformerTag66, got ${JSON.stringify(boundTags89)}`,
      );
      assert.ok(
        boundTags89.some((r) => r.name === 'UnknownPerformer89' && r.kind === 'performer' && r.source === 'manual'),
        `Expected created performer tag UnknownPerformer89, got ${JSON.stringify(boundTags89)}`,
      );
    } finally {
      dbAfterApply89.close();
    }
    console.log('Issue #89 AV-WIKI Metadata Backfill E2E (auto-prefill ABP-576, AVWIKI badge/source, Human Review Gate, atomic commit): PASS');

    // Restore default cmadbBaseUrl / ppvdbBaseUrl / avWikiBaseUrl
    await openMediaLibrarySettings(page);
    await page.fill('[data-testid="settings-input-cmadbBaseUrl"]', 'https://fc2cmadb.com');
    await page.fill('[data-testid="settings-input-ppvdbBaseUrl"]', 'https://fc2ppvdb.com');
    await page.fill('[data-testid="settings-input-avWikiBaseUrl"]', '');
    await page.click('[data-testid="settings-save-btn"]');
    await page.locator('[data-testid="settings-status-banner"][role="status"]').waitFor({ timeout: 10000 });
    console.log('Issue #66 Metadata Backfill E2E (untaggedOnly, Variant A tab, quick-jump, Human Review Gate, cancel, atomic commit, 404): PASS');
  } finally {
    await new Promise((resolve) => mockBackfillServer.close(resolve));
  }
}
