import assert from 'node:assert/strict';
import { verifyIngestionWeb } from '../verify-ingestion-web.mjs';
import { assertTagPickerGeometry } from './helpers.mjs';

export async function verifyIngestion({ page }) {
  // Issue #7 & #8 M4 Ingestion + Performer Drawer E2E: open Pending Ingestion panel, verify empty state, performer drawer & scan button
  await page.click('[data-testid="toggle-ingestion-panel-btn"]');
  await page.waitForSelector('[data-testid="ingestion-panel"]');
  await page.waitForSelector('[data-testid="ingestion-empty"]');
  await page.click('[data-testid="performer-drawer-btn"]');
  await page.waitForSelector('[data-testid="performer-drawer"]');
  await page.click('[data-testid="performer-drawer-btn"]');
  await page.click('[data-testid="ingestion-scan-btn"]');
  await page.waitForSelector('[data-testid="ingestion-error"]');
  await page.click('[data-testid="toggle-ingestion-panel-btn"]');
  console.log('Issue #7 & #8 M4 Ingestion + Performer Drawer UI E2E: PASS');

  await verifyIngestionWeb(page);

  await page.click('[data-testid="toggle-ingestion-panel-btn"]');
  await page.waitForSelector('[data-testid="ingestion-panel"]');
  await page.click('[data-testid="ingestion-scan-btn"]');
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="ingestion-message"]')?.textContent?.includes('Scanned'),
  );
  const ingestionRow97 = page.locator('[data-testid="ingestion-manifest-list"] button', { hasText: 'issue30-other.mp4' }).first();
  await ingestionRow97.waitFor({ timeout: 10000 });
  await ingestionRow97.click();
  await page.waitForSelector('[data-testid="ingestion-tag-picker-input"]');
  await page.click('[data-testid="ingestion-tag-picker-input"]');
  await assertTagPickerGeometry(page, 'IngestionPanel', 'ingestion-tag-picker-input', 'ingestion-tag-picker-dropdown', false);
  await page.keyboard.press('Escape');
  await page.locator('[data-testid="ingestion-manifest-list"] button', { hasText: 'issue39-switch.mp4' }).first().click();
  const ingestionSourceLink = page.locator('[data-testid="ingestion-source-link"]');
  await ingestionSourceLink.waitFor({ timeout: 5000 });
  assert.equal(await ingestionSourceLink.getAttribute('href'), 'https://fc2cmadb.com/test');
  assert.equal(await ingestionSourceLink.getAttribute('target'), '_blank');
  assert.equal(await ingestionSourceLink.getAttribute('rel'), 'noopener noreferrer');
  await page.click('[data-testid="toggle-ingestion-panel-btn"]');
  console.log('Issue #98 Ingestion source link E2E: PASS');
}
