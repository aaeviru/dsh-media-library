import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  applyMediaBackfill,
  buildBackfillDraftFromMetadata,
  createBackfillMetadataProvider,
  extractBackfillRouteFromMedia,
  extractBackfillRouteFromText,
  extractFc2CodeFromMedia,
  extractFc2CodeFromText,
  extractStandardCodeFromText,
  extractWriterTagKinds,
  parseManualBackfillRoute,
  parseManualFc2Code,
  prepareBackfillLookup,
} from '../../src/backfill/index.ts';
import { migrateDatabase, openMediaLibraryDatabase } from '../../src/db/schema.ts';
import {
  MetadataFetcher,
  parseStandardProductCode,
  resolveMetadataLookupRoute,
  type FetchLike,
} from '../../src/ingestion/metadata-fetcher.ts';
import {
  extractBackfillRouteFromText as domainExtractBackfillRouteFromText,
  extractStandardCodeFromText as domainExtractStandardCodeFromText,
  IGNORED_CATALOG_PREFIXES,
  UNCENSORED_STUDIO_PREFIXES,
} from '../../src/domain/catalog-codes.ts';
import { evaluatePerformerNamesReadOnly } from '../../src/performers/index.ts';
import { MediaLibrarySpikeService } from '../../src/spike-service.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(tmpdir(), prefix));
}

function makeCmadbArticleHtml(opts: {
  videoId: string;
  title: string;
  writer?: string;
  releaseDate?: string;
  tags?: string[];
  actresses?: string[];
  deferredActresses?: boolean;
}): string {
  const payload: Record<string, unknown> = {
    component: 'Articles/Show',
    version: 'v-test-1',
    props: {
      article: {
        video_id: opts.videoId,
        title: opts.title,
        writer: opts.writer ? { name: opts.writer } : undefined,
        release_date: opts.releaseDate,
        tags: (opts.tags ?? []).map((name) => ({ name })),
        actresses: opts.actresses ?? [],
      },
    },
  };
  if (opts.deferredActresses) {
    payload.deferredProps = { default: ['actresses'] };
  }
  return `<!doctype html><html><body><script data-page="app" type="application/json">${JSON.stringify(payload)}</script></body></html>`;
}

function makePpvdbArticleHtml(opts: {
  videoId: string;
  title: string;
  writer?: string;
  actresses?: string[];
  mediaDate?: string;
  tags?: string[];
}): string {
  const rows: string[] = [];
  if (opts.writer) rows.push(`<tr><th>販売者</th><td><a>${opts.writer}</a></td></tr>`);
  if (opts.actresses && opts.actresses.length > 0) {
    rows.push(`<tr><th>女優</th><td>${opts.actresses.map((a) => `<a>${a}</a>`).join(' ')}</td></tr>`);
  }
  if (opts.mediaDate) rows.push(`<tr><th>販売日</th><td>${opts.mediaDate}</td></tr>`);
  if (opts.tags && opts.tags.length > 0) {
    rows.push(`<tr><th>タグ</th><td>${opts.tags.map((t) => `<a>${t}</a>`).join(' ')}</td></tr>`);
  }
  return `<!doctype html><html><head><meta property="og:title" content="FC2-PPV-${opts.videoId} ${opts.title} - FC2PPVDB"></head><body><table>${rows.join('')}</table></body></html>`;
}

async function seedLibraryDb(dbPath: string): Promise<{
  mediaIds: {
    fc2Empty: number;
    fc2PrePopulated: number;
    nonFc2: number;
  };
  tagIds: {
    existingManual: number;
    existingImport: number;
    existingIngestion: number;
    existingPerformerRule: number;
    sellerTag: number;
    aliasedTarget: number;
    archivedTag: number;
    performerAutoTag: number;
    performerAmbigA: number;
    performerAmbigB: number;
    performerAlwaysAsk: number;
    performerArchived: number;
    exactNameTag: number;
  };
}> {
  const { db } = openMediaLibraryDatabase({ dbPath });
  try {
    await migrateDatabase(db);
    const now = '2026-04-01T00:00:00.000Z';
    db.prepare(
      `INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
       VALUES ('nas-main', 'Primary NAS', '//NAS/Media', 1, ?)`,
    ).run(now);

    const addTag = (name: string, kind = 'custom', archived = false): number => {
      const res = db
        .prepare(
          `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at, revision, archived_at)
           VALUES (?, ?, ?, ?, ?, 1, ?)`,
        )
        .run(name, name.trim().toLowerCase(), kind, now, now, archived ? now : null);
      return Number(res.lastInsertRowid);
    };

    const existingManual = addTag('ExistingManual');
    const existingImport = addTag('ExistingImport');
    const existingIngestion = addTag('ExistingIngestion');
    const existingPerformerRule = addTag('ExistingPerformerRule', 'performer');
    const sellerTag = addTag('SellerAlpha');
    const aliasedTarget = addTag('CanonicalGenre');
    const archivedTag = addTag('RetiredTag', 'custom', true);
    const performerAutoTag = addTag('PerformerOne', 'performer');
    const performerAmbigA = addTag('SharedPerformerA', 'performer');
    const performerAmbigB = addTag('SharedPerformerB', 'performer');
    const performerAlwaysAsk = addTag('AskEveryTime', 'performer');
    const performerArchived = addTag('ArchivedActress', 'performer', true);
    const exactNameTag = addTag('ExactActress', 'performer');

    // Aliases on tags
    db.prepare(`INSERT INTO tag_aliases (tag_id, alias, normalized_alias) VALUES (?, ?, ?)`).run(
      aliasedTarget,
      'AliasGenre',
      'aliasgenre',
    );
    db.prepare(`INSERT INTO tag_aliases (tag_id, alias, normalized_alias) VALUES (?, ?, ?)`).run(
      existingManual,
      'ExistingManualAlias',
      'existingmanualalias',
    );

    // Performer alias rules
    const addPerformerAlias = (rawAlias: string, tagId: number, policy: 'auto' | 'always_ask' = 'auto') => {
      db.prepare(
        `INSERT INTO performer_aliases (normalized_name, raw_alias, tag_id, policy, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, '', ?, ?)`,
      ).run(rawAlias.normalize('NFKC').trim().toLowerCase(), rawAlias, tagId, policy, now, now);
    };

    addPerformerAlias('桜空もも', performerAutoTag, 'auto');
    addPerformerAlias('あい', performerAmbigA, 'auto');
    addPerformerAlias('あい', performerAmbigB, 'auto');
    addPerformerAlias('ゆい', performerAlwaysAsk, 'always_ask');
    addPerformerAlias('旧女優', performerArchived, 'auto');

    const insertMedia = db.prepare(
      `INSERT INTO media_files
         (root_id, relative_path, filename, extension, title, catalog_number, catalog_source, media_date, date_source, added_at, status, revision)
       VALUES ('nas-main', ?, ?, '.mp4', ?, ?, ?, ?, ?, ?, 'indexed', 1)`,
    );

    const fc2Empty = Number(
      insertMedia.run(
        'inbox/FC2-PPV-1476760.mp4',
        'FC2-PPV-1476760.mp4',
        null,
        null,
        null,
        null,
        null,
        now,
      ).lastInsertRowid,
    );

    const fc2PrePopulated = Number(
      insertMedia.run(
        'archive/FC2-PPV-2468101.mp4',
        'FC2-PPV-2468101.mp4',
        'Keep My Custom Title',
        'FC2-PPV-2468101',
        'filename',
        '2024-08-15',
        'filename_or_path',
        now,
      ).lastInsertRowid,
    );

    const nonFc2 = Number(
      insertMedia.run(
        'misc/random-home-clip.mp4',
        'random-home-clip.mp4',
        'No code here',
        null,
        null,
        null,
        null,
        now,
      ).lastInsertRowid,
    );

    // Attach all 4 media_tags sources to fc2PrePopulated to test additive-only preservation
    const insertMt = db.prepare(
      `INSERT INTO media_tags (media_id, tag_id, source, confidence, created_at) VALUES (?, ?, ?, ?, ?)`,
    );
    insertMt.run(fc2PrePopulated, existingManual, 'manual', null, now);
    insertMt.run(fc2PrePopulated, existingImport, 'tagstudio-import', null, now);
    insertMt.run(fc2PrePopulated, existingIngestion, 'ingestion', null, now);
    insertMt.run(fc2PrePopulated, existingPerformerRule, 'performer-rule', 1.0, now);

    return {
      mediaIds: { fc2Empty, fc2PrePopulated, nonFc2 },
      tagIds: {
        existingManual,
        existingImport,
        existingIngestion,
        existingPerformerRule,
        sellerTag,
        aliasedTarget,
        archivedTag,
        performerAutoTag,
        performerAmbigA,
        performerAmbigB,
        performerAlwaysAsk,
        performerArchived,
        exactNameTag,
      },
    };
  } finally {
    db.close();
  }
}

describe('Issue #66 B3: FC2 code extraction and manual override parser', () => {
  it('extracts FC2-PPV codes strictly and enforces catalogNumber > filename > relativePath > title priority', () => {
    assert.deepEqual(extractFc2CodeFromText('fc2_ppv_1476760_pt2.mp4'), {
      videoId: '1476760',
      suffix: '2',
      code: 'FC2-PPV-1476760-2',
    });
    assert.equal(extractFc2CodeFromText('FC2-1476760.mp4'), null);
    assert.equal(extractFc2CodeFromText('ABP-123.mp4'), null);

    // Priority: catalogNumber wins over filename/relativePath/title
    assert.equal(
      extractFc2CodeFromMedia({
        catalogNumber: 'FC2-PPV-1111111',
        filename: 'FC2-PPV-2222222.mp4',
        relativePath: 'dir/FC2-PPV-3333333.mp4',
        title: 'FC2-PPV-4444444',
      })?.videoId,
      '1111111',
    );
    // Priority: filename wins over relativePath/title
    assert.equal(
      extractFc2CodeFromMedia({
        catalogNumber: null,
        filename: 'FC2-PPV-2222222.mp4',
        relativePath: 'dir/FC2-PPV-3333333.mp4',
        title: 'FC2-PPV-4444444',
      })?.videoId,
      '2222222',
    );
    // Priority: relativePath wins over title
    assert.equal(
      extractFc2CodeFromMedia({
        catalogNumber: '',
        filename: 'clip.mp4',
        relativePath: 'FC2-PPV-3333333/clip.mp4',
        title: 'FC2-PPV-4444444',
      })?.videoId,
      '3333333',
    );
    // Priority: title fallback
    assert.equal(
      extractFc2CodeFromMedia({
        catalogNumber: null,
        filename: 'clip.mp4',
        relativePath: 'misc/clip.mp4',
        title: 'Title with FC2 PPV 4444444 inside',
      })?.videoId,
      '4444444',
    );
  });

  it('parses manual FC2 overrides (full, FC2-<digits>, bare digits) and rejects invalid inputs', () => {
    assert.equal(parseManualFc2Code('  FC2-PPV-1234567  ')?.code, 'FC2-PPV-1234567');
    assert.equal(parseManualFc2Code('FC2-1234567')?.code, 'FC2-PPV-1234567');
    assert.equal(parseManualFc2Code('fc2_1234567-pt2')?.code, 'FC2-PPV-1234567-2');
    assert.equal(parseManualFc2Code('1234567')?.code, 'FC2-PPV-1234567');
    assert.equal(parseManualFc2Code('1234567-1')?.code, 'FC2-PPV-1234567-1');

    assert.equal(parseManualFc2Code(''), null);
    assert.equal(parseManualFc2Code('   '), null);
    assert.equal(parseManualFc2Code('1234'), null);
    assert.equal(parseManualFc2Code('1234567890'), null);
    assert.equal(parseManualFc2Code('ABP-123'), null);
  });
});

describe('Issue #66 B4: Read-only performer evaluation & draft tag deduplication', () => {
  it('classifies auto, ambiguous, always_ask, archived_target, exact-match, and unknown performers without DB writes', async () => {
    const dir = makeTempDir('backfill-perf-ro-');
    const dbPath = path.join(dir, 'library.sqlite3');
    try {
      const { mediaIds, tagIds } = await seedLibraryDb(dbPath);
      const { db: writeDb } = openMediaLibraryDatabase({ dbPath });
      try {
        // Add 1 active + 1 archived rule on the same normalized name -> ambiguous with active candidate
        const now = '2026-04-01T00:00:00.000Z';
        writeDb
          .prepare(
            `INSERT INTO performer_aliases (normalized_name, raw_alias, tag_id, policy, note, created_at, updated_at)
             VALUES ('mixedrule', 'MixedRule', ?, 'auto', '', ?, ?),
                    ('mixedrule', 'MixedRule', ?, 'auto', '', ?, ?)`,
          )
          .run(tagIds.performerAutoTag, now, now, tagIds.performerArchived, now, now);
        // Attach performerAutoTag as manual on fc2PrePopulated so alreadyAssigned/alreadyManual are tested
        writeDb
          .prepare(`INSERT INTO media_tags (media_id, tag_id, source, confidence, created_at) VALUES (?, ?, 'manual', NULL, ?)`)
          .run(mediaIds.fc2PrePopulated, tagIds.performerAutoTag, now);
      } finally {
        writeDb.close();
      }

      // Open strictly read-only to prove zero SQLite writes occur
      const roDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const evalRes = evaluatePerformerNamesReadOnly(
          roDb,
          [
            '桜空もも', // auto rule, already manual on fc2PrePopulated
            ' 桜空もも ', // duplicate -> deduplicated
            'ExactActress', // no explicit rule, unique active tag -> auto
            'あい', // 2 active rules -> ambiguous
            'ゆい', // 1 always_ask rule -> ambiguous
            '旧女優', // archived-only rule -> archived_target
            'MixedRule', // 1 active + 1 archived rule -> ambiguous
            'BrandNewActress', // unknown
          ],
          { mediaId: mediaIds.fc2PrePopulated },
        );

        assert.equal(evalRes.autoMatched.length, 2);
        assert.deepEqual(evalRes.autoMatched[0], {
          rawName: '桜空もも',
          normalizedName: '桜空もも',
          tagId: tagIds.performerAutoTag,
          tagName: 'PerformerOne',
          alreadyAssigned: true,
          alreadyManual: true,
        });
        assert.deepEqual(evalRes.autoMatched[1], {
          rawName: 'ExactActress',
          normalizedName: 'exactactress',
          tagId: tagIds.exactNameTag,
          tagName: 'ExactActress',
          alreadyAssigned: false,
          alreadyManual: false,
        });

        const pendingByNorm = new Map(evalRes.pending.map((p) => [p.normalizedName, p]));
        assert.equal(pendingByNorm.get('あい')?.reason, 'ambiguous');
        assert.deepEqual(
          pendingByNorm.get('あい')?.candidateTags.map((c) => c.id),
          [tagIds.performerAmbigA, tagIds.performerAmbigB],
        );
        assert.equal(pendingByNorm.get('ゆい')?.reason, 'ambiguous');
        assert.deepEqual(
          pendingByNorm.get('ゆい')?.candidateTags.map((c) => c.id),
          [tagIds.performerAlwaysAsk],
        );
        assert.equal(pendingByNorm.get('旧女優')?.reason, 'archived_target');
        assert.deepEqual(pendingByNorm.get('旧女優')?.candidateTags, []);
        assert.equal(pendingByNorm.get('mixedrule')?.reason, 'ambiguous');
        assert.deepEqual(
          pendingByNorm.get('mixedrule')?.candidateTags.map((c) => c.id),
          [tagIds.performerAutoTag],
        );
        assert.equal(pendingByNorm.get('brandnewactress')?.reason, 'unknown');
        assert.deepEqual(pendingByNorm.get('brandnewactress')?.candidateTags, []);

        // Confirm zero rows in performer_review_queue
        const queueCnt = roDb.prepare('SELECT COUNT(*) AS cnt FROM performer_review_queue').get() as { cnt: number };
        assert.equal(Number(queueCnt.cnt), 0);
      } finally {
        roDb.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates candidate tags against actresses, existing tags/aliases, and repeated candidates; computes empty-first suggestions', async () => {
    const dir = makeTempDir('backfill-draft-dedup-');
    const dbPath = path.join(dir, 'library.sqlite3');
    try {
      const { mediaIds, tagIds } = await seedLibraryDb(dbPath);
      const roDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const draft = buildBackfillDraftFromMetadata(
          roDb,
          String(mediaIds.fc2PrePopulated),
          {
            category: 'ok',
            reason: '',
            sourceUrl: 'https://fc2cmadb.com/articles/2468101',
            metadata: {
              videoId: '2468101',
              title: 'Remote Title Should Not Overwrite',
              writer: 'SellerAlpha',
              actresses: ['桜空もも', 'UnknownStar'],
              mediaDate: '2025-12-31',
              candidateTags: [
                '桜空もも', // actress -> excluded
                'ExistingManual', // already on media by name -> excluded
                'ExistingManualAlias', // already on media via alias -> excluded
                'SellerAlpha', // active name match
                'selleralpha', // duplicate of SellerAlpha -> excluded
                'AliasGenre', // active alias -> matchedTagId = aliasedTarget
                'CanonicalGenre', // same matchedTagId as AliasGenre -> deduplicated
                'FreshTag', // new
                '  freshtag ', // duplicate new -> deduplicated
              ],
              sourceUrl: 'https://fc2cmadb.com/articles/2468101',
              provider: 'FC2CMADB',
            },
          },
          'FC2-PPV-2468101',
        );

        assert.equal(draft.ok, true);
        assert.equal(draft.provider, 'FC2CMADB');
        // Empty-first rule preserves all pre-populated base fields
        assert.deepEqual(draft.suggested, {
          title: 'Keep My Custom Title',
          catalogNumber: 'FC2-PPV-2468101',
          mediaDate: '2024-08-15',
        });
        assert.deepEqual(draft.candidateTagPreviews, [
          {
            rawName: 'SellerAlpha',
            matchedTagId: tagIds.sellerTag,
            matchedTagName: 'SellerAlpha',
            matchedVia: 'name',
          },
          {
            rawName: 'AliasGenre',
            matchedTagId: tagIds.aliasedTarget,
            matchedTagName: 'CanonicalGenre',
            matchedVia: 'alias',
          },
          {
            rawName: 'FreshTag',
            matchedTagId: null,
            matchedTagName: null,
            matchedVia: 'new',
          },
        ]);
        assert.equal(draft.performers.autoMatched.length, 1);
        assert.equal(draft.performers.pending.length, 1);
        assert.equal(draft.performers.pending[0]!.rawName, 'UnknownStar');
      } finally {
        roDb.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Issue #66 B5..B8: Atomic applyMediaBackfill, concurrency, rollback, and Host RPC service', () => {
  it('applies additive-only tags, performers (auto/bind/create/skip), empty-first base fields, and writes mutation_log', async () => {
    const dir = makeTempDir('backfill-apply-ok-');
    const dbPath = path.join(dir, 'library.sqlite3');
    try {
      const { mediaIds, tagIds } = await seedLibraryDb(dbPath);
      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        // 1. Apply to empty FC2 media (fills missing fields -> sets manual source)
        const emptyRes = applyMediaBackfill(
          db,
          {
            mediaId: String(mediaIds.fc2Empty),
            expectedRevision: 1,
            provider: 'FC2CMADB',
            sourceUrl: 'https://fc2cmadb.com/articles/1476760',
            title: 'Filled Remote Title',
            catalogNumber: 'FC2-PPV-1476760',
            mediaDate: '2025-11-20',
            addTagIds: [tagIds.sellerTag],
            addTagNames: ['AliasGenre', 'BrandNewNormalTag'],
            performerDecisions: [
              { rawName: '桜空もも', mode: 'auto', tagId: tagIds.performerAutoTag },
              {
                rawName: 'あい',
                mode: 'bind_existing',
                tagId: tagIds.performerAmbigA,
                rememberRule: true,
                rulePolicy: 'always_ask',
              },
              {
                rawName: '新人女優',
                mode: 'create_performer_tag',
                newTagName: '新人女優',
                rememberRule: true,
                rulePolicy: 'auto',
              },
              { rawName: 'SkipMe', mode: 'skip' },
            ],
          },
          { now: () => new Date('2026-04-02T12:00:00.000Z') },
        );

        if (!emptyRes.ok) assert.fail(`Expected ok backfill, got ${emptyRes.code}: ${emptyRes.message}`);
        assert.equal(emptyRes.revision, 2);
        assert.equal(emptyRes.rememberedAliases, 2);
        assert.equal(emptyRes.createdTagIds.length, 2); // 新人女優 (performer) + BrandNewNormalTag (custom)
        assert.equal(emptyRes.addedTagCount, 6);
        assert.equal(emptyRes.media.title, 'Filled Remote Title');
        assert.equal(emptyRes.media.catalogNumber, 'FC2-PPV-1476760');
        assert.equal(emptyRes.media.catalogSource, 'manual');
        assert.equal(emptyRes.media.mediaDate, '2025-11-20');
        assert.equal(emptyRes.media.dateSource, 'manual');

        // Verify media_tags sources & confidences
        const mtRows = db
          .prepare(
            `SELECT t.name, t.kind, mt.source, mt.confidence
             FROM media_tags mt
             JOIN tags t ON t.id = mt.tag_id
             WHERE mt.media_id = ?`,
          )
          .all(mediaIds.fc2Empty) as Array<{
          name: string;
          kind: string;
          source: string;
          confidence: number | null;
        }>;
        const byName = new Map(mtRows.map((r) => [r.name, r]));
        assert.equal(byName.get('PerformerOne')?.source, 'performer-rule');
        assert.equal(byName.get('PerformerOne')?.confidence, 1.0);
        assert.equal(byName.get('SharedPerformerA')?.source, 'manual');
        assert.equal(byName.get('SharedPerformerA')?.confidence, null);
        assert.equal(byName.get('新人女優')?.source, 'manual');
        assert.equal(byName.get('新人女優')?.confidence, null);
        assert.equal(byName.get('新人女優')?.kind, 'performer');
        assert.equal(byName.get('BrandNewNormalTag')?.kind, 'custom');
        assert.equal(byName.get('BrandNewNormalTag')?.source, 'manual');
        assert.equal(byName.get('CanonicalGenre')?.source, 'manual');
        assert.equal(byName.get('SellerAlpha')?.source, 'manual');

        // Verify remembered performer_aliases
        const rememberedRule = db
          .prepare('SELECT policy, tag_id FROM performer_aliases WHERE normalized_name = ?')
          .get('新人女優') as { policy: string; tag_id: number } | undefined;
        assert.equal(rememberedRule?.policy, 'auto');

        // Verify mutation_log audit entry
        const auditRow = db
          .prepare(`SELECT action, payload_json, result FROM mutation_log WHERE id = ?`)
          .get(emptyRes.mutationId) as { action: string; payload_json: string; result: string };
        assert.equal(auditRow.action, 'media.backfill');
        assert.equal(auditRow.result, 'success');
        const payload = JSON.parse(auditRow.payload_json) as Record<string, unknown>;
        assert.equal(payload.mediaId, String(mediaIds.fc2Empty));
        assert.equal(payload.provider, 'FC2CMADB');
        assert.equal(payload.sourceUrl, 'https://fc2cmadb.com/articles/1476760');
        assert.equal(payload.rememberedAliases, 2);

        // 2. Apply to pre-populated media: preserve all 4 existing sources + unchanged catalog_source/date_source
        const preRes = applyMediaBackfill(db, {
          mediaId: String(mediaIds.fc2PrePopulated),
          expectedRevision: 1,
          title: 'Keep My Custom Title', // unchanged
          catalogNumber: 'FC2-PPV-2468101', // unchanged -> keep catalog_source='filename'
          mediaDate: '2024-08-15', // unchanged -> keep date_source='filename_or_path'
          addTagIds: [tagIds.sellerTag, tagIds.existingImport], // existingImport is idempotent no-op
        });
        if (!preRes.ok) assert.fail(`Expected ok backfill, got ${preRes.code}: ${preRes.message}`);
        assert.equal(preRes.addedTagCount, 1);
        assert.equal(preRes.media.catalogSource, 'filename');
        assert.equal(preRes.media.dateSource, 'filename_or_path');

        const preservedRows = db
          .prepare('SELECT tag_id, source, confidence FROM media_tags WHERE media_id = ?')
          .all(mediaIds.fc2PrePopulated) as Array<{ tag_id: number; source: string; confidence: number | null }>;
        const byTagId = new Map(preservedRows.map((r) => [Number(r.tag_id), r]));
        assert.equal(byTagId.get(tagIds.existingManual)?.source, 'manual');
        assert.equal(byTagId.get(tagIds.existingImport)?.source, 'tagstudio-import');
        assert.equal(byTagId.get(tagIds.existingIngestion)?.source, 'ingestion');
        assert.equal(byTagId.get(tagIds.existingPerformerRule)?.source, 'performer-rule');
        assert.equal(byTagId.get(tagIds.existingPerformerRule)?.confidence, 1.0);
        assert.equal(byTagId.get(tagIds.sellerTag)?.source, 'manual');

        // 3. Explicit clear sets catalog_source and date_source to NULL
        const clearRes = applyMediaBackfill(db, {
          mediaId: String(mediaIds.fc2PrePopulated),
          expectedRevision: 2,
          catalogNumber: '',
          mediaDate: null,
        });
        if (!clearRes.ok) assert.fail(`Expected ok backfill, got ${clearRes.code}: ${clearRes.message}`);
        assert.equal(clearRes.media.catalogNumber, null);
        assert.equal(clearRes.media.catalogSource, null);
        assert.equal(clearRes.media.mediaDate, null);
        assert.equal(clearRes.media.dateSource, null);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back completely on REVISION_CONFLICT, mid-transaction archived tag error, invalid date, and auto rule drift', async () => {
    const dir = makeTempDir('backfill-rollback-');
    const dbPath = path.join(dir, 'library.sqlite3');
    try {
      const { mediaIds, tagIds } = await seedLibraryDb(dbPath);
      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        const countSnapshot = () => ({
          tags: Number((db.prepare('SELECT COUNT(*) AS c FROM tags').get() as { c: number }).c),
          aliases: Number((db.prepare('SELECT COUNT(*) AS c FROM performer_aliases').get() as { c: number }).c),
          mediaTags: Number((db.prepare('SELECT COUNT(*) AS c FROM media_tags').get() as { c: number }).c),
          logs: Number((db.prepare('SELECT COUNT(*) AS c FROM mutation_log').get() as { c: number }).c),
        });
        const before = countSnapshot();

        // 1. REVISION_CONFLICT rolls back everything
        const revErr = applyMediaBackfill(db, {
          mediaId: String(mediaIds.fc2Empty),
          expectedRevision: 99,
          addTagNames: ['ShouldNotExist'],
          performerDecisions: [
            { rawName: 'GhostPerformer', mode: 'create_performer_tag', rememberRule: true },
          ],
        });
        assert.equal(revErr.ok, false);
        if (!revErr.ok) assert.equal(revErr.code, 'REVISION_CONFLICT');
        assert.deepEqual(countSnapshot(), before);

        // 2. Mid-transaction failure (archived tag in addTagIds AFTER create_performer_tag + rememberRule) rolls back ALL writes
        const midErr = applyMediaBackfill(db, {
          mediaId: String(mediaIds.fc2Empty),
          expectedRevision: 1,
          title: 'Should Roll Back',
          addTagIds: [tagIds.archivedTag],
          performerDecisions: [
            { rawName: 'RolledBackPerformer', mode: 'create_performer_tag', rememberRule: true },
          ],
        });
        assert.equal(midErr.ok, false);
        if (!midErr.ok) assert.equal(midErr.code, 'TAG_ARCHIVED');
        assert.deepEqual(countSnapshot(), before);

        // 3. Invalid calendar mediaDate rejected cleanly
        const dateErr = applyMediaBackfill(db, {
          mediaId: String(mediaIds.fc2Empty),
          expectedRevision: 1,
          mediaDate: '2025-02-30',
        });
        assert.equal(dateErr.ok, false);
        if (!dateErr.ok) assert.equal(dateErr.code, 'INVALID_INPUT');
        assert.deepEqual(countSnapshot(), before);

        // 4. `auto` rule drift: change performer rule from `auto` to `always_ask` between preview and apply
        db.prepare(`UPDATE performer_aliases SET policy = 'always_ask' WHERE normalized_name = '桜空もも'`).run();
        const driftErr = applyMediaBackfill(db, {
          mediaId: String(mediaIds.fc2Empty),
          expectedRevision: 1,
          addTagNames: ['AlsoRolledBack'],
          performerDecisions: [
            { rawName: '桜空もも', mode: 'auto', tagId: tagIds.performerAutoTag },
          ],
        });
        assert.equal(driftErr.ok, false);
        if (!driftErr.ok) assert.equal(driftErr.code, 'REVISION_CONFLICT');
        assert.deepEqual(countSnapshot(), before);

        // 5. `create_performer_tag` colliding with an existing non-performer (`kind='custom'`) tag rejects and rolls back
        const customKindErr = applyMediaBackfill(db, {
          mediaId: String(mediaIds.fc2Empty),
          expectedRevision: 1,
          performerDecisions: [
            {
              rawName: 'AliasToCustom',
              mode: 'create_performer_tag',
              newTagName: 'SellerAlpha',
              rememberRule: true,
              rulePolicy: 'auto',
            },
          ],
        });
        assert.equal(customKindErr.ok, false);
        if (!customKindErr.ok) assert.equal(customKindErr.code, 'TAG_NAME_CONFLICT');
        assert.deepEqual(countSnapshot(), before);

        // 6. Direct Host gate: buildBackfillDraftFromMetadata with pending performer blocks apply omitting performerDecisions
        const pendingLookupDraft = buildBackfillDraftFromMetadata(
          db,
          String(mediaIds.fc2Empty),
          {
            category: 'ok',
            reason: '',
            sourceUrl: 'https://fc2cmadb.com/articles/1476760',
            metadata: {
              videoId: '1476760',
              title: 'Pending Gate Test',
              writer: '',
              actresses: ['未知女優'],
              mediaDate: '2025-10-01',
              candidateTags: ['未知女優'],
              sourceUrl: 'https://fc2cmadb.com/articles/1476760',
              provider: 'FC2CMADB',
            },
          },
          'FC2-PPV-1476760',
          1,
        );
        assert.equal(pendingLookupDraft.ok, true);
        const omittedPerformerErr = applyMediaBackfill(db, {
          mediaId: String(mediaIds.fc2Empty),
          expectedRevision: 1,
          title: 'Bypass Attempt',
        });
        assert.equal(omittedPerformerErr.ok, false);
        if (!omittedPerformerErr.ok) assert.equal(omittedPerformerErr.code, 'INVALID_INPUT');
        assert.deepEqual(countSnapshot(), before);

        // 7. Mid-lookup revision mismatch rejects stale FC2 article pairing
        const staleLookupErr = buildBackfillDraftFromMetadata(
          db,
          String(mediaIds.fc2Empty),
          {
            category: 'ok',
            reason: '',
            sourceUrl: 'https://fc2cmadb.com/articles/1476760',
            metadata: {
              videoId: '1476760',
              title: 'Old Article',
              writer: '',
              actresses: [],
              mediaDate: '2025-10-01',
              candidateTags: [],
              sourceUrl: 'https://fc2cmadb.com/articles/1476760',
              provider: 'FC2CMADB',
            },
          },
          'FC2-PPV-1476760',
          999,
        );
        assert.equal(staleLookupErr.ok, false);
        assert.equal(staleLookupErr.code, 'REVISION_CONFLICT');
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fetches CMADB + deferred actresses and falls back to FC2PPVDB; handles remote errors, no_code, override, auto-backup, degraded mode, and raw path rejection via SpikeService', async () => {
    const dir = makeTempDir('backfill-service-');
    const dbPath = path.join(dir, 'media-library', 'library.sqlite3');
    const backupDir = path.join(dir, 'media-library', 'backups');
    try {
      const { mediaIds, tagIds } = await seedLibraryDb(dbPath);

      let fetchCalls: string[] = [];
      let mode: 'cmadb_deferred' | 'ppvdb_fallback' | 'not_found' | 'auth_blocked' = 'cmadb_deferred';

      const fetchImpl: FetchLike = async (url, init) => {
        fetchCalls.push(url);
        if (mode === 'cmadb_deferred') {
          if (init.headers['X-Inertia'] === 'true') {
            return {
              status: 200,
              ok: true,
              text: async () => JSON.stringify({ props: { actresses: [{ name: '桜空もも' }, { name: '未知女優' }] } }),
            };
          }
          const reqVideoId = /\/articles\/(\d+)/.exec(url)?.[1] ?? '1476760';
          return {
            status: 200,
            ok: true,
            text: async () =>
              makeCmadbArticleHtml({
                videoId: reqVideoId,
                title: 'CMADB Deferred Title',
                writer: 'SellerAlpha',
                releaseDate: '2025-10-01',
                tags: ['AliasGenre', 'NewRemoteTag'],
                deferredActresses: true,
              }),
          };
        }
        if (mode === 'ppvdb_fallback') {
          if (url.includes('fc2cmadb')) {
            return { status: 404, ok: false, text: async () => 'Not Found' };
          }
          return {
            status: 200,
            ok: true,
            text: async () =>
              makePpvdbArticleHtml({
                videoId: '9876543',
                title: 'PPVDB Fallback Title',
                writer: 'FallbackSeller',
                actresses: ['ExactActress'],
                mediaDate: '2025-09-12',
                tags: ['FallbackTag'],
              }),
          };
        }
        if (mode === 'not_found') {
          return { status: 404, ok: false, text: async () => 'Not Found' };
        }
        return { status: 403, ok: false, text: async () => 'Forbidden' };
      };

      let currentTime = new Date('2026-04-05T10:00:00.000Z');
      const fetcher = new MetadataFetcher({
        fetchImpl,
        retries: 1,
        requestDelayMs: 0,
        retryDelayMs: 0,
      });
      const service = new MediaLibrarySpikeService({
        baseDir: dir,
        dbPath,
        metadataFetcher: fetcher,
        autoDailyBackup: true,
        now: () => currentTime,
      });

      // 1. Raw uncPath / tempPath rejected on BOTH fetchBackfillMetadata and applyMediaBackfill
      const rawFetchErr = await service.fetchBackfillMetadata({
        mediaId: String(mediaIds.fc2Empty),
        uncPath: '//NAS/Media/secret.mp4',
      } as unknown as { mediaId: string });
      assert.equal(rawFetchErr.ok, false);
      assert.equal(rawFetchErr.code, 'PATH_TRAVERSAL_REJECTED');

      const rawApplyErr = await service.applyMediaBackfill({
        mediaId: String(mediaIds.fc2Empty),
        expectedRevision: 1,
        tempPath: '//NAS/Media/temp/x.mp4',
      } as unknown as { mediaId: string; expectedRevision: number });
      assert.equal(rawApplyErr.ok, false);
      if (!rawApplyErr.ok) {
        assert.equal(rawApplyErr.code, 'INVALID_INPUT');
        assert.match(rawApplyErr.message, /PATH_TRAVERSAL_REJECTED/);
      }

      // 2. First call is fetchBackfillMetadata -> pure read-only, MUST NOT trigger auto-backup or touch DB
      const fetched = await service.fetchBackfillMetadata({ mediaId: String(mediaIds.fc2Empty) });
      assert.equal(fetched.ok, true);
      assert.equal(fetched.provider, 'FC2CMADB');
      assert.equal(fetched.resolvedCode, 'FC2-PPV-1476760');
      assert.deepEqual(fetched.remote?.actresses, ['桜空もも', '未知女優']);
      assert.deepEqual(fetched.suggested, {
        title: 'CMADB Deferred Title',
        catalogNumber: 'FC2-PPV-1476760',
        mediaDate: '2025-10-01',
      });
      assert.equal(fetched.performers.autoMatched.length, 1);
      assert.equal(fetched.performers.pending.length, 1);
      assert.equal(fs.existsSync(backupDir), false, 'fetchBackfillMetadata must NEVER trigger daily auto-backup');

      // 3. Non-FC2 media without override -> category: 'no_code' and zero network calls
      fetchCalls = [];
      const noCodeRes = await service.fetchBackfillMetadata({ mediaId: String(mediaIds.nonFc2) });
      assert.equal(noCodeRes.ok, false);
      assert.equal(noCodeRes.category, 'no_code');
      assert.equal(noCodeRes.media?.id, mediaIds.nonFc2);
      assert.equal(fetchCalls.length, 0);

      // 4. Non-FC2 media WITH manual override + PPVDB fallback
      mode = 'ppvdb_fallback';
      const overrideRes = await service.fetchBackfillMetadata({
        mediaId: String(mediaIds.nonFc2),
        catalogCodeOverride: '9876543',
      });
      assert.equal(overrideRes.ok, true);
      assert.equal(overrideRes.provider, 'FC2PPVDB');
      assert.equal(overrideRes.resolvedCode, 'FC2-PPV-9876543');
      assert.equal(overrideRes.suggested?.catalogNumber, 'FC2-PPV-9876543');
      assert.equal(overrideRes.performers.autoMatched[0]?.tagId, tagIds.exactNameTag);

      // 5. Remote failure categories leave DB untouched
      mode = 'not_found';
      const notFoundRes = await service.fetchBackfillMetadata({ mediaId: String(mediaIds.fc2Empty) });
      assert.equal(notFoundRes.ok, false);
      assert.equal(notFoundRes.category, 'not_found');
      assert.equal(notFoundRes.media?.revision, 1);

      mode = 'auth_blocked';
      const blockedRes = await service.fetchBackfillMetadata({ mediaId: String(mediaIds.fc2Empty) });
      assert.equal(blockedRes.ok, false);
      assert.equal(blockedRes.category, 'auth_or_blocked');
      assert.equal(fs.existsSync(backupDir), false);

      // 6. Host enforces pending performer gate on applyMediaBackfill, then triggers daily auto-backup on valid apply
      await service.initialize();
      const countBackups = () =>
        fs.existsSync(backupDir) ? fs.readdirSync(backupDir).filter((f) => f.endsWith('.sqlite3')).length : 0;
      const backupsAfterInit = countBackups();
      currentTime = new Date('2026-04-07T10:00:00.000Z');
      const blockedBypass = await service.applyMediaBackfill({
        mediaId: String(mediaIds.fc2Empty),
        expectedRevision: 1,
        provider: 'FC2CMADB',
        sourceUrl: 'https://fc2cmadb.com/articles/1476760',
        title: 'Bypass Without Performer Decisions',
        addTagNames: ['ShouldNotWrite'],
      });
      assert.equal(blockedBypass.ok, false);
      if (!blockedBypass.ok) assert.equal(blockedBypass.code, 'INVALID_INPUT');
      const leadingZeroBypass = await service.applyMediaBackfill({
        mediaId: `00${mediaIds.fc2Empty}`,
        expectedRevision: 1,
        title: 'Leading Zero Bypass Attempt',
      });
      assert.equal(leadingZeroBypass.ok, false);
      if (!leadingZeroBypass.ok) assert.equal(leadingZeroBypass.code, 'INVALID_INPUT');
      assert.equal(countBackups(), backupsAfterInit, 'Rejected backfill must not trigger daily auto-backup');

      const applyRes = await service.applyMediaBackfill({
        mediaId: String(mediaIds.fc2Empty),
        expectedRevision: 1,
        provider: 'FC2CMADB',
        sourceUrl: 'https://fc2cmadb.com/articles/1476760',
        title: 'CMADB Deferred Title',
        catalogNumber: 'FC2-PPV-1476760',
        mediaDate: '2025-10-01',
        addTagNames: ['NewRemoteTag'],
        performerDecisions: [
          { rawName: '桜空もも', mode: 'auto', tagId: tagIds.performerAutoTag },
          { rawName: '未知女優', mode: 'skip' },
        ],
      });
      assert.equal(applyRes.ok, true);
      assert.ok(countBackups() > backupsAfterInit, 'Expected daily auto-backup after successful applyMediaBackfill');

      // 6b. Concurrent media revision mutation during slow fetchBackfillMetadata returns REVISION_CONFLICT
      mode = 'cmadb_deferred';
      let mutatedMidFetch = false;
      const concurrentFetcher = new MetadataFetcher({
        cmadbBaseUrl: 'https://fc2cmadb.com',
        ppvdbBaseUrl: 'https://fc2ppvdb.com',
        retries: 1,
        retryDelayMs: 0,
        requestDelayMs: 0,
        fetchImpl: async (url, init) => {
          if (!mutatedMidFetch) {
            mutatedMidFetch = true;
            const { db: concurrentDb } = openMediaLibraryDatabase({ dbPath });
            try {
              concurrentDb
                .prepare("UPDATE media_files SET catalog_number = 'FC2-PPV-9999999', revision = revision + 1 WHERE id = ?")
                .run(mediaIds.fc2PrePopulated);
            } finally {
              concurrentDb.close();
            }
          }
          return fetchImpl(url, init);
        },
      });
      const concurrentService = new MediaLibrarySpikeService({
        baseDir: dir,
        dbPath,
        metadataFetcher: concurrentFetcher,
        autoDailyBackup: false,
        now: () => currentTime,
      });
      const concurrentFetch = await concurrentService.fetchBackfillMetadata({
        mediaId: String(mediaIds.fc2PrePopulated),
      });
      assert.equal(concurrentFetch.ok, false);
      assert.equal(concurrentFetch.code, 'REVISION_CONFLICT');
      assert.equal(concurrentFetch.media?.catalogNumber, 'FC2-PPV-9999999');
      assert.equal(concurrentFetch.media?.revision, 2);

      // 7. READ_ONLY_DEGRADED mode: fetchBackfillMetadata still works read-only, applyMediaBackfill is rejected
      mode = 'cmadb_deferred';
      const degradedService = new MediaLibrarySpikeService({
        baseDir: dir,
        dbPath,
        metadataFetcher: fetcher,
        supportedMaxVersion: 1, // current DB is v8 -> enters READ_ONLY_DEGRADED
        autoDailyBackup: true,
        now: () => new Date('2026-04-10T10:00:00.000Z'),
      });
      await degradedService.initialize();

      const degradedFetch = await degradedService.fetchBackfillMetadata({
        mediaId: String(mediaIds.fc2PrePopulated),
      });
      assert.equal(degradedFetch.ok, true);

      const degradedApply = await degradedService.applyMediaBackfill({
        mediaId: String(mediaIds.fc2PrePopulated),
        expectedRevision: 1,
        addTagIds: [tagIds.sellerTag],
      });
      assert.equal(degradedApply.ok, false);
      if (!degradedApply.ok) assert.equal(degradedApply.code, 'READ_ONLY_DEGRADED');

      // Verify prepareBackfillLookup rejects non-numeric ID cleanly
      const roDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const badPrep = prepareBackfillLookup(roDb, 'not-a-number');
        assert.equal(badPrep.ready, false);
        if (!badPrep.ready) assert.equal(badPrep.result.code, 'INVALID_INPUT');
      } finally {
        roDb.close();
      }

      // 8. IN_PROGRESS lock when a frozen ingestion manifest task references the same performer with rememberRule: true
      const { db: lockDb } = openMediaLibraryDatabase({ dbPath });
      try {
        const nowIso = '2026-04-08T00:00:00.000Z';
        const mIns = lockDb
          .prepare(
            `INSERT INTO ingestion_manifests
               (source_id, temp_path, target_root_id, target_relative_path, filename, actresses_json, tags_json, checksum_sha256, file_size, state, review_decision, created_at, updated_at)
             VALUES ('src-freeze-1', '//NAS/Media/temp/a.mp4', 'nas-main', 'ingested/a.mp4', 'a.mp4', '["FrozenActress"]', '[]', 'abc123', 100, 'moving', 'approved', ?, ?)`,
          )
          .run(nowIso, nowIso);
        const manifestId = Number(mIns.lastInsertRowid);
        lockDb
          .prepare(
            `INSERT INTO ingestion_tasks (target_key, op, status, phase, phase_started_at, message, started_at)
             VALUES (?, 'commit', 'running', 'copy', ?, 'Moving...', ?)`,
          )
          .run(`manifest:${manifestId}`, nowIso, nowIso);
      } finally {
        lockDb.close();
      }
      const frozenRes = await service.applyMediaBackfill({
        mediaId: String(mediaIds.fc2PrePopulated),
        expectedRevision: 2,
        performerDecisions: [
          {
            rawName: 'FrozenActress',
            mode: 'create_performer_tag',
            rememberRule: true,
          },
        ],
      });
      assert.equal(frozenRes.ok, false);
      if (!frozenRes.ok) assert.equal(frozenRes.code, 'IN_PROGRESS');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function makeAvWikiArticleHtml(opts: {
  code: string;
  title: string;
  maker?: string;
  actresses?: readonly string[];
  mediaDate?: string;
  pageProductCode?: string;
}): string {
  const actressHtml = (opts.actresses ?? [])
    .map((name, i) => `<a href="https://av-wiki.net/av-actress/a-${i}/">${name}</a>`)
    .join(' ');
  const rows: string[] = [];
  if (opts.actresses && opts.actresses.length > 0) {
    rows.push(`<dt>AV女優名</dt><dd>${actressHtml}</dd>`);
  }
  if (opts.maker) {
    rows.push(`<dt>メーカー</dt><dd><a href="https://av-wiki.net/maker/m/">${opts.maker}</a></dd>`);
  }
  rows.push(`<dt>メーカー品番</dt><dd>${opts.pageProductCode ?? opts.code}</dd>`);
  if (opts.mediaDate) {
    rows.push(`<dt>配信開始日</dt><dd>${opts.mediaDate}</dd>`);
  }
  return `<!doctype html><html><head><title>${opts.code}：${opts.title}に出てるAV女優名まとめ | AV-WIKI</title></head><body><article><dl>${rows.join('')}</dl></article></body></html>`;
}

describe('Issue #89 B1: Dual-route extraction, manual override, and Client/Host parity', () => {
  it('resolves strict priority catalogNumber > filename > relativePath > title, isolates FC2, and rejects blocklisted prefixes', () => {
    assert.deepEqual(extractStandardCodeFromText('ABP-76.mp4'), {
      prefix: 'ABP',
      number: '076',
      partSuffix: '',
      baseCode: 'ABP-076',
      code: 'ABP-076',
      baseSlug: 'abp-076',
      slug: 'abp-076',
    });
    assert.equal(extractStandardCodeFromText('300MAAN-341.mp4')?.code, '300MAAN-341');
    assert.equal(extractStandardCodeFromText('T-28634.mp4')?.code, 'T-28634');
    assert.equal(extractStandardCodeFromText('v-10.mp4'), null);
    assert.equal(extractStandardCodeFromText('061315_01-10mu.mp4'), null);
    assert.equal(extractStandardCodeFromText('10MU-061315_01.mp4'), null);
    assert.equal(extractStandardCodeFromText('1080P-001.mp4'), null);
    assert.equal(extractStandardCodeFromText('FC2-PPV-1476760 ABP-576.mp4'), null);
    assert.equal(extractStandardCodeFromText('FC2-1476760 ABP-576.mp4'), null);

    const fc2Mixed = extractBackfillRouteFromText('FC2-PPV-1476760 ABP-576.mp4');
    assert.equal(fc2Mixed?.kind, 'fc2');
    assert.equal(fc2Mixed?.kind === 'fc2' ? fc2Mixed.parsed.videoId : '', '1476760');
    assert.equal(extractBackfillRouteFromText('FC2-1476760 ABP-576.mp4'), null);

    assert.equal(
      extractBackfillRouteFromMedia({
        catalogNumber: 'FC2-PPV-1111111',
        filename: 'ABP-576.mp4',
        relativePath: 'dir/SSIS-999.mp4',
        title: 'MIDV-001',
      })?.kind,
      'fc2',
    );
    assert.equal(
      extractBackfillRouteFromMedia({
        catalogNumber: 'ABP-576',
        filename: 'SSIS-999.mp4',
        relativePath: 'dir/MIDV-001.mp4',
        title: 'IPX-100',
      })?.parsed.code,
      'ABP-576',
    );
    assert.equal(
      extractBackfillRouteFromMedia({
        catalogNumber: null,
        filename: 'SSIS-999.mp4',
        relativePath: 'dir/MIDV-001.mp4',
        title: 'IPX-100',
      })?.parsed.code,
      'SSIS-999',
    );
    assert.equal(
      extractBackfillRouteFromMedia({
        catalogNumber: '',
        filename: 'clip.mp4',
        relativePath: 'dir/MIDV-001/clip.mp4',
        title: 'IPX-100',
      })?.parsed.code,
      'MIDV-001',
    );
    assert.equal(
      extractBackfillRouteFromMedia({
        catalogNumber: null,
        filename: 'clip.mp4',
        relativePath: 'misc/clip.mp4',
        title: 'Title IPX-100 Special',
      })?.parsed.code,
      'IPX-100',
    );

    const strictCatalogWins = extractBackfillRouteFromMedia({
      catalogNumber: 'ABP-576',
      filename: 'ABP-576-1.mp4',
      relativePath: 'inbox/ABP-576-1.mp4',
      title: null,
    });
    assert.equal(strictCatalogWins?.kind, 'avwiki');
    assert.equal(strictCatalogWins?.parsed.code, 'ABP-576');

    const filenamePartSuffixWhenCatalogEmpty = extractBackfillRouteFromMedia({
      catalogNumber: null,
      filename: 'ABP-576-1.mp4',
      relativePath: 'inbox/ABP-576-1.mp4',
      title: null,
    });
    assert.equal(filenamePartSuffixWhenCatalogEmpty?.kind, 'avwiki');
    assert.equal(filenamePartSuffixWhenCatalogEmpty?.parsed.code, 'ABP-576-1');

    const unpromotedDifferentBase = extractBackfillRouteFromMedia({
      catalogNumber: 'ABP-576',
      filename: 'SSIS-999-1.mp4',
    });
    assert.equal(unpromotedDifferentBase?.parsed.code, 'ABP-576');

    const unpromotedExistingSuffix = extractBackfillRouteFromMedia({
      catalogNumber: 'ABP-576-2',
      filename: 'ABP-576-1.mp4',
    });
    assert.equal(unpromotedExistingSuffix?.parsed.code, 'ABP-576-2');

    assert.equal(parseManualBackfillRoute('4512345')?.kind, 'fc2');
    assert.equal(parseManualBackfillRoute('4512345')?.parsed.code, 'FC2-PPV-4512345');
    assert.equal(parseManualBackfillRoute('FC2-1234567')?.kind, 'fc2');
    assert.equal(parseManualBackfillRoute('FC2-1234567')?.parsed.code, 'FC2-PPV-1234567');
    assert.equal(parseManualBackfillRoute('ABP-576')?.kind, 'avwiki');
    assert.equal(parseManualBackfillRoute('ABP-576')?.parsed.code, 'ABP-576');
    assert.equal(parseManualBackfillRoute('abp_76')?.parsed.code, 'ABP-076');
    assert.equal(parseManualBackfillRoute('ABP-576-1')?.parsed.code, 'ABP-576-1');
    assert.equal(parseManualBackfillRoute('300MAAN-341')?.parsed.code, '300MAAN-341');
    assert.equal(parseManualBackfillRoute('SSIS-999')?.parsed.code, 'SSIS-999');

    assert.equal(parseManualBackfillRoute(''), null);
    assert.equal(parseManualBackfillRoute('   '), null);
    assert.equal(parseManualBackfillRoute('FC2-123'), null);
    assert.equal(parseManualBackfillRoute('1234'), null);
    assert.equal(parseManualBackfillRoute('1080P-001'), null);
    assert.equal(parseManualBackfillRoute('10MU-061315_01'), null);
    assert.equal(parseManualBackfillRoute('061315_01-10mu'), null);
  });

  it('maintains 100% parity between Client src/domain/catalog-codes.ts extractBackfillRouteFromText and Host resolveMetadataLookupRoute', () => {
    assert.strictEqual(extractBackfillRouteFromText, resolveMetadataLookupRoute);
    assert.strictEqual(domainExtractBackfillRouteFromText, resolveMetadataLookupRoute);
    assert.strictEqual(extractStandardCodeFromText, parseStandardProductCode);
    assert.strictEqual(domainExtractStandardCodeFromText, parseStandardProductCode);

    const corpus: Array<string | null | undefined> = [
      null,
      undefined,
      '',
      '   ',
      'FC2-PPV-1476760.mp4',
      'fc2_ppv_4512345_pt2.mp4',
      'FC2-PPV-1476760 ABP-576.mp4',
      'FC2-1476760.mp4',
      'FC2-1476760 ABP-576.mp4',
      'FC2-123.mp4',
      'FC2-PPV-123.mp4',
      'ABP-576.mp4',
      'ABP-76.mp4',
      'abp_76.mp4',
      'ABP-576-1.mp4',
      'ABP-576-pt2.mp4',
      'ABP-576_cd1.mp4',
      'ABP-576-disc-2.mp4',
      '300MAAN-341.mp4',
      '200GANA-2871.mp4',
      'T-28634.mp4',
      'T-123.mp4',
      'v-10.mp4',
      'SSIS-999.mp4',
      'MIDE-001.mp4',
      'OLM-344E',
      'OLM-344E.mp4',
      'OLM-344E-1.mp4',
      'OLM-34E',
      'OLM-344EX',
      'ABC-123AB',
      '061315_01-10mu-1080p.mp4',
      '052615_086-1pon.mp4',
      '052215_221-caribpr.mp4',
      '010120_001-pacopacomama.mp4',
      '10MU-061315_01',
      'CARIB-052215_221',
      'random-home-clip.mp4',
      'sample_1080p_h264.mp4',
      ...[...IGNORED_CATALOG_PREFIXES].map((p) => `${p}-123.mp4`),
      ...[...UNCENSORED_STUDIO_PREFIXES].map((p) => `${p}-123.mp4`),
    ];

    for (const sample of corpus) {
      assert.deepEqual(
        domainExtractBackfillRouteFromText(sample),
        resolveMetadataLookupRoute(sample),
        `Parity mismatch for input: ${String(sample)}`,
      );
      assert.deepEqual(
        extractBackfillRouteFromText(sample),
        resolveMetadataLookupRoute(sample),
        `Re-export parity mismatch for input: ${String(sample)}`,
      );
    }
  });
});

describe('Issue #89 B2 & B4: Host dual-route AV-WIKI backfill E2E, hot-reload, isolation, and applyMediaBackfill', () => {
  it('auto-detects standard code, falls back from part suffix, enforces strict field precedence, routes lookupByText vs bare-digit lookup, isolates FC2 404, and commits AVWIKI backfill safely', async () => {
    const dir = makeTempDir('backfill-avwiki-e2e-');
    const dbPath = path.join(dir, 'media-library', 'library.sqlite3');
    try {
      const { mediaIds, tagIds } = await seedLibraryDb(dbPath);
      let avWikiEmptyId = 0;
      let avWikiPartId = 0;
      let avWikiStrictCatalogId = 0;
      const { db: seedDb } = openMediaLibraryDatabase({ dbPath });
      try {
        const now = '2026-04-01T00:00:00.000Z';
        const insertMedia = seedDb.prepare(
          `INSERT INTO media_files
             (root_id, relative_path, filename, extension, title, catalog_number, catalog_source, media_date, date_source, added_at, status, revision)
           VALUES ('nas-main', ?, ?, '.mp4', ?, ?, ?, ?, ?, ?, 'indexed', 1)`,
        );
        avWikiEmptyId = Number(
          insertMedia.run('std/ABP-576.mp4', 'ABP-576.mp4', null, null, null, null, null, now).lastInsertRowid,
        );
        avWikiPartId = Number(
          insertMedia.run(
            'std/ABP-576-1.mp4',
            'ABP-576-1.mp4',
            null,
            null,
            null,
            null,
            null,
            now,
          ).lastInsertRowid,
        );
        avWikiStrictCatalogId = Number(
          insertMedia.run(
            'std-strict/ABP-576-1.mp4',
            'ABP-576-1.mp4',
            null,
            'ABP-576',
            'manual',
            null,
            null,
            now,
          ).lastInsertRowid,
        );
        seedDb
          .prepare(`INSERT INTO media_tags (media_id, tag_id, source, confidence, created_at) VALUES (?, ?, 'manual', NULL, ?)`)
          .run(avWikiEmptyId, tagIds.existingManual, now);
      } finally {
        seedDb.close();
      }

      const seenUrls: string[] = [];
      let fc2Always404 = false;
      const fetchImpl: FetchLike = async (url) => {
        seenUrls.push(url);
        if (fc2Always404 && (url.includes('fc2cmadb') || url.includes('fc2ppvdb'))) {
          return { status: 404, ok: false, text: async () => 'Not Found' };
        }
        if (url === 'https://av-wiki.net/abp-576-1/') {
          return { status: 404, ok: false, text: async () => 'Not Found' };
        }
        if (url === 'https://av-wiki.net/abp-576/') {
          return {
            status: 200,
            ok: true,
            text: async () =>
              makeAvWikiArticleHtml({
                code: 'ABP-576',
                title: '風俗タワー 性感フルコース',
                maker: 'プレステージ',
                actresses: ['桜空もも', '新人AV女優'],
                mediaDate: '2017-03-10',
              }),
          };
        }
        if (url === 'https://av-wiki.net/ssis-999/') {
          return {
            status: 200,
            ok: true,
            text: async () =>
              makeAvWikiArticleHtml({
                code: 'SSIS-999',
                title: 'Override Standard Title',
                maker: 'エスワン',
                actresses: ['ExactActress'],
                mediaDate: '2024-05-01',
              }),
          };
        }
        return { status: 404, ok: false, text: async () => 'Not Found' };
      };

      const fetcher = new MetadataFetcher({
        fetchImpl,
        retries: 1,
        requestDelayMs: 0,
        retryDelayMs: 0,
      });

      const provider = createBackfillMetadataProvider(fetcher);
      const roPrepDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const strictPrep = prepareBackfillLookup(roPrepDb, String(avWikiStrictCatalogId));
        assert.equal(strictPrep.ready, true);
        if (strictPrep.ready) {
          assert.equal(strictPrep.route.kind, 'avwiki');
          assert.equal(strictPrep.resolvedCode, 'ABP-576');
          assert.deepEqual(strictPrep.lookupTarget, { kind: 'text', text: 'ABP-576' });
        }

        const partPrep = prepareBackfillLookup(roPrepDb, String(avWikiPartId));
        assert.equal(partPrep.ready, true);
        if (partPrep.ready) {
          assert.equal(partPrep.route.kind, 'avwiki');
          assert.equal(partPrep.resolvedCode, 'ABP-576-1');
          assert.deepEqual(partPrep.lookupTarget, { kind: 'text', text: 'ABP-576-1' });
          const directLookup = await provider.lookup(partPrep.lookupTarget);
          assert.equal(directLookup.metadata?.provider, 'AVWIKI');
        }

        // B2 spy: full FC2-PPV and AVWIKI delegate to lookupByText; bare-digit / shorthand FC2 overrides call lookup directly
        const spyCalls: Array<string> = [];
        const stubResult = { metadata: null, category: 'not_found' as const, reason: 'stub', sourceUrl: '' };
        const spyProvider = createBackfillMetadataProvider({
          lookupByText: async (text: string) => {
            spyCalls.push(`lookupByText:${text}`);
            return stubResult;
          },
          lookup: async (videoId: string) => {
            spyCalls.push(`lookup:${videoId}`);
            return stubResult;
          },
        } as unknown as MetadataFetcher);

        const autoFc2Prep = prepareBackfillLookup(roPrepDb, String(mediaIds.fc2Empty));
        assert.equal(autoFc2Prep.ready, true);
        if (autoFc2Prep.ready) {
          assert.equal(autoFc2Prep.lookupTarget.kind, 'text');
          await spyProvider.lookup(autoFc2Prep.lookupTarget);
        }

        const fullFc2OverridePrep = prepareBackfillLookup(roPrepDb, String(mediaIds.nonFc2), 'FC2-PPV-4512345');
        assert.equal(fullFc2OverridePrep.ready, true);
        if (fullFc2OverridePrep.ready) {
          assert.deepEqual(fullFc2OverridePrep.lookupTarget, { kind: 'text', text: 'FC2-PPV-4512345' });
          await spyProvider.lookup(fullFc2OverridePrep.lookupTarget);
        }

        const bareDigitOverridePrep = prepareBackfillLookup(roPrepDb, String(mediaIds.nonFc2), '4512345');
        assert.equal(bareDigitOverridePrep.ready, true);
        if (bareDigitOverridePrep.ready) {
          assert.deepEqual(bareDigitOverridePrep.lookupTarget, { kind: 'fc2_video_id', videoId: '4512345' });
          await spyProvider.lookup(bareDigitOverridePrep.lookupTarget);
        }

        const standardOverridePrep = prepareBackfillLookup(roPrepDb, String(mediaIds.nonFc2), 'ABP-576');
        assert.equal(standardOverridePrep.ready, true);
        if (standardOverridePrep.ready) {
          assert.deepEqual(standardOverridePrep.lookupTarget, { kind: 'text', text: 'ABP-576' });
          await spyProvider.lookup(standardOverridePrep.lookupTarget);
        }

        assert.deepEqual(spyCalls, [
          'lookupByText:FC2-PPV-1476760',
          'lookupByText:FC2-PPV-4512345',
          'lookup:4512345',
          'lookupByText:ABP-576',
        ]);
      } finally {
        roPrepDb.close();
      }
      seenUrls.length = 0;

      const service = new MediaLibrarySpikeService({
        baseDir: dir,
        dbPath,
        metadataFetcher: fetcher,
        autoDailyBackup: false,
        now: () => new Date('2026-04-06T10:00:00.000Z'),
      });

      const autoRes = await service.fetchBackfillMetadata({ mediaId: String(avWikiEmptyId) });
      assert.equal(autoRes.ok, true);
      assert.equal(autoRes.provider, 'AVWIKI');
      assert.equal(autoRes.sourceUrl, 'https://av-wiki.net/abp-576/');
      assert.equal(autoRes.resolvedCode, 'ABP-576');
      assert.equal(autoRes.remote?.title, '風俗タワー 性感フルコース');
      assert.equal(autoRes.remote?.writer, 'プレステージ');
      assert.equal(autoRes.remote?.mediaDate, '2017-03-10');
      assert.deepEqual(autoRes.remote?.actresses, ['桜空もも', '新人AV女優']);
      assert.deepEqual(autoRes.suggested, {
        title: '風俗タワー 性感フルコース',
        catalogNumber: 'ABP-576',
        mediaDate: '2017-03-10',
      });
      assert.equal(autoRes.performers.autoMatched.length, 1);
      assert.equal(autoRes.performers.pending.length, 1);
      assert.equal(autoRes.performers.pending[0]?.rawName, '新人AV女優');
      assert.deepEqual(seenUrls, ['https://av-wiki.net/abp-576/']);

      const roQueueDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const queueCnt = roQueueDb
          .prepare('SELECT COUNT(*) AS cnt FROM performer_review_queue')
          .get() as { cnt: number };
        assert.equal(Number(queueCnt.cnt), 0);
      } finally {
        roQueueDb.close();
      }

      seenUrls.length = 0;
      const partFallbackRes = await service.fetchBackfillMetadata({ mediaId: String(avWikiPartId) });
      assert.equal(partFallbackRes.ok, true);
      assert.equal(partFallbackRes.provider, 'AVWIKI');
      assert.equal(partFallbackRes.resolvedCode, 'ABP-576-1');
      assert.equal(partFallbackRes.sourceUrl, 'https://av-wiki.net/abp-576/');
      assert.deepEqual(seenUrls, [
        'https://av-wiki.net/abp-576-1/',
        'https://av-wiki.net/abp-576/',
      ]);

      seenUrls.length = 0;
      const manualOverrideRes = await service.fetchBackfillMetadata({
        mediaId: String(mediaIds.nonFc2),
        catalogCodeOverride: 'SSIS-999',
      });
      assert.equal(manualOverrideRes.ok, true);
      assert.equal(manualOverrideRes.provider, 'AVWIKI');
      assert.equal(manualOverrideRes.resolvedCode, 'SSIS-999');
      assert.equal(manualOverrideRes.sourceUrl, 'https://av-wiki.net/ssis-999/');
      assert.equal(manualOverrideRes.remote?.title, 'Override Standard Title');
      assert.equal(manualOverrideRes.performers.autoMatched[0]?.tagId, tagIds.exactNameTag);
      assert.deepEqual(seenUrls, ['https://av-wiki.net/ssis-999/']);

      seenUrls.length = 0;
      const badOverrideRes = await service.fetchBackfillMetadata({
        mediaId: String(mediaIds.nonFc2),
        catalogCodeOverride: 'FC2-123',
      });
      assert.equal(badOverrideRes.ok, false);
      assert.equal(badOverrideRes.category, 'no_code');
      assert.equal(seenUrls.length, 0);

      seenUrls.length = 0;
      fc2Always404 = true;
      const fc2MissRes = await service.fetchBackfillMetadata({ mediaId: String(mediaIds.fc2Empty) });
      assert.equal(fc2MissRes.ok, false);
      assert.equal(fc2MissRes.category, 'not_found');
      assert.deepEqual(seenUrls, [
        'https://fc2cmadb.com/articles/1476760',
        'https://fc2ppvdb.com/articles/1476760',
      ]);
      assert.equal(seenUrls.some((u) => u.includes('av-wiki')), false);

      await service.initialize();
      const gateBlocked = await service.applyMediaBackfill({
        mediaId: String(avWikiEmptyId),
        expectedRevision: 1,
        provider: 'AVWIKI',
        sourceUrl: 'https://av-wiki.net/abp-576/',
        title: '風俗タワー 性感フルコース',
      });
      assert.equal(gateBlocked.ok, false);
      if (!gateBlocked.ok) assert.equal(gateBlocked.code, 'INVALID_INPUT');

      const applyRes = await service.applyMediaBackfill({
        mediaId: String(avWikiEmptyId),
        expectedRevision: 1,
        provider: 'AVWIKI',
        sourceUrl: 'https://av-wiki.net/abp-576/',
        title: '風俗タワー 性感フルコース',
        catalogNumber: 'ABP-576',
        mediaDate: '2017-03-10',
        addTagNames: ['プレステージ'],
        performerDecisions: [
          { rawName: '桜空もも', mode: 'auto', tagId: tagIds.performerAutoTag },
          {
            rawName: '新人AV女優',
            mode: 'create_performer_tag',
            newTagName: '新人AV女優',
            rememberRule: true,
            rulePolicy: 'auto',
          },
        ],
      });
      if (!applyRes.ok) assert.fail(`Expected AVWIKI apply ok, got ${applyRes.code}: ${applyRes.message}`);
      assert.equal(applyRes.revision, 2);
      assert.equal(applyRes.media.catalogNumber, 'ABP-576');
      assert.equal(applyRes.media.mediaDate, '2017-03-10');
      assert.ok(applyRes.media.tags.some((t) => t.id === tagIds.existingManual));
      assert.ok(applyRes.media.tags.some((t) => t.name === 'プレステージ'));
      assert.ok(applyRes.media.tags.some((t) => t.name === '新人AV女優'));

      const checkDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const auditRow = checkDb
          .prepare('SELECT action, payload_json, result FROM mutation_log WHERE id = ?')
          .get(applyRes.mutationId) as { action: string; payload_json: string; result: string };
        assert.equal(auditRow.action, 'media.backfill');
        assert.equal(auditRow.result, 'success');
        const payload = JSON.parse(auditRow.payload_json) as Record<string, unknown>;
        assert.equal(payload.provider, 'AVWIKI');
        assert.equal(payload.sourceUrl, 'https://av-wiki.net/abp-576/');
      } finally {
        checkDb.close();
      }

      const degradedService = new MediaLibrarySpikeService({
        baseDir: dir,
        dbPath,
        metadataFetcher: fetcher,
        supportedMaxVersion: 1,
        autoDailyBackup: false,
      });
      await degradedService.initialize();
      const degradedApply = await degradedService.applyMediaBackfill({
        mediaId: String(avWikiEmptyId),
        expectedRevision: 2,
        provider: 'AVWIKI',
        sourceUrl: 'https://av-wiki.net/abp-576/',
      });
      assert.equal(degradedApply.ok, false);
      if (!degradedApply.ok) assert.equal(degradedApply.code, 'READ_ONLY_DEGRADED');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honors volatile configuredAvWikiBaseUrl hot-reload across consecutive fetchBackfillMetadata calls', async () => {
    const dir = makeTempDir('backfill-avwiki-hotreload-');
    const dbPath = path.join(dir, 'media-library', 'library.sqlite3');
    const originalFetch = globalThis.fetch;
    try {
      const { mediaIds } = await seedLibraryDb(dbPath);
      const seenUrls: string[] = [];
      let activeAvWikiBaseUrl = 'https://mirror-one.av-wiki.local/';

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(url);
        return {
          status: 200,
          ok: true,
          text: async () =>
            makeAvWikiArticleHtml({
              code: 'ABP-576',
              title: 'Hot Reload Title',
              maker: 'プレステージ',
              actresses: ['桜空もも'],
              mediaDate: '2017-03-10',
            }),
        } as unknown as Response;
      }) as typeof fetch;

      const service = new MediaLibrarySpikeService({
        baseDir: dir,
        dbPath,
        configuredAvWikiBaseUrl: () => activeAvWikiBaseUrl,
        autoDailyBackup: false,
      });

      const first = await service.fetchBackfillMetadata({
        mediaId: String(mediaIds.nonFc2),
        catalogCodeOverride: 'ABP-576',
      });
      assert.equal(first.ok, true);
      assert.equal(first.provider, 'AVWIKI');
      assert.equal(first.sourceUrl, 'https://mirror-one.av-wiki.local/abp-576/');

      activeAvWikiBaseUrl = 'https://mirror-two.av-wiki.local/';
      const second = await service.fetchBackfillMetadata({
        mediaId: String(mediaIds.nonFc2),
        catalogCodeOverride: 'ABP-576',
      });
      assert.equal(second.ok, true);
      assert.equal(second.provider, 'AVWIKI');
      assert.equal(second.sourceUrl, 'https://mirror-two.av-wiki.local/abp-576/');

      assert.deepEqual(seenUrls, [
        'https://mirror-one.av-wiki.local/abp-576/',
        'https://mirror-two.av-wiki.local/abp-576/',
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Issue #96 B3: falls back from trailing-letter slugs to base slug while preserving OLM-344E in resolvedCode and suggested.catalogNumber', async () => {
    const dir = makeTempDir('backfill-trailing-letter-');
    const dbPath = path.join(dir, 'media-library', 'library.sqlite3');
    try {
      await seedLibraryDb(dbPath);
      let olmLetterId = 0;
      let olmLetterPartWithCatalogId = 0;
      let olmLetterPartNoCatalogId = 0;
      const { db: seedDb } = openMediaLibraryDatabase({ dbPath });
      try {
        const now = '2026-04-01T00:00:00.000Z';
        const insertMedia = seedDb.prepare(
          `INSERT INTO media_files
             (root_id, relative_path, filename, extension, title, catalog_number, catalog_source, media_date, date_source, added_at, status, revision)
           VALUES ('nas-main', ?, ?, '.mp4', ?, ?, ?, ?, ?, ?, 'indexed', 1)`,
        );
        olmLetterId = Number(
          insertMedia.run('std/OLM-344E.mp4', 'OLM-344E.mp4', null, null, null, null, null, now).lastInsertRowid,
        );
        olmLetterPartWithCatalogId = Number(
          insertMedia.run('std/OLM-344E-1.mp4', 'OLM-344E-1.mp4', null, 'OLM-344E', 'filename', null, null, now)
            .lastInsertRowid,
        );
        olmLetterPartNoCatalogId = Number(
          insertMedia.run('std-part/OLM-344E-1.mp4', 'OLM-344E-1.mp4', null, null, null, null, null, now)
            .lastInsertRowid,
        );
      } finally {
        seedDb.close();
      }

      const seenUrls: string[] = [];
      const fetcher = new MetadataFetcher({
        retries: 1,
        requestDelayMs: 0,
        retryDelayMs: 0,
        fetchImpl: async (url) => {
          seenUrls.push(url);
          if (url === 'https://av-wiki.net/olm-344/') {
            return {
              status: 200,
              ok: true,
              text: async () =>
                makeAvWikiArticleHtml({
                  code: 'OLM-344',
                  title: 'OLM Base Entry Title',
                  maker: 'OLM Maker',
                  actresses: ['桜空もも'],
                  mediaDate: '2024-07-01',
                }),
            };
          }
          return { status: 404, ok: false, text: async () => 'Not Found' };
        },
      });

      const service = new MediaLibrarySpikeService({
        baseDir: dir,
        dbPath,
        metadataFetcher: fetcher,
        autoDailyBackup: false,
      });

      const resLetter = await service.fetchBackfillMetadata({ mediaId: String(olmLetterId) });
      assert.equal(resLetter.ok, true);
      assert.equal(resLetter.provider, 'AVWIKI');
      assert.equal(resLetter.sourceUrl, 'https://av-wiki.net/olm-344/');
      assert.equal(resLetter.resolvedCode, 'OLM-344E');
      assert.equal(resLetter.suggested?.catalogNumber, 'OLM-344E');
      assert.deepEqual(seenUrls, [
        'https://av-wiki.net/olm-344e/',
        'https://av-wiki.net/olm-344/',
      ]);

      seenUrls.length = 0;
      const resPartWithCatalog = await service.fetchBackfillMetadata({
        mediaId: String(olmLetterPartWithCatalogId),
      });
      assert.equal(resPartWithCatalog.ok, true);
      assert.equal(resPartWithCatalog.provider, 'AVWIKI');
      assert.equal(resPartWithCatalog.sourceUrl, 'https://av-wiki.net/olm-344/');
      assert.equal(resPartWithCatalog.resolvedCode, 'OLM-344E');
      assert.equal(resPartWithCatalog.suggested?.catalogNumber, 'OLM-344E');
      assert.deepEqual(seenUrls, [
        'https://av-wiki.net/olm-344e/',
        'https://av-wiki.net/olm-344/',
      ]);

      seenUrls.length = 0;
      const resPartNoCatalog = await service.fetchBackfillMetadata({
        mediaId: String(olmLetterPartNoCatalogId),
      });
      assert.equal(resPartNoCatalog.ok, true);
      assert.equal(resPartNoCatalog.provider, 'AVWIKI');
      assert.equal(resPartNoCatalog.sourceUrl, 'https://av-wiki.net/olm-344/');
      assert.equal(resPartNoCatalog.resolvedCode, 'OLM-344E-1');
      assert.equal(resPartNoCatalog.suggested?.catalogNumber, 'OLM-344E-1');
      assert.deepEqual(seenUrls, [
        'https://av-wiki.net/olm-344e-1/',
        'https://av-wiki.net/olm-344e/',
        'https://av-wiki.net/olm-344/',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Issue #148 B2: human-confirmed performer decisions in applyMediaBackfill promote existing performer-rule associations to manual', async () => {
    const dir = makeTempDir('dsh-backfill-promote-');
    const dbPath = path.join(dir, 'library.sqlite3');
    try {
      const { mediaIds, tagIds } = await seedLibraryDb(dbPath);
      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        // Seed a performer tag currently attached as `performer-rule` (confidence 1.0)
        const now = '2026-12-01T00:00:00.000Z';
        const p2Id = Number(
          db
            .prepare(
              `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at, revision)
               VALUES ('PromotablePerformer', 'promotableperformer', 'performer', ?, ?, 1)`,
            )
            .run(now, now).lastInsertRowid,
        );
        db.prepare(
          `INSERT INTO media_tags (media_id, tag_id, source, confidence, created_at)
           VALUES (?, ?, 'performer-rule', 1.0, ?)`,
        ).run(mediaIds.fc2PrePopulated, p2Id, now);

        const beforeRow1 = db
          .prepare('SELECT created_at FROM media_tags WHERE media_id = ? AND tag_id = ?')
          .get(mediaIds.fc2PrePopulated, tagIds.existingPerformerRule) as { created_at: string };

        const res = applyMediaBackfill(db, {
          mediaId: String(mediaIds.fc2PrePopulated),
          expectedRevision: 1,
          performerDecisions: [
            {
              rawName: 'AliasBindExisting',
              mode: 'bind_existing',
              tagId: tagIds.existingPerformerRule,
            },
            {
              rawName: 'AliasCreateExisting',
              mode: 'create_performer_tag',
              newTagName: 'PromotablePerformer',
            },
          ],
        });
        assert.equal(res.ok, true);
        if (!res.ok) return;
        assert.equal(res.revision, 2);

        const row1 = db
          .prepare('SELECT source, confidence, created_at FROM media_tags WHERE media_id = ? AND tag_id = ?')
          .get(mediaIds.fc2PrePopulated, tagIds.existingPerformerRule) as {
          source: string;
          confidence: number | null;
          created_at: string;
        };
        assert.equal(row1.source, 'manual');
        assert.equal(row1.confidence, null);
        assert.equal(row1.created_at, beforeRow1.created_at);

        const row2 = db
          .prepare('SELECT source, confidence, created_at FROM media_tags WHERE media_id = ? AND tag_id = ?')
          .get(mediaIds.fc2PrePopulated, p2Id) as {
          source: string;
          confidence: number | null;
          created_at: string;
        };
        assert.equal(row2.source, 'manual');
        assert.equal(row2.confidence, null);
        assert.equal(row2.created_at, now);

        // Shared extractWriterTagKinds helper (Issue #150 B3)
        assert.deepEqual(extractWriterTagKinds('FC2CMADB', ' SellerA '), { sellera: 'seller' });
        assert.deepEqual(extractWriterTagKinds('AVWIKI', 'StudioOne'), { studioone: 'studio' });
        assert.deepEqual(extractWriterTagKinds('FC2CMADB', 'SellerA', {
          defaultTagsBySite: { fc2: [], avwiki: [] },
          blacklistNormalized: new Set(['sellera']),
        }), {});
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
