import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrateDatabase } from '../../src/db/schema.ts';
import { parseAvWikiHtml } from '../../src/ingestion/providers/avwiki.ts';
import {
  extractCmadbActressUrls,
  extractCmadbDeferredActressRequest,
  parseCmadbActressPageHtml,
  parseCmadbDeferredActressesResponse,
  parseCmadbHtml,
} from '../../src/ingestion/providers/cmadb.ts';
import { parsePpvdbHtml } from '../../src/ingestion/providers/ppvdb.ts';
import { cleanMetadataText } from '../../src/ingestion/providers/shared.ts';
import {
  findManifestTask,
  finishIngestionTask,
  getIngestionTaskById,
  listIngestionTasks,
  markInterruptedIngestionTasks,
  startIngestionTask,
  updateIngestionPhase,
} from '../../src/ingestion/task-queue.ts';
import {
  findBackfillPerformerFreezeTask,
  findPerformerRuleFreezeTask,
  findTagMergeFreezeTask,
} from '../../src/ingestion/freeze-guards.ts';
import * as ingestionFacade from '../../src/ingestion/index.ts';
import * as metadataFetcherFacade from '../../src/ingestion/metadata-fetcher.ts';

describe('Extracted ingestion provider parsers and task queue modules', () => {
  it('parses CMADB article JSON, deferred Inertia actress props, and comment actress pages directly', () => {
    const html = `<html><body>
      <script data-page="app" type="application/json">${JSON.stringify({
        component: 'Articles/Show',
        version: 'v-42',
        deferredProps: { default: ['actresses'] },
        props: {
          article: {
            video_id: '1234567',
            title: 'FC2 &amp; Sample Title',
            writer: { name: 'CreatorA' },
            release_date: '2025-04-01',
            tags: [{ name: 'TagOne' }, 'TagTwo'],
            comments: [{ body: 'check /actresses/99 and /actresses/100' }],
          },
        },
      })}</script>
      <table><tr><th>タグ</th><td><a>TableTag</a></td></tr></table>
    </body></html>`;

    const res = parseCmadbHtml(html, '1234567', 'https://fc2cmadb.com/articles/1234567');
    assert.equal(res.category, 'ok');
    assert.equal(res.metadata?.title, 'FC2 & Sample Title');
    assert.equal(res.metadata?.writer, 'CreatorA');
    assert.equal(res.metadata?.mediaDate, '2025-04-01');
    assert.deepEqual(res.metadata?.candidateTags, ['CreatorA', 'TableTag', 'TagOne', 'TagTwo']);

    const deferredReq = extractCmadbDeferredActressRequest(html);
    assert.deepEqual(deferredReq, { component: 'Articles/Show', version: 'v-42', partialKey: 'actresses' });

    const deferredNames = parseCmadbDeferredActressesResponse(
      JSON.stringify({ props: { actresses: [{ name: 'Actress A' }, { actress: { name: 'Actress B' } }] } }),
      'actresses',
    );
    assert.deepEqual(deferredNames, ['Actress A', 'Actress B']);

    const urls = extractCmadbActressUrls(html, 'https://fc2cmadb.com/');
    assert.deepEqual(urls, ['https://fc2cmadb.com/actresses/99', 'https://fc2cmadb.com/actresses/100']);

    const actressHtml = `<script type="application/json" data-page="app">${JSON.stringify({
      props: { actress: { name: '  Actress&#32;C  ' } },
    })}</script>`;
    assert.equal(parseCmadbActressPageHtml(actressHtml), 'Actress C');
  });

  it('parses PPVDB fallback HTML, table metadata, and login walls directly', () => {
    const loginRes = parsePpvdbHtml(
      '<form action="/login"><input name="email">メールアドレス</form>',
      '7654321',
      'https://fc2ppvdb.com/articles/7654321',
    );
    assert.equal(loginRes.category, 'auth_or_blocked');
    assert.equal(loginRes.metadata, null);

    const okHtml = `<html><head>
      <meta property="og:title" content="FC2-PPV-7654321 Fallback Sample Title - FC2PPVDB">
    </head><body><table>
      <tr><th>販売者</th><td><a>SellerX</a></td></tr>
      <tr><th>女優</th><td><a>PerformerY</a></td></tr>
      <tr><th>販売日</th><td>2024/11/09</td></tr>
      <tr><th>タグ</th><td><a>TagZ</a></td></tr>
    </table></body></html>`;
    const okRes = parsePpvdbHtml(okHtml, '7654321', 'https://fc2ppvdb.com/articles/7654321');
    assert.equal(okRes.category, 'ok');
    assert.equal(okRes.metadata?.provider, 'FC2PPVDB');
    assert.equal(okRes.metadata?.title, 'Fallback Sample Title');
    assert.equal(okRes.metadata?.writer, 'SellerX');
    assert.deepEqual(okRes.metadata?.actresses, ['PerformerY']);
    assert.equal(okRes.metadata?.mediaDate, '2024-11-09');
    assert.deepEqual(okRes.metadata?.candidateTags, ['PerformerY', 'SellerX', 'TagZ']);
  });

  it('parses AV-WIKI challenge pages, product code mismatches, and flexible Japanese dates directly', () => {
    const challenge = parseAvWikiHtml(
      '<html><head><title>Just a moment...</title></head><body>/cdn-cgi/challenge-platform</body></html>',
      'ABP-576',
      'https://av-wiki.net/abp-576/',
    );
    assert.equal(challenge.category, 'auth_or_blocked');

    const mismatch = parseAvWikiHtml(
      '<html><head><title>SSIS-001：Wrong Pageに出てるAV女優名まとめ | AV-WIKI</title></head><body><dl><dt>メーカー品番</dt><dd>SSIS-001</dd></dl></body></html>',
      'ABP-576',
      'https://av-wiki.net/abp-576/',
    );
    assert.equal(mismatch.category, 'parse_error');
    assert.match(mismatch.reason, /mismatch/i);

    const jpDate = parseAvWikiHtml(
      '<html><head><title>ABP-576：Sample「Test」に出てるAV女優名まとめ | AV-WIKI</title></head><body><dl><dt>メーカー品番</dt><dd>ABP-576</dd><dt>配信日</dt><dd>2023年5月7日</dd></dl></body></html>',
      'ABP-576',
      'https://av-wiki.net/abp-576/',
    );
    assert.equal(jpDate.category, 'ok');
    assert.equal(jpDate.metadata?.mediaDate, '2023-05-07');
    assert.equal(jpDate.metadata?.title, 'Sample「Test」');
    assert.equal(cleanMetadataText('  &quot;Hello&quot;&#x20;World  '), '"Hello" World');
  });

  it('manages task queue locking, phase updates, interrupted recovery, and preserves facade exports', () => {
    const db = new DatabaseSync(':memory:');
    try {
      migrateDatabase(db);
      const t0 = new Date('2026-01-01T00:00:00.000Z');
      const t1 = new Date('2026-01-01T00:00:35.000Z');

      const started = startIngestionTask(db, 'manifest:1', 'commit', 'committing', () => t0);
      assert.equal(started.acquired, true);
      assert.equal(findManifestTask(db, 1)?.id, started.taskId);
      assert.equal(getIngestionTaskById(db, started.taskId, () => t0)?.op, 'commit');
      assert.equal(getIngestionTaskById(db, 999999, () => t0), null);

      const blocked = startIngestionTask(db, 'reconcile', 'reconcile', 'reconciling', () => t1);
      assert.equal(blocked.acquired, false);
      assert.equal(blocked.existing.waitingWarning, true);

      updateIngestionPhase(db, started.taskId, 'rename', () => t1);
      const tasksAfterPhase = listIngestionTasks(db, 10, () => t1);
      assert.equal(tasksAfterPhase[0]?.phase, 'rename');
      assert.equal(tasksAfterPhase[0]?.waitingWarning, false);

      assert.equal(markInterruptedIngestionTasks(db, () => t1, [started.taskId]), 0);
      assert.equal(markInterruptedIngestionTasks(db, () => t1), 1);
      assert.equal(findManifestTask(db, 1), null);

      const second = startIngestionTask(db, 'manifest:2', 'fetch', 'fetching', () => t1);
      assert.equal(second.acquired, true);
      finishIngestionTask(db, second.taskId, 'succeeded', 'done', () => t1);
      assert.equal(listIngestionTasks(db, 10, () => t1).find((t) => t.id === second.taskId)?.status, 'succeeded');

      // Verify ingestion barrel exports and unified computeIngestionTargetPath (Issue #148 B4)
      assert.equal(typeof ingestionFacade.findManifestTask, 'function');
      assert.equal(typeof ingestionFacade.commitIngestionManifest, 'function');
      assert.equal(typeof ingestionFacade.reconcileIngestionManifests, 'function');
      assert.equal(typeof ingestionFacade.scanStagingDirectory, 'function');
      assert.equal(typeof ingestionFacade.softDeleteStagingFile, 'function');
      assert.equal(typeof ingestionFacade.computeIngestionTargetPath, 'function');

      const withDate = ingestionFacade.computeIngestionTargetPath({
        targetSubdir: ' ingested ',
        autoDateSubdir: true,
        mediaDate: '2025-04-01',
        filename: 'FC2-PPV-1234567.mp4',
        now: t0,
      });
      assert.deepEqual(withDate, { ok: true, path: 'ingested/2025/04/FC2-PPV-1234567.mp4' });

      const noDateSubdir = ingestionFacade.computeIngestionTargetPath({
        targetSubdir: 'ingested',
        autoDateSubdir: false,
        mediaDate: '2025-04-01',
        filename: 'FC2-PPV-1234567.mp4',
        now: t0,
      });
      assert.deepEqual(noDateSubdir, { ok: true, path: 'ingested/FC2-PPV-1234567.mp4' });

      const traversalRejected = ingestionFacade.computeIngestionTargetPath({
        targetSubdir: '../escape',
        autoDateSubdir: true,
        mediaDate: null,
        filename: 'a.mp4',
        now: t0,
      });
      assert.equal(traversalRejected.ok, false);

      assert.equal(typeof metadataFetcherFacade.MetadataFetcher, 'function');
      assert.equal(typeof metadataFetcherFacade.parseCmadbHtml, 'function');
      assert.equal(typeof metadataFetcherFacade.parsePpvdbHtml, 'function');
      assert.equal(typeof metadataFetcherFacade.parseAvWikiHtml, 'function');

      // Direct unit coverage for extracted domain freeze guards (Issue #150 B1)
      db.exec(`
        INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
        VALUES ('nas-main', 'NAS', '//NAS/Media', 1, '2026-01-01T00:00:00Z');
        INSERT INTO tags (id, name, normalized_name, kind, created_at, updated_at, revision)
        VALUES
          (10, 'TagOne', 'tagone', 'custom', 'now', 'now', 1),
          (11, 'TagTwo', 'tagtwo', 'custom', 'now', 'now', 1);
        INSERT INTO ingestion_manifests (
          id, source_id, temp_path, target_root_id, target_relative_path, filename,
          tags_json, actresses_json, checksum_sha256, file_size, state, review_decision, created_at, updated_at
        ) VALUES (
          42, 'src:42', '//NAS/Media/temp/a.mp4', 'nas-main', 'ingested/a.mp4', 'a.mp4',
          '[{"tagId":10,"name":"TagOne"}]', '["Actress Freeze"]', 'sha', 10, 'moving', 'approved', 'now', 'now'
        );
      `);
      const activeMove = startIngestionTask(db, 'manifest:42', 'commit', 'moving 42', () => t1);
      assert.equal(activeMove.acquired, true);
      assert.equal(findTagMergeFreezeTask(db, { sourceTagId: 10, targetTagId: 11, expectedSourceRevision: 1, expectedTargetRevision: 1 })?.id, activeMove.taskId);
      assert.equal(findPerformerRuleFreezeTask(db, '  actress   freeze ')?.id, activeMove.taskId);
      assert.equal(
        findBackfillPerformerFreezeTask(db, [{ rawName: 'Actress Freeze', mode: 'bind_existing', tagId: 10, rememberRule: true }])?.id,
        activeMove.taskId,
      );
      assert.equal(
        findBackfillPerformerFreezeTask(db, [{ rawName: 'Actress Freeze', mode: 'skip' }]),
        null,
      );
      finishIngestionTask(db, activeMove.taskId, 'succeeded', 'done', () => t1);
    } finally {
      db.close();
    }
  });
});
