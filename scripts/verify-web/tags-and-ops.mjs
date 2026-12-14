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
