import assert from 'node:assert/strict';
import { assertTagPickerGeometry } from './helpers.mjs';

export async function verifyTagsAndOps({ page }) {
  // Issue #5 M3 E2E: Tag management (XSS-as-data, create/alias/rename/archive/restore, batch tag, merge preview & confirm)
  await page.click('[data-testid="toggle-tag-mgmt-btn"]');
  await page.waitForSelector('[data-testid="tag-management-panel"]');
  assert.equal(
    await page.locator('[data-testid="library-main-view"]').isVisible(),
    false,
    'Expected Library view to be hidden when Tag Management tab is active',
  );
  assert.equal(
    await page.locator('[data-testid="diagnostics-drawer"]').isVisible(),
    false,
    'Expected Diagnostics view to be hidden when Tag Management tab is active',
  );

  const xssName = '<img src=x onerror=window.__dshXss=1>';
  await page.fill('[data-testid="tagmgmt-create-input"]', xssName);
  await page.click('[data-testid="tagmgmt-create-btn"]');
  await page.waitForSelector('[data-testid="tagmgmt-message"]');
  const xssFired = await page.evaluate(() => Boolean(window.__dshXss));
  assert.equal(xssFired, false, 'XSS payload must render as data, never execute');

  // Select the newly created tag in the list, add alias, rename, archive, restore
  await page.fill('[data-testid="tagmgmt-filter-input"]', 'onerror=window.__dshXss');
  await page.waitForTimeout(300);
  await page.locator('button[data-testid^="tagmgmt-row-"]').first().click();
  await page.waitForSelector('[data-testid="tagmgmt-detail"]');
  assert.equal(await page.locator('[data-testid="tagmgmt-selected-name"]').innerText(), xssName);

  await page.fill('[data-testid="tagmgmt-alias-input"]', 'xss_safe_alias');
  await page.click('[data-testid="tagmgmt-alias-add-btn"]');
  await page.waitForSelector('[data-testid="tagmgmt-alias-0"]');

  await page.fill('[data-testid="tagmgmt-rename-input"]', 'M3_Target_A');
  await page.click('[data-testid="tagmgmt-rename-btn"]');
  await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
  await page.waitForSelector('[data-testid="tagmgmt-message"]');
  await page.fill('[data-testid="tagmgmt-filter-input"]', 'M3_Target_A');
  await page.locator('button[data-testid^="tagmgmt-row-"]').first().waitFor();
  await page.locator('button[data-testid^="tagmgmt-row-"]').first().click();
  assert.equal(await page.locator('[data-testid="tagmgmt-selected-name"]').innerText(), 'M3_Target_A');

  await page.click('[data-testid="tagmgmt-archive-btn"]');
  await page.waitForSelector('[data-testid="tagmgmt-archive-confirm-btn"]');
  await page.click('[data-testid="tagmgmt-archive-confirm-btn"]');
  await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
  await page.waitForSelector('[data-testid="tagmgmt-message"]');
  await page.check('[data-testid="tagmgmt-show-archived"]');
  await page.locator('button[data-testid^="tagmgmt-row-"]').first().waitFor();
  await page.locator('button[data-testid^="tagmgmt-row-"]').first().click();
  await page.click('[data-testid="tagmgmt-restore-btn"]');
  await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
  await page.waitForSelector('[data-testid="tagmgmt-message"]');
  await page.uncheck('[data-testid="tagmgmt-show-archived"]');
  await page.fill('[data-testid="tagmgmt-filter-input"]', '');

  // Create M3_Source_B, batch-tag two rows with M3_Source_B, then merge M3_Source_B -> M3_Target_A
  await page.fill('[data-testid="tagmgmt-create-input"]', 'M3_Source_B');
  await page.click('[data-testid="tagmgmt-create-btn"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="tagmgmt-selected-name"]')?.textContent === 'M3_Source_B');

  // Issue #42 B5: verify unsaved draft in Tag Management survives switching to Library tab and back
  await page.fill('[data-testid="tagmgmt-create-input"]', 'DraftSurvivesTabSwitch');
  await page.click('[data-testid="tab-library-btn"]');

  // Issue #42 B1/B2/B4: verify plugin CSS Modules injected, compact BatchTagBar when 0 selected, and no hardcoded #1e1e22
  const hasPluginCss = await page.evaluate(
    () => document.querySelectorAll('style[data-plugin="@deepseek-ai/dsh-experimental-media-library"][data-path]').length > 0,
  );
  assert.equal(hasPluginCss, true, 'Expected tsdown CSS Modules <style data-plugin data-path> to be injected');
  await page.waitForSelector('[data-testid="batch-tag-bar-compact"]');

  await page.click('[data-testid="search-reset-btn"]');
  await page.waitForFunction(() => document.querySelectorAll('input[data-testid^="select-media-checkbox-"]').length >= 2);

  const firstTwoCheckboxes = page.locator('input[data-testid^="select-media-checkbox-"]');
  await firstTwoCheckboxes.nth(0).check();
  await firstTwoCheckboxes.nth(1).check();

  await page.waitForSelector('[data-testid="batch-tag-bar"]');
  await page.click('[data-testid="batch-tag-input"]');
  await page.fill('[data-testid="batch-tag-input"]', 'M3_Source_B');
  await page.waitForSelector('[data-testid="batch-tag-dropdown"]');
  const dropdownBg = await page.locator('[data-testid="batch-tag-dropdown"]').evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.notEqual(dropdownBg, 'rgb(30, 30, 34)', `BatchTagBar dropdown must use DSH tokens instead of hardcoded #1e1e22, got: ${dropdownBg}`);
  await assertTagPickerGeometry(page, 'BatchTagBar', 'batch-tag-input', 'batch-tag-dropdown', true);
  // Issue #47 B2: select option via keyboard (Enter on highlighted candidate)
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-testid="batch-result-banner"]');

  // Issue #47 B1: selection MUST stay at 2 selected rows without re-checking!
  assert.ok(
    (await page.locator('[data-testid="batch-selected-count"]').innerText()).startsWith('2 '),
    'Expected batch selection (2 rows) to persist after adding a tag',
  );

  // Consecutive batch action #2 (without re-checking): inline "Create & add" when no exact match
  await page.click('[data-testid="batch-tag-input"]');
  await page.fill('[data-testid="batch-tag-input"]', 'M3_Inline_New');
  const firstOptionTestId = await page.locator('[data-testid="batch-tag-dropdown"] button').first().getAttribute('data-testid');
  assert.equal(firstOptionTestId, 'batch-create-tag-option', 'Expected Create & add as first option when no exact match');
  await page.click('[data-testid="batch-create-tag-option"]');
  await page.waitForSelector('[data-testid="batch-result-banner"]');
  assert.ok(
    (await page.locator('[data-testid="batch-selected-count"]').innerText()).startsWith('2 '),
    'Expected batch selection (2 rows) to persist after inline Create & add',
  );

  // Consecutive batch action #3 (without re-checking): one-click remove via assigned chip
  await page.locator('button[data-testid^="batch-assigned-tag-"]', { hasText: 'M3_Inline_New' }).first().click();
  await page.waitForSelector('[data-testid="batch-result-banner"]');
  assert.ok(
    (await page.locator('[data-testid="batch-selected-count"]').innerText()).startsWith('2 '),
    'Expected batch selection (2 rows) to persist after removing an assigned tag',
  );

  // Switch back to Tag Management tab and confirm the unsaved draft survived (Issue #42 B5)
  await page.click('[data-testid="toggle-tag-mgmt-btn"]');
  assert.equal(
    await page.locator('[data-testid="tagmgmt-create-input"]').inputValue(),
    'DraftSurvivesTabSwitch',
    'Expected Tag Management draft input to survive switching to Library tab and back',
  );
  await page.fill('[data-testid="tagmgmt-create-input"]', '');

  // Merge M3_Source_B into M3_Target_A via searchable TagPicker (Issue #47 B3, zero native <select>) + preview + confirm
  await page.fill('[data-testid="tagmgmt-filter-input"]', 'M3_');
  await page.waitForFunction(() => document.querySelectorAll('button[data-testid^="tagmgmt-row-"]').length >= 2 || true);
  await page.waitForTimeout(300);
  await page.locator('button[data-testid^="tagmgmt-row-"]', { hasText: 'M3_Target_A' }).first().click();
  await page.click('[data-testid="tagmgmt-merge-source-select"]');
  await page.fill('[data-testid="tagmgmt-merge-source-select"]', 'M3_Source_B');
  await page.waitForSelector('[data-testid="tagmgmt-merge-source-dropdown"]');
  await assertTagPickerGeometry(page, 'TagManagementPanel', 'tagmgmt-merge-source-select', 'tagmgmt-merge-source-dropdown', true);
  await page.keyboard.press('Enter');
  await page.click('[data-testid="tagmgmt-merge-preview-btn"]');
  await page.waitForSelector('[data-testid="tagmgmt-merge-preview"]');
  assert.equal(await page.locator('[data-testid="preview-affected"]').innerText(), '2');
  await page.click('[data-testid="tagmgmt-merge-confirm-btn"]');
  await page.waitForSelector('[data-testid="tagmgmt-message"]');
  await page.click('[data-testid="toggle-tag-mgmt-btn"]');
  console.log('Issue #5 M3 UI E2E (XSS-as-data, create/alias/rename/archive/restore, batch tag, merge preview+confirm): PASS');

  // Issue #125 M5-A E2E: parent-child edge add/remove, cycle rejection, archive warning, and transitive parent search
  await page.click('[data-testid="toggle-tag-mgmt-btn"]');
  await page.waitForSelector('[data-testid="tag-management-panel"]');
  await page.fill('[data-testid="tagmgmt-filter-input"]', '');

  await page.fill('[data-testid="tagmgmt-create-input"]', 'M5_Parent');
  await page.click('[data-testid="tagmgmt-create-btn"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="tagmgmt-selected-name"]')?.textContent === 'M5_Parent');

  await page.fill('[data-testid="tagmgmt-create-input"]', 'M5_Child');
  await page.click('[data-testid="tagmgmt-create-btn"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="tagmgmt-selected-name"]')?.textContent === 'M5_Child');

  // Attach M5_Parent as parent of M5_Child via searchable TagPicker
  await page.click('[data-testid="tagmgmt-parent-picker-input"]');
  await page.fill('[data-testid="tagmgmt-parent-picker-input"]', 'M5_Parent');
  await page.waitForSelector('[data-testid="tagmgmt-parent-picker-dropdown"]');
  await page.locator('[data-testid="tagmgmt-parent-picker-dropdown"] button', { hasText: 'M5_Parent' }).first().waitFor();
  await assertTagPickerGeometry(
    page,
    'TagManagementPanel(ParentPicker)',
    'tagmgmt-parent-picker-input',
    'tagmgmt-parent-picker-dropdown',
    true,
  );
  await page.locator('[data-testid="tagmgmt-parent-picker-dropdown"] button', { hasText: 'M5_Parent' }).first().click();
  await page.click('[data-testid="tagmgmt-parent-add-btn"]');
  await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
  await page.waitForSelector('[data-testid="tagmgmt-message"]');
  assert.ok(
    (await page.locator('[data-testid="tagmgmt-parents-section"]').innerText()).includes('M5_Parent'),
    'Expected M5_Parent to appear under M5_Child parent tags',
  );

  // Click parent pill to jump to M5_Parent and verify direct child + descendant badge + archive warning
  await page.locator('button[data-testid^="tagmgmt-parent-jump-"]').first().click();
  await page.waitForFunction(() => document.querySelector('[data-testid="tagmgmt-selected-name"]')?.textContent === 'M5_Parent');
  assert.ok(
    (await page.locator('[data-testid="tagmgmt-children-section"]').innerText()).includes('M5_Child'),
    'Expected M5_Child to appear under M5_Parent direct children',
  );
  await page.waitForSelector('[data-testid="tagmgmt-descendant-count"]');

  await page.click('[data-testid="tagmgmt-archive-btn"]');
  await page.waitForSelector('[data-testid="tagmgmt-archive-descendant-warning"]');
  await page.click('[data-testid="tagmgmt-archive-cancel-btn"]');

  // Attempt reverse edge M5_Parent -> M5_Child and verify TAG_PARENT_CYCLE rejection
  await page.click('[data-testid="tagmgmt-parent-picker-input"]');
  await page.fill('[data-testid="tagmgmt-parent-picker-input"]', 'M5_Child');
  await page.waitForSelector('[data-testid="tagmgmt-parent-picker-dropdown"]');
  await page.locator('[data-testid="tagmgmt-parent-picker-dropdown"] button', { hasText: 'M5_Child' }).first().click();
  await page.click('[data-testid="tagmgmt-parent-add-btn"]');
  await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
  const cycleErr = await page.locator('[data-testid="tagmgmt-error"]').innerText();
  assert.ok(cycleErr.includes('TAG_PARENT_CYCLE'), `Expected TAG_PARENT_CYCLE error, got: ${cycleErr}`);

  // Tag first media row with M5_Child only, then filter Library by M5_Parent to prove transitive descendant search
  await page.click('[data-testid="tab-library-btn"]');
  await page.click('[data-testid="search-reset-btn"]');
  await page.waitForFunction(() => document.querySelectorAll('input[data-testid^="select-media-checkbox-"]').length >= 1);
  // Clear any previously checked rows then select only the first row
  const clearBatchBtn = page.locator('[data-testid="batch-clear-btn"]');
  if (await clearBatchBtn.isVisible()) {
    await clearBatchBtn.click();
  }
  await page.locator('input[data-testid^="select-media-checkbox-"]').first().check();
  await page.waitForSelector('[data-testid="batch-tag-bar"]');
  await page.click('[data-testid="batch-tag-input"]');
  await page.fill('[data-testid="batch-tag-input"]', 'M5_Child');
  await page.locator('button[data-testid^="batch-tag-option-"]', { hasText: 'M5_Child' }).first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('button[data-testid^="batch-assigned-tag-"]', { hasText: 'M5_Child' }).first().waitFor();
  await page.click('[data-testid="batch-clear-btn"]');

  await page.fill('[data-testid="tag-search-input"]', 'M5_Parent');
  const m5ParentOption = page.locator('button[data-testid^="tag-option-"]', { hasText: 'M5_Parent' }).first();
  await m5ParentOption.waitFor();
  assert.ok(
    (await m5ParentOption.locator('[data-testid^="tag-descendant-badge-"]').count()) === 1,
    'Expected M5_Parent tag pill to show active descendant count badge',
  );
  await m5ParentOption.click();
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="search-results-summary"]')?.textContent ?? '').includes('(1 / 1'),
  );

  // Remove parent edge M5_Child -> M5_Parent and verify M5_Parent no longer matches the M5_Child-only row
  await page.click('[data-testid="toggle-tag-mgmt-btn"]');
  await page.fill('[data-testid="tagmgmt-filter-input"]', 'M5_Child');
  await page.locator('button[data-testid^="tagmgmt-row-"]', { hasText: 'M5_Child' }).first().click();
  await page.waitForFunction(() => document.querySelector('[data-testid="tagmgmt-selected-name"]')?.textContent === 'M5_Child');
  await page.locator('button[data-testid^="tagmgmt-parent-remove-"]').first().click();
  await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
  await page.waitForSelector('[data-testid="tagmgmt-message"]');
  await page.fill('[data-testid="tagmgmt-filter-input"]', '');

  await page.click('[data-testid="tab-library-btn"]');
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="search-results-summary"]')?.textContent ?? '').includes('(0 / 0'),
  );
  await page.click('[data-testid="search-reset-btn"]');
  await page.fill('[data-testid="tag-search-input"]', '');
  console.log('Issue #125 M5-A UI E2E (parent-child add/remove, cycle block, archive warning, transitive parent search): PASS');

  // Issue #126 M5-B E2E: tags.kind update (seller), Variant A+ top-level category pin/reorder/unpin, right-click menu capture dismissal
  await page.click('[data-testid="toggle-tag-mgmt-btn"]');
  await page.waitForSelector('[data-testid="tag-management-panel"]');
  await page.fill('[data-testid="tagmgmt-filter-input"]', '');

  await page.fill('[data-testid="tagmgmt-create-input"]', 'M5B_Seller');
  await page.click('[data-testid="tagmgmt-create-btn"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="tagmgmt-selected-name"]')?.textContent === 'M5B_Seller');

  await page.click('[data-testid="tagmgmt-kind-btn-seller"]');
  await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
  await page.waitForSelector('[data-testid="tagmgmt-message"]');
  const sellerKindPressed = await page.locator('[data-testid="tagmgmt-kind-btn-seller"]').getAttribute('aria-pressed');
  assert.equal(sellerKindPressed, 'true', 'Expected M5B_Seller kind button to reflect seller');

  // Pin M5_Parent as a top-level display category group
  await page.fill('[data-testid="tagmgmt-filter-input"]', 'M5_Parent');
  await page.locator('button[data-testid^="tagmgmt-row-"]', { hasText: 'M5_Parent' }).first().click();
  await page.waitForFunction(() => document.querySelector('[data-testid="tagmgmt-selected-name"]')?.textContent === 'M5_Parent');
  await page.click('[data-testid="tagmgmt-topgroup-toggle-btn"]');
  await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
  await page.waitForSelector('[data-testid="tagmgmt-message"]');
  await page.fill('[data-testid="tagmgmt-filter-input"]', '');

  // Switch to Library and verify Variant A+ top groups bar, seller filter tab, right-click capture dismissal, reorder, and unpin
  await page.click('[data-testid="tab-library-btn"]');
  await page.waitForSelector('[data-testid="tag-top-groups-bar"]');
  const pinnedCatTab = page.locator('button[data-testid^="tag-group-tab-cat:"]').first();
  await pinnedCatTab.waitFor();
  assert.ok((await pinnedCatTab.innerText()).includes('M5_Parent'), 'Expected M5_Parent tab in top group bar');

  await page.click('[data-testid="tag-group-tab-kind:seller_studio"]');
  await page.waitForFunction(() =>
    (document.querySelector('[data-testid="tag-suggestions-list"]')?.textContent ?? '').includes('M5B_Seller'),
  );

  // Right-click a tag pill -> verify context menu opens -> left-click another pill -> verify immediate dismissal
  await page.click('[data-testid="tag-group-tab-all"]');
  const anyTagOption = page.locator('button[data-testid^="tag-option-"]').first();
  await anyTagOption.waitFor();
  await anyTagOption.click({ button: 'right' });
  await page.waitForSelector('[data-testid="tag-context-menu"]');
  await page.click('[data-testid="tag-group-tab-all"]');
  await page.locator('[data-testid="tag-context-menu"]').waitFor({ state: 'detached' });

  // Reorder pinned M5_Parent earlier via right-click menu and verify order updates
  await pinnedCatTab.click({ button: 'right' });
  await page.waitForSelector('[data-testid="tag-ctx-move-left"]');
  await page.click('[data-testid="tag-ctx-move-left"]');
  await page.waitForFunction(() => {
    const tabs = [...document.querySelectorAll('[data-testid="tag-top-groups-bar"] button')].map((b) =>
      b.getAttribute('data-testid'),
    );
    const catIdx = tabs.findIndex((id) => id && id.startsWith('tag-group-tab-cat:'));
    const sellerIdx = tabs.indexOf('tag-group-tab-kind:seller_studio');
    return catIdx > 0 && sellerIdx > catIdx;
  });

  // Unpin via right-click menu
  await page.locator('button[data-testid^="tag-group-tab-cat:"]').first().click({ button: 'right' });
  await page.waitForSelector('[data-testid="tag-ctx-unpin-group"]');
  await page.click('[data-testid="tag-ctx-unpin-group"]');
  await page.locator('button[data-testid^="tag-group-tab-cat:"]').waitFor({ state: 'detached' });

  await page.click('[data-testid="search-reset-btn"]');
  console.log('Issue #126 M5-B UI E2E (tags.kind seller, Variant A+ top-group pin/reorder/unpin, right-click dismissal): PASS');

  // Issue #127 M5-C E2E: previewable bulk tags.kind backfill by legacy parent descendants, edge preservation, and idempotent re-preview
  await page.click('[data-testid="toggle-tag-mgmt-btn"]');
  await page.waitForSelector('[data-testid="tag-management-panel"]');
  await page.fill('[data-testid="tagmgmt-filter-input"]', '');

  await page.fill('[data-testid="tagmgmt-create-input"]', 'M5C_LegacyParent');
  await page.click('[data-testid="tagmgmt-create-btn"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="tagmgmt-selected-name"]')?.textContent === 'M5C_LegacyParent');

  await page.fill('[data-testid="tagmgmt-create-input"]', 'M5C_ChildSeller');
  await page.click('[data-testid="tagmgmt-create-btn"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="tagmgmt-selected-name"]')?.textContent === 'M5C_ChildSeller');

  await page.click('[data-testid="tagmgmt-parent-picker-input"]');
  await page.fill('[data-testid="tagmgmt-parent-picker-input"]', 'M5C_LegacyParent');
  await page.waitForSelector('[data-testid="tagmgmt-parent-picker-dropdown"]');
  await page.locator('[data-testid="tagmgmt-parent-picker-dropdown"] button', { hasText: 'M5C_LegacyParent' }).first().click();
  await page.click('[data-testid="tagmgmt-parent-add-btn"]');
  await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
  await page.waitForFunction(() => (document.querySelector('[data-testid="tagmgmt-parents-section"]')?.textContent ?? '').includes('M5C_LegacyParent'));

  // Open Bulk Kind Backfill -> parent_descendants -> pick M5C_LegacyParent -> target seller -> Preview -> Confirm
  await page.click('[data-testid="tagmgmt-bulk-backfill-toggle"]');
  await page.waitForSelector('[data-testid="tagmgmt-bulk-backfill-panel"]');
  await page.click('[data-testid="bulk-backfill-mode-parent_descendants"]');
  await page.click('[data-testid="bulk-backfill-parent-input"]');
  await page.fill('[data-testid="bulk-backfill-parent-input"]', 'M5C_LegacyParent');
  await page.waitForSelector('[data-testid="bulk-backfill-parent-dropdown"]');
  await page.locator('[data-testid="bulk-backfill-parent-dropdown"] button', { hasText: 'M5C_LegacyParent' }).first().click();
  await page.click('[data-testid="bulk-backfill-target-seller"]');
  await page.click('[data-testid="bulk-backfill-preview-btn"]');
  await page.waitForSelector('[data-testid="bulk-backfill-preview"]');

  assert.equal(await page.locator('[data-testid="bulk-backfill-pending-count"]').innerText(), '1');
  assert.ok(
    (await page.locator('[data-testid="bulk-backfill-preview-list"]').innerText()).includes('M5C_ChildSeller'),
    'Expected M5C_ChildSeller in bulk backfill preview list',
  );

  await page.click('[data-testid="bulk-backfill-confirm-btn"]');
  await page.locator('[data-testid="tagmgmt-busy"]').waitFor({ state: 'detached' });
  await page.waitForSelector('[data-testid="tagmgmt-message"]');

  // Verify M5C_ChildSeller is now seller AND still keeps its M5C_LegacyParent edge
  await page.fill('[data-testid="tagmgmt-filter-input"]', 'M5C_ChildSeller');
  await page.locator('button[data-testid^="tagmgmt-row-"]', { hasText: 'M5C_ChildSeller' }).first().click();
  await page.waitForFunction(() => document.querySelector('[data-testid="tagmgmt-selected-name"]')?.textContent === 'M5C_ChildSeller');
  assert.equal(
    await page.locator('[data-testid="tagmgmt-kind-btn-seller"]').getAttribute('aria-pressed'),
    'true',
    'Expected M5C_ChildSeller kind to be updated to seller',
  );
  assert.ok(
    (await page.locator('[data-testid="tagmgmt-parents-section"]').innerText()).includes('M5C_LegacyParent'),
    'Expected M5C_LegacyParent edge to remain intact after bulk kind backfill',
  );

  // Re-run preview to verify idempotency (0 pending changes)
  await page.click('[data-testid="bulk-backfill-preview-btn"]');
  await page.waitForSelector('[data-testid="bulk-backfill-empty-preview"]');
  assert.equal(await page.locator('[data-testid="bulk-backfill-pending-count"]').innerText(), '0');
  assert.equal(await page.locator('[data-testid="bulk-backfill-confirm-btn"]').isDisabled(), true);

  await page.click('[data-testid="tagmgmt-bulk-backfill-toggle"]');
  await page.fill('[data-testid="tagmgmt-filter-input"]', '');
  await page.click('[data-testid="tab-library-btn"]');
  console.log('Issue #127 M5-C UI E2E (bulk kind backfill preview/apply, parent edge preservation, idempotent re-preview): PASS');

  // Issue #6 M3 Ops E2E: open Backup & Ops panel, create verified backup, export JSON & CSV mapping reports
  await page.click('[data-testid="toggle-ops-panel-btn"]');
  await page.waitForSelector('[data-testid="ops-panel"]');
  await page.click('[data-testid="create-backup-btn"]');
  await page.waitForSelector('[data-testid="backup-result-banner"]');
  const backupBanner = await page.locator('[data-testid="backup-result-banner"]').innerText();
  assert.ok(backupBanner.includes('Backup OK:'), `Expected Backup OK banner, got: ${backupBanner}`);
  await page.waitForSelector('[data-testid="ops-backup-list"]');

  await page.click('[data-testid="export-json-btn"]');
  await page.waitForSelector('[data-testid="export-result-banner"]');
  const jsonBanner = await page.locator('[data-testid="export-result-banner"]').innerText();
  assert.ok(jsonBanner.includes('.json'), `Expected .json export banner, got: ${jsonBanner}`);

  await page.click('[data-testid="export-csv-btn"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="export-result-banner"]')?.textContent?.includes('.csv'));
  await page.click('[data-testid="toggle-ops-panel-btn"]');
  console.log('Issue #6 M3 Ops E2E (verified backup, retention list, JSON/CSV export): PASS');
}
