import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openMediaLibrarySettings } from './helpers.mjs';

export async function verifySettings({ page, mediaBtn, dshHome }) {
  const cordisPatchPath = path.join(dshHome, 'profiles/web/cordis.patch.yml');

  await openMediaLibrarySettings(page);
  assert.equal(
    await page.locator('[data-testid="media-library-settings-page"] select').count(),
    0,
    'Zero native <select> elements allowed in SettingsPage',
  );
  assert.equal(
    await page.locator('[data-testid="settings-input-dataDir"]').count(),
    0,
    'Non-volatile dataDir must not be exposed on SettingsPage',
  );
  assert.equal(
    await page.locator('[data-testid="settings-input-cmadbCookie"]').getAttribute('type'),
    'password',
    'cmadbCookie input must default to type=password',
  );
  assert.equal(
    await page.locator('[data-testid="settings-input-ppvdbCookie"]').getAttribute('type'),
    'password',
    'ppvdbCookie input must default to type=password',
  );

  await page.fill('[data-testid="settings-input-cmadbBaseUrl"]', 'https:bad.example');
  await page.locator('[data-testid="settings-error-cmadbBaseUrl"]').waitFor({ timeout: 5000 });
  assert.equal(
    await page.locator('[data-testid="settings-save-btn"]').isDisabled(),
    true,
    'Save button must be disabled while URL validation errors exist',
  );
  await page.fill('[data-testid="settings-input-uncRoot"]', 'Z:\\MediaBad');
  await page.locator('[data-testid="settings-error-uncRoot"]').waitFor({ timeout: 5000 });
  assert.equal(
    await page.locator('[data-testid="settings-save-btn"]').isDisabled(),
    true,
    'Save button must be disabled when uncRoot is a mapped drive letter',
  );
  await page.fill('[data-testid="settings-input-ingestionTargetSubdir"]', '../escape');
  await page.locator('[data-testid="settings-error-ingestionTargetSubdir"]').waitFor({ timeout: 5000 });
  assert.equal(
    await page.locator('[data-testid="settings-save-btn"]').isDisabled(),
    true,
    'Save button must be disabled when ingestionTargetSubdir contains traversal',
  );
  await page.fill('[data-testid="settings-input-uncRoot"]', '   ');
  await page.locator('[data-testid="settings-error-uncRoot"]').waitFor({ timeout: 5000 });
  assert.equal(
    await page.locator('[data-testid="settings-save-btn"]').isDisabled(),
    true,
    'Save button must be disabled when uncRoot is blank',
  );

  const patchBeforeCancel = fs.readFileSync(cordisPatchPath, 'utf8');
  await page.click('[data-testid="settings-cancel-btn"]');
  assert.equal(
    await page.locator('[data-testid="settings-input-cmadbBaseUrl"]').inputValue(),
    'https://fc2cmadb.com',
    'Cancel must reset edited field back to baseline',
  );
  await page.locator('[data-testid="settings-error-cmadbBaseUrl"]').waitFor({ state: 'detached', timeout: 5000 });
  await page.locator('[data-testid="settings-error-uncRoot"]').waitFor({ state: 'detached', timeout: 5000 });
  await page.locator('[data-testid="settings-error-ingestionTargetSubdir"]').waitFor({ state: 'detached', timeout: 5000 });
  assert.equal(
    fs.readFileSync(cordisPatchPath, 'utf8'),
    patchBeforeCancel,
    'Cancel must not modify cordis.patch.yml',
  );

  await page.fill('[data-testid="settings-input-backupRetentionCount"]', '21');
  await page.fill('[data-testid="settings-input-cmadbCookie"]', 'session=verify-secret');
  await page.click('[data-testid="settings-save-btn"]');
  await page.locator('[data-testid="settings-status-banner"][role="status"]').waitFor({ timeout: 10000 });
  const patchAfterSave = fs.readFileSync(cordisPatchPath, 'utf8');
  assert.match(patchAfterSave, /backupRetentionCount:\s*21\b/, `Expected backupRetentionCount: 21 in patch:\n${patchAfterSave}`);
  assert.ok(
    patchAfterSave.includes('cmadbCookie:') && patchAfterSave.includes('session=verify-secret'),
    `Expected cmadbCookie: session=verify-secret in patch:\n${patchAfterSave}`,
  );
  assert.equal(patchAfterSave.includes('probeTimeoutMs:'), false, 'Unedited probeTimeoutMs default must not be pinned');
  assert.equal(patchAfterSave.includes('cmadbBaseUrl:'), false, 'Unedited cmadbBaseUrl default must not be pinned');
  assert.equal(patchAfterSave.includes('preMigrateRetentionCount:'), false, 'Unedited preMigrateRetentionCount default must not be pinned');
  assert.equal(fs.existsSync(path.join(dshHome, 'media-library', 'settings.json')), false, 'Must not create local settings.json');
  assert.equal(fs.existsSync(path.join(dshHome, 'profiles/web/settings.json')), false, 'Must not create profile settings.json');

  await mediaBtn.click({ force: true });
  await page.locator('[data-testid="toggle-ops-panel-btn"]').waitFor({ timeout: 10000 });
  if (!(await page.locator('[data-testid="ops-panel"]').isVisible().catch(() => false))) {
    await page.click('[data-testid="toggle-ops-panel-btn"]');
  }
  await page.locator('[data-testid="ops-panel"]').waitFor({ timeout: 10000 });
  const opsTextInitial = await page.locator('[data-testid="ops-panel"]').innerText();
  if (!opsTextInitial.includes('21 /')) {
    await page.getByRole('button', { name: /^Refresh$|^刷新$/ }).first().click();
  }
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="ops-panel"]')?.textContent ?? '').includes('21 /'),
    undefined,
    { timeout: 10000 },
  );

  await openMediaLibrarySettings(page);
  await page.fill('[data-testid="settings-input-cmadbCookie"]', '');
  await page.fill('[data-testid="settings-input-fc2DefaultTags"]', 'FC2, Uncensored');
  await page.fill('[data-testid="settings-input-avWikiDefaultTags"]', 'AV-Wiki\nStandard');
  await page.click('[data-testid="settings-save-btn"]');
  await page.locator('[data-testid="settings-status-banner"][role="status"]').waitFor({ timeout: 10000 });
  const patchAfterTagRulesSave = fs.readFileSync(cordisPatchPath, 'utf8');
  assert.equal(patchAfterTagRulesSave.includes('cmadbCookie'), false, `Expected cmadbCookie unset from patch:\n${patchAfterTagRulesSave}`);
  assert.match(patchAfterTagRulesSave, /backupRetentionCount:\s*21\b/, `Expected backupRetentionCount: 21 preserved in patch:\n${patchAfterTagRulesSave}`);
  assert.ok(
    patchAfterTagRulesSave.includes('fc2DefaultTags:') && patchAfterTagRulesSave.includes('FC2, Uncensored'),
    `Expected fc2DefaultTags in patch:\n${patchAfterTagRulesSave}`,
  );
  assert.ok(
    patchAfterTagRulesSave.includes('avWikiDefaultTags:') &&
      patchAfterTagRulesSave.includes('AV-Wiki') &&
      patchAfterTagRulesSave.includes('Standard'),
    `Expected avWikiDefaultTags in patch:\n${patchAfterTagRulesSave}`,
  );

  // Verify live SQLite visual TagBlacklistManager inside SettingsPage (#136)
  await page.locator('[data-testid="settings-blacklist"]').waitFor({ timeout: 10000 });
  await page.fill('[data-testid="settings-blacklist-add-input"]', 'SpamTag, ノイズタグ1');
  await page.click('[data-testid="settings-blacklist-add-btn"]');
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="settings-blacklist-count"]')?.textContent ?? '').trim() === '2',
    undefined,
    { timeout: 10000 },
  );
  await page.locator('[data-testid="settings-blacklist-list"] [data-normalized-name="spamtag"] button').click();
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="settings-blacklist-count"]')?.textContent ?? '').trim() === '1',
    undefined,
    { timeout: 10000 },
  );
  await page.click('[data-testid="settings-blacklist-clear-btn"]');
  await page.click('[data-testid="settings-blacklist-clear-confirm-btn"]');
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="settings-blacklist-count"]')?.textContent ?? '').trim() === '0',
    undefined,
    { timeout: 10000 },
  );

  await page.fill('[data-testid="settings-input-fc2DefaultTags"]', '');
  await page.fill('[data-testid="settings-input-avWikiDefaultTags"]', '');
  await page.click('[data-testid="settings-save-btn"]');
  await page.locator('[data-testid="settings-status-banner"][role="status"]').waitFor({ timeout: 10000 });
  const patchAfterUnset = fs.readFileSync(cordisPatchPath, 'utf8');
  assert.equal(patchAfterUnset.includes('fc2DefaultTags'), false, `Expected fc2DefaultTags unset from patch:\n${patchAfterUnset}`);
  assert.equal(patchAfterUnset.includes('avWikiDefaultTags'), false, `Expected avWikiDefaultTags unset from patch:\n${patchAfterUnset}`);
  assert.match(patchAfterUnset, /backupRetentionCount:\s*21\b/, `Expected backupRetentionCount: 21 preserved in patch:\n${patchAfterUnset}`);
  console.log('Issue #70/#132/#136 native SettingsPage E2E (validation, cancel, incremental patch, live hot-reload, tag rules, SQLite blacklist manager, unset): PASS');
}
