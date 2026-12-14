import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export async function verifyScaleSmoke({ page, mediaBtn, dshHome }) {
  await mediaBtn.click({ force: true });
  await page.locator('[data-testid="tab-library-btn"]').waitFor({ timeout: 10000 });
  await page.click('[data-testid="tab-library-btn"]');
  await page.locator('[data-testid="search-reset-btn"]').waitFor({ timeout: 10000 });

  // Measure actual 100k result rendering separately from the six-row import.
  // This is a warm Host/UI search; cold Host initialization is measured in B5.
  const benchDb = new DatabaseSync(path.join(dshHome, 'media-library/library.sqlite3'));
  try {
    benchDb.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;');
    const root = benchDb.prepare('SELECT id FROM media_roots LIMIT 1').get();
    const existingMedia = benchDb.prepare('SELECT COUNT(*) AS count, MAX(id) AS maxId FROM media_files').get();
    const benchStart = Number(existingMedia.maxId) + 1;
    const benchEnd = benchStart + 100000 - Number(existingMedia.count) - 1;
    benchDb.prepare(`
      WITH RECURSIVE seq(n) AS (SELECT ? UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
      INSERT INTO media_files(id, root_id, relative_path, filename, extension, catalog_number, media_date)
      SELECT n, ?, printf(?, n), printf(?, n), ?, printf(?, n % 9000), CASE WHEN n % 5 = 0 THEN NULL ELSE ? END FROM seq
    `).run(benchStart, benchEnd, root.id, 'bench/video_%d.mkv', 'video_%d.mkv', 'mkv', 'ABP-%04d', '2026-01-01');
    benchDb.prepare(`
      WITH RECURSIVE seq(n) AS (SELECT 10000 UNION ALL SELECT n + 1 FROM seq WHERE n < 10249)
      INSERT INTO tags(id, name, normalized_name, created_at, updated_at)
      SELECT n, printf(?, n), printf(?, n), ?, ? FROM seq
    `).run('BenchTag_%d', 'benchtag_%d', '2026-01-01', '2026-01-01');
    for (const offset of [0, 1]) {
      benchDb.prepare(`INSERT INTO media_tags(media_id, tag_id, source, created_at)
        SELECT id, 10000 + (id + ?) % 250, ?, ? FROM media_files`).run(offset, 'tagstudio-import', '2026-01-01');
    }
    benchDb.exec('COMMIT; ANALYZE;');
    assert.equal(benchDb.prepare('SELECT COUNT(*) AS count FROM media_files').get().count, 100000);
  } finally {
    benchDb.close();
  }

  const first100kStart = performance.now();
  await page.click('[data-testid="search-reset-btn"]');
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="search-results-summary"]')?.textContent.includes('50 / 100000') &&
      !document.querySelector('[data-testid="search-submit-btn"]').disabled,
  );
  const first100kMs = performance.now() - first100kStart;
  console.log(`100k UI first page search/render (warm Host): ${first100kMs.toFixed(1)}ms; target <1000ms`);
  assert.ok(first100kMs < 1000, `100k result rendering took ${first100kMs.toFixed(1)}ms`);
}
