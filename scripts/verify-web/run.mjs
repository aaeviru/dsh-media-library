import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyBackfill } from './backfill.mjs';
import { verifyIngestion } from './ingestion.mjs';
import { verifyLibrarySearch } from './library-search.mjs';
import { verifyScaleSmoke } from './scale-smoke.mjs';
import { verifySettings } from './settings.mjs';
import { verifyTagsAndOps } from './tags-and-ops.mjs';

const url = process.env.TOKEN_URL;
const fixtureDb = process.env.FIXTURE_DB;
const dshHome = process.env.DSH_HOME;
const harnessDir = process.env.DSH_HARNESS_DIR;

if (!url || !fixtureDb || !dshHome || !harnessDir) {
  throw new Error('verify-web/run.mjs requires TOKEN_URL, FIXTURE_DB, DSH_HOME, and DSH_HARNESS_DIR');
}

const playwrightUrl = pathToFileURL(
  path.join(harnessDir, 'apps/web/node_modules/playwright/index.mjs'),
).href;
const { chromium } = await import(playwrightUrl);

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
let page;
try {
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto(url, { waitUntil: 'load', timeout: 40000 });
  await page.waitForTimeout(4000);

  for (let i = 0; i < 4; i++) {
    const btn = page.getByRole('button', { name: /Continue|Got it|Close|Skip|Later|继续|我知道了|关闭/i }).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ force: true }).catch(() => {});
      await page.waitForTimeout(500);
    }
  }

  const mediaBtn = page.locator('button[aria-label="Media Library"], button[aria-label="媒体库"]').first();
  await mediaBtn.click({ force: true });
  await page.waitForSelector('[data-testid="search-submit-btn"]', { timeout: 10000 });

  const { firstResultDisplayMs } = await verifyLibrarySearch({ page, fixtureDb, dshHome, errors });
  await verifyTagsAndOps({ page });
  await verifyIngestion({ page });
  await verifySettings({ page, mediaBtn, dshHome });
  await verifyBackfill({ page, mediaBtn, dshHome });
  await verifyScaleSmoke({ page, mediaBtn, dshHome });

  assert.deepEqual(errors, []);
  console.log(
    `Playwright Web E2E verification passed (firstResultDisplayMs=${firstResultDisplayMs.toFixed(1)}ms): import, search filter, context menu openMedia, missing badge, and M1 diagnostics verified.`,
  );
} catch (error) {
  if (page) {
    console.error(
      'Browser failure geometry:',
      JSON.stringify(
        await page.evaluate(() => {
          const rect = (selector) => {
            const element = document.querySelector(selector);
            return element ? element.getBoundingClientRect().toJSON() : null;
          };
          return {
            viewport: { width: innerWidth, height: innerHeight },
            menu: rect('[data-testid="media-row-context-menu"]'),
            openButton: rect('[data-testid="context-menu-open-btn"]'),
          };
        }),
      ),
    );
    await page.screenshot({ path: '/tmp/issue-4-e2e-failure.png', fullPage: true });
  }
  throw error;
} finally {
  await browser.close();
}
