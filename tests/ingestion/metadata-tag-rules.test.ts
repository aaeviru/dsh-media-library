import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  applyMediaBackfill,
  buildBackfillDraftFromMetadata,
} from '../../src/backfill/index.ts';
import { migrateDatabase, openMediaLibraryDatabase } from '../../src/db/schema.ts';
import {
  applyMetadataTagRules,
  buildMetadataTagRules,
  isTagBlacklisted,
  MAX_TAG_RULE_ENTRY_LENGTH,
  normalizeTagRuleKey,
  parseTagListConfig,
  PROVIDER_TO_SOURCE_SITE,
  resolveMetadataSourceSite,
} from '../../src/domain/metadata-tag-rules.ts';
import {
  defaultIngestionFileOps,
  ensureManifestForStagingFile,
  fetchMetadataForManifest,
  MetadataFetcher,
  reviewIngestionManifest,
  type ProviderLookupResult,
} from '../../src/ingestion/index.ts';
import { MediaLibrarySpikeService } from '../../src/spike-service.ts';
import type { MediaRootConfig } from '../../src/types.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCmadbHtml(opts: {
  videoId: string;
  title: string;
  writer?: string;
  releaseDate?: string;
  tags?: string[];
  actresses?: string[];
}): string {
  const payload = {
    component: 'Articles/Show',
    version: 'v-tag-rules-1',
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
  return `<!doctype html><html><body><script data-page="app" type="application/json">${JSON.stringify(payload)}</script></body></html>`;
}

function makeAvWikiHtml(opts: {
  code: string;
  title: string;
  maker?: string;
  date?: string;
  actresses?: string[];
  tags?: string[];
}): string {
  const actressLinks = (opts.actresses ?? [])
    .map((name, i) => `<a href="https://av-wiki.net/av-actress/a-${i}/">${name}</a>`)
    .join('');
  const tagLinks = (opts.tags ?? [])
    .map((tag, i) => `<a rel="tag" href="https://av-wiki.net/tag/t-${i}/">${tag}</a>`)
    .join('');
  return `<!doctype html>
<html>
  <head><title>${opts.code}：${opts.title}に出てるAV女優名まとめ | AV-WIKI</title></head>
  <body>
    <article>
      <dl class="dltable">
        ${opts.actresses?.length ? `<dt>AV女優名</dt><dd>${actressLinks}</dd>` : ''}
        ${opts.maker ? `<dt>メーカー</dt><dd><a href="https://av-wiki.net/maker/m/">${opts.maker}</a></dd>` : ''}
        <dt>メーカー品番</dt><dd>${opts.code}</dd>
        ${opts.date ? `<dt>配信開始日</dt><dd>${opts.date}</dd>` : ''}
      </dl>
      ${opts.tags?.length ? `<div class="post-tags">${tagLinks}</div>` : ''}
    </article>
  </body>
</html>`;
}

describe('Pure Metadata Tag Rules Domain Module (Issue #132 B1)', () => {
  it('parses comma/CJK/semicolon/newline lists, strips control chars, collapses whitespace, and preserves first display spelling', () => {
    assert.deepEqual(parseTagListConfig(undefined), []);
    assert.deepEqual(parseTagListConfig(null), []);
    assert.deepEqual(parseTagListConfig('   , ， 、 ; ； \r\n\t  '), []);

    const parsed = parseTagListConfig(
      ' ＦＣ２ , fc2，Uncensored、\u0007Full\u3000HD\tVideo;FULL hd video；\r\n  単体作品 \n 単体作品 ',
    );
    assert.deepEqual(parsed, ['ＦＣ２', 'Uncensored', 'Full HD Video', '単体作品']);
    assert.equal(MAX_TAG_RULE_ENTRY_LENGTH, 200);
    assert.equal(normalizeTagRuleKey('  ＦＣ２\u3000PPV '), 'fc2 ppv');
  });

  it('resolves provider names to source sites safely without prototype hits', () => {
    assert.equal(PROVIDER_TO_SOURCE_SITE.fc2cmadb, 'fc2');
    assert.equal(PROVIDER_TO_SOURCE_SITE.fc2ppvdb, 'fc2');
    assert.equal(PROVIDER_TO_SOURCE_SITE.avwiki, 'avwiki');

    assert.equal(resolveMetadataSourceSite('fc2cmadb'), 'fc2');
    assert.equal(resolveMetadataSourceSite(' FC2PPVDB '), 'fc2');
    assert.equal(resolveMetadataSourceSite('avwiki'), 'avwiki');
    assert.equal(resolveMetadataSourceSite('AVWIKI'), 'avwiki');
    assert.equal(resolveMetadataSourceSite('unknown'), null);
    assert.equal(resolveMetadataSourceSite('toString'), null);
    assert.equal(resolveMetadataSourceSite('constructor'), null);
    assert.equal(resolveMetadataSourceSite(''), null);
    assert.equal(resolveMetadataSourceSite(null), null);
    assert.equal(resolveMetadataSourceSite(undefined), null);
  });

  it('filters blacklist with NFKC + case-insensitive exact match only (no substring false-positives) and never blocks site defaults', () => {
    const rules = buildMetadataTagRules({
      fc2DefaultTags: 'FC2, Uncensored, ＨＤ',
      avWikiDefaultTags: 'AV-Wiki, Commercial',
      metadataTagBlacklist: 'HD, 単体, Spam　Tag',
    });

    assert.equal(isTagBlacklisted('ｈｄ', rules), true);
    assert.equal(isTagBlacklisted('HD', rules), true);
    assert.equal(isTagBlacklisted('FullHD', rules), false);
    assert.equal(isTagBlacklisted('4K HD', rules), false);
    assert.equal(isTagBlacklisted('単体作品', rules), false);
    assert.equal(isTagBlacklisted('spam tag', rules), true);

    const fc2Applied = applyMetadataTagRules(
      ['ｈｄ', 'FullHD', '単体作品', 'spam tag', 'fc2', 'CreatorA'],
      'fc2cmadb',
      rules,
    );
    assert.deepEqual(fc2Applied.filteredRemoteTags, ['FullHD', '単体作品', 'fc2', 'CreatorA']);
    assert.equal(fc2Applied.filteredCount, 2);
    // 'FC2' dedupes against retained 'fc2'; 'ＨＤ' is a site default so blacklist NEVER blocks it!
    assert.deepEqual(fc2Applied.defaultTags, ['Uncensored', 'ＨＤ']);
    assert.deepEqual(fc2Applied.effectiveTags, ['FullHD', '単体作品', 'fc2', 'CreatorA', 'Uncensored', 'ＨＤ']);

    const avWikiApplied = applyMetadataTagRules(['単体', '単体作品', 'Prestige'], 'avwiki', rules);
    assert.deepEqual(avWikiApplied.filteredRemoteTags, ['単体作品', 'Prestige']);
    assert.equal(avWikiApplied.filteredCount, 1);
    assert.deepEqual(avWikiApplied.defaultTags, ['AV-Wiki', 'Commercial']);
    assert.deepEqual(avWikiApplied.effectiveTags, ['単体作品', 'Prestige', 'AV-Wiki', 'Commercial']);

    // Unknown provider receives blacklist filtering but no site defaults.
    const unknownApplied = applyMetadataTagRules(['HD', 'KeepMe'], 'other', rules);
    assert.deepEqual(unknownApplied.filteredRemoteTags, ['KeepMe']);
    assert.deepEqual(unknownApplied.defaultTags, []);
    assert.deepEqual(unknownApplied.effectiveTags, ['KeepMe']);
    assert.equal(unknownApplied.filteredCount, 1);
  });

  it('acts as an exact no-op when rules are undefined or empty', () => {
    const input = ['Alpha', 'Beta', 'Gamma'];
    const noRules = applyMetadataTagRules(input, 'fc2cmadb', undefined);
    assert.deepEqual(noRules, {
      filteredRemoteTags: ['Alpha', 'Beta', 'Gamma'],
      defaultTags: [],
      effectiveTags: ['Alpha', 'Beta', 'Gamma'],
      filteredCount: 0,
    });

    const emptyRules = buildMetadataTagRules({
      fc2DefaultTags: '  ',
      avWikiDefaultTags: '',
      metadataTagBlacklist: '',
    });
    const withEmpty = applyMetadataTagRules(input, 'avwiki', emptyRules);
    assert.deepEqual(withEmpty, noRules);
  });
});

describe('Ingestion Metadata Tag Rules Integration (Issue #132 B3)', () => {
  it('filters raw and alias-canonical blacklisted tags, injects FC2/AV-Wiki defaults, preserves manual manifest tags, and allows manual review overrides', async () => {
    const tempDir = makeTempDir('dsh-tag-rules-ingestion-');
    const stagingDir = path.join(tempDir, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    const fc2File = path.join(stagingDir, 'FC2-PPV-4123456.mp4');
    const avFile = path.join(stagingDir, 'ABP-576.mp4');
    fs.writeFileSync(fc2File, 'fc2-video');
    fs.writeFileSync(avFile, 'av-video');

    const dbPath = path.join(tempDir, 'library.sqlite3');
    const { db } = openMediaLibraryDatabase({ dbPath });
    try {
      await migrateDatabase(db);
      const nowIso = '2026-06-01T00:00:00.000Z';
      const now = () => new Date(nowIso);
      const roots: MediaRootConfig[] = [
        { rootId: 'nas-main', label: 'NAS', canonicalUncRoot: '//NAS/Media', enabled: true },
      ];

      // Seed DB tags:
      // - BlacklistedCanonical with alias 'AliasToBlacklisted'
      // - FC2 Existing Tag with alias 'FC2-Alias'
      // - AVWiki Existing Tag
      // - PreExistingBlacklisted (already on manifest before fetch)
      const insertTag = db.prepare(
        `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const blacklistedCanonicalId = Number(
        insertTag.run('BlacklistedCanonical', 'blacklistedcanonical', 'custom', nowIso, nowIso).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO tag_aliases (tag_id, alias, normalized_alias)
         VALUES (?, ?, ?)`,
      ).run(blacklistedCanonicalId, 'AliasToBlacklisted', 'aliastoblacklisted');

      const fc2ExistingId = Number(
        insertTag.run('FC2 Vault', 'fc2 vault', 'custom', nowIso, nowIso).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO tag_aliases (tag_id, alias, normalized_alias)
         VALUES (?, ?, ?)`,
      ).run(fc2ExistingId, 'FC2-Alias', 'fc2-alias');

      const avExistingId = Number(
        insertTag.run('Commercial', 'commercial', 'custom', nowIso, nowIso).lastInsertRowid,
      );
      const preExistingId = Number(
        insertTag.run('NoiseRaw', 'noiseraw', 'custom', nowIso, nowIso).lastInsertRowid,
      );

      const fc2Manifest = await ensureManifestForStagingFile(db, {
        relativePath: 'FC2-PPV-4123456.mp4',
        stagingDir,
        targetRootId: 'nas-main',
        targetSubdir: 'ingested',
        roots,
        fileOps: defaultIngestionFileOps,
        now,
      });
      // Simulate pre-existing manual tag on manifest that matches the blacklist.
      db.prepare('UPDATE ingestion_manifests SET tags_json = ? WHERE id = ?').run(
        JSON.stringify([{ tagId: preExistingId, name: 'NoiseRaw', kind: 'custom' }]),
        fc2Manifest.id,
      );

      const avManifest = await ensureManifestForStagingFile(db, {
        relativePath: 'ABP-576.mp4',
        stagingDir,
        targetRootId: 'nas-main',
        targetSubdir: 'ingested',
        roots,
        fileOps: defaultIngestionFileOps,
        now,
      });

      const rules = buildMetadataTagRules({
        fc2DefaultTags: 'FC2-Alias, FC2 New Default, NoiseRawDefault',
        avWikiDefaultTags: 'Commercial, AV-Wiki Fresh',
        metadataTagBlacklist: 'ＮｏｉｓｅＲａｗ, BlacklistedCanonical, NoiseRawDefault, ノイズタグ1',
      });

      const fetcher = new MetadataFetcher({
        retries: 1,
        retryDelayMs: 0,
        requestDelayMs: 0,
        fetchImpl: async (url) => {
          if (url.includes('4123456')) {
            return {
              status: 200,
              ok: true,
              text: async () =>
                makeCmadbHtml({
                  videoId: '4123456',
                  title: 'FC2 Sample',
                  writer: 'SellerAlpha',
                  releaseDate: '2026-05-01',
                  tags: ['NoiseRaw', 'AliasToBlacklisted', 'KeepTag', 'ActressOne'],
                  actresses: ['ActressOne'],
                }),
            };
          }
          return {
            status: 200,
            ok: true,
            text: async () =>
              makeAvWikiHtml({
                code: 'ABP-576',
                title: 'AV Sample',
                maker: 'Prestige',
                date: '2026-05-02',
                actresses: ['凰かなめ'],
                tags: ['ノイズタグ1', 'AliasToBlacklisted'],
              }),
          };
        },
      });

      const fc2Res = await fetchMetadataForManifest(db, fc2Manifest.id, fetcher, now, rules);
      assert.equal(fc2Res.ok, true);
      assert.ok(fc2Res.manifest);
      // candidateTags carries effectiveTags (raw blacklisted 'NoiseRaw' removed; FC2 defaults appended).
      assert.equal(fc2Res.candidateTags.includes('NoiseRaw'), false);
      assert.equal(fc2Res.candidateTags.includes('KeepTag'), true);
      assert.equal(fc2Res.candidateTags.includes('FC2-Alias'), true);
      assert.equal(fc2Res.candidateTags.includes('FC2 New Default'), true);
      assert.equal(fc2Res.candidateTags.includes('NoiseRawDefault'), true);

      const fc2Tags = fc2Res.manifest.tags;
      const fc2TagNames = fc2Tags.map((t) => t.name);
      // Pre-existing manual tag 'NoiseRaw' stayed intact!
      assert.equal(fc2TagNames.includes('NoiseRaw'), true);
      // Alias-resolved blacklisted canonical tag was filtered!
      assert.equal(fc2TagNames.includes('BlacklistedCanonical'), false);
      assert.equal(fc2TagNames.includes('AliasToBlacklisted'), false);
      // Valid remote tag + structured seller writer retained.
      assert.equal(fc2TagNames.includes('KeepTag'), true);
      const sellerTag = fc2Tags.find((t) => t.name === 'SellerAlpha');
      assert.equal(sellerTag?.kind, 'seller');
      // Actress tag stayed out of normal tags.
      assert.equal(fc2TagNames.includes('ActressOne'), false);
      // Site defaults resolved: existing alias -> 'FC2 Vault' with tagId, brand-new defaults queued, and default in blacklist NOT blocked!
      const boundFc2Default = fc2Tags.find((t) => t.tagId === fc2ExistingId);
      assert.equal(boundFc2Default?.name, 'FC2 Vault');
      assert.equal(fc2TagNames.includes('FC2 New Default'), true);
      assert.equal(fc2TagNames.includes('NoiseRawDefault'), true);
      // AV-Wiki defaults must NOT leak into FC2 manifest.
      assert.equal(fc2TagNames.includes('AV-Wiki Fresh'), false);

      // AV-Wiki fetch
      const avRes = await fetchMetadataForManifest(db, avManifest.id, fetcher, now, rules);
      assert.equal(avRes.ok, true);
      assert.ok(avRes.manifest);
      const avTagNames = avRes.manifest.tags.map((t) => t.name);
      assert.equal(avTagNames.includes('ノイズタグ1'), false);
      assert.equal(avTagNames.includes('BlacklistedCanonical'), false);
      assert.equal(avTagNames.includes('Commercial'), true);
      assert.equal(avRes.manifest.tags.find((t) => t.tagId === avExistingId)?.name, 'Commercial');
      assert.equal(avTagNames.includes('AV-Wiki Fresh'), true);
      const studioTag = avRes.manifest.tags.find((t) => t.name === 'Prestige');
      assert.equal(studioTag?.kind, 'studio');
      assert.equal(avTagNames.includes('FC2 New Default'), false);

      // reviewIngestionManifest must NEVER block manually entered blacklisted tags.
      const manualReview = reviewIngestionManifest(
        db,
        {
          manifestId: avManifest.id,
          decision: 'approved',
          tagIds: [blacklistedCanonicalId],
          newTagNames: ['ノイズタグ1', 'AV-Wiki Fresh'],
        },
        now,
      );
      assert.equal(manualReview.ok, true);
      assert.ok(manualReview.manifest);
      const reviewedNames = manualReview.manifest.tags.map((t) => t.name);
      assert.equal(reviewedNames.includes('BlacklistedCanonical'), true);
      assert.equal(reviewedNames.includes('ノイズタグ1'), true);
    } finally {
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Metadata Backfill Tag Rules Integration & Hot-Reload (Issue #132 B4 / B5)', () => {
  it('filters blacklisted remote tags (raw + alias-canonical), appends deduped per-site defaults, preserves raw remote provenance, and allows manual apply', async () => {
    const tempDir = makeTempDir('dsh-tag-rules-backfill-');
    const dbPath = path.join(tempDir, 'library.sqlite3');
    const { db } = openMediaLibraryDatabase({ dbPath });
    try {
      await migrateDatabase(db);
      const nowIso = '2026-06-01T00:00:00.000Z';
      db.prepare(
        `INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
         VALUES ('nas-main', 'Primary NAS', '//NAS/Media', 1, ?)`,
      ).run(nowIso);

      const insertTag = db.prepare(
        `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const alreadyOnMediaTagId = Number(
        insertTag.run('FC2 Already', 'fc2 already', 'custom', nowIso, nowIso).lastInsertRowid,
      );
      const aliasedDefaultId = Number(
        insertTag.run('FC2 Canonical', 'fc2 canonical', 'custom', nowIso, nowIso).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO tag_aliases (tag_id, alias, normalized_alias)
         VALUES (?, ?, ?)`,
      ).run(aliasedDefaultId, 'FC2Short', 'fc2short');

      const blacklistedCanonicalId = Number(
        insertTag.run('BlockedTarget', 'blockedtarget', 'custom', nowIso, nowIso).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO tag_aliases (tag_id, alias, normalized_alias)
         VALUES (?, ?, ?)`,
      ).run(blacklistedCanonicalId, 'BlockedAlias', 'blockedalias');

      const insertMedia = db.prepare(
        `INSERT INTO media_files (
          root_id, relative_path, filename, extension, title, catalog_number,
          added_at, status, revision
        ) VALUES ('nas-main', ?, ?, '.mp4', NULL, ?, ?, 'indexed', 1)`,
      );
      const fc2MediaId = String(
        insertMedia.run('fc2/FC2-PPV-7777777.mp4', 'FC2-PPV-7777777.mp4', 'FC2-PPV-7777777', nowIso)
          .lastInsertRowid,
      );
      const avMediaId = String(
        insertMedia.run('av/ABP-999.mp4', 'ABP-999.mp4', 'ABP-999', nowIso).lastInsertRowid,
      );

      // Attach 'FC2 Already' to fc2MediaId so default dedup against existing media tags is verified.
      db.prepare(
        `INSERT INTO media_tags (media_id, tag_id, source, confidence, created_at)
         VALUES (?, ?, 'manual', NULL, ?)`,
      ).run(Number(fc2MediaId), alreadyOnMediaTagId, nowIso);

      const fc2Lookup: ProviderLookupResult = {
        metadata: {
          provider: 'FC2CMADB',
          sourceUrl: 'https://fc2cmadb.com/articles/7777777',
          videoId: '7777777',
          title: 'Backfill FC2 Title',
          writer: 'SpamSeller',
          actresses: [],
          mediaDate: '2026-05-10',
          candidateTags: ['SpamSeller', 'HD', 'BlockedAlias', 'GoodTag'],
        },
        category: 'ok',
        reason: '',
        sourceUrl: 'https://fc2cmadb.com/articles/7777777',
      };

      const avLookup: ProviderLookupResult = {
        metadata: {
          provider: 'AVWIKI',
          sourceUrl: 'https://av-wiki.net/abp-999/',
          videoId: 'ABP-999',
          title: 'Backfill AV Title',
          writer: 'IdeaPocket',
          actresses: [],
          mediaDate: '2026-05-11',
          candidateTags: ['IdeaPocket', 'HD', 'BlockedAlias'],
        },
        category: 'ok',
        reason: '',
        sourceUrl: 'https://av-wiki.net/abp-999/',
      };

      // Baseline with empty rules matches undefined rules.
      const baselineUndef = buildBackfillDraftFromMetadata(db, fc2MediaId, fc2Lookup, 'FC2-PPV-7777777', 1);
      const baselineEmpty = buildBackfillDraftFromMetadata(
        db,
        fc2MediaId,
        fc2Lookup,
        'FC2-PPV-7777777',
        1,
        buildMetadataTagRules({}),
      );
      assert.deepEqual(baselineEmpty.candidateTagPreviews, baselineUndef.candidateTagPreviews);
      assert.deepEqual(
        baselineUndef.candidateTagPreviews.map((p) => p.rawName),
        ['SpamSeller', 'HD', 'BlockedAlias', 'GoodTag'],
      );

      // With rules configured:
      const rules = buildMetadataTagRules({
        fc2DefaultTags: 'FC2 Already, FC2Short, BrandNewFc2Default, ＨＤ',
        avWikiDefaultTags: 'AVWikiDefault',
        metadataTagBlacklist: 'ｈｄ, BlockedTarget, SpamSeller',
      });

      const fc2Draft = buildBackfillDraftFromMetadata(db, fc2MediaId, fc2Lookup, 'FC2-PPV-7777777', 1, rules);
      assert.equal(fc2Draft.ok, true);
      // remote.candidateTags keeps raw remote provenance untouched.
      assert.deepEqual(fc2Draft.remote?.candidateTags, ['SpamSeller', 'HD', 'BlockedAlias', 'GoodTag']);
      // candidateTagPreviews carries filtered remote tags + deduped site defaults (including 'ＨＤ' default despite blacklist!).
      const fc2PreviewNames = fc2Draft.candidateTagPreviews.map((p) => p.rawName);
      assert.deepEqual(fc2PreviewNames, ['GoodTag', 'FC2Short', 'BrandNewFc2Default', 'ＨＤ']);
      const aliasedPreview = fc2Draft.candidateTagPreviews.find((p) => p.rawName === 'FC2Short');
      assert.equal(aliasedPreview?.matchedTagId, aliasedDefaultId);
      assert.equal(aliasedPreview?.matchedTagName, 'FC2 Canonical');
      assert.equal(aliasedPreview?.matchedVia, 'alias');

      // AV-Wiki draft keeps non-blacklisted studio writerKind and appends AV-Wiki default only.
      const avDraft = buildBackfillDraftFromMetadata(db, avMediaId, avLookup, 'ABP-999', 1, rules);
      assert.equal(avDraft.ok, true);
      assert.deepEqual(
        avDraft.candidateTagPreviews.map((p) => p.rawName),
        ['IdeaPocket', 'AVWikiDefault'],
      );
      assert.equal(avDraft.candidateTagPreviews.find((p) => p.rawName === 'IdeaPocket')?.kind, 'studio');

      // applyMediaBackfill still permits manually adding blacklisted tags (both by ID and by name).
      const applyRes = applyMediaBackfill(db, {
        mediaId: fc2MediaId,
        expectedRevision: 1,
        addTagIds: [blacklistedCanonicalId],
        addTagNames: ['HD', 'BrandNewFc2Default'],
      });
      assert.equal(applyRes.ok, true);
      if (applyRes.ok) {
        const finalNames = applyRes.media.tags.map((t) => t.name);
        assert.equal(finalNames.includes('BlockedTarget'), true);
        assert.equal(finalNames.includes('HD'), true);
        assert.equal(finalNames.includes('BrandNewFc2Default'), true);
      }
    } finally {
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('hot-reloads tag rules via MediaLibrarySpikeService without recreating the service', async () => {
    const tempDir = makeTempDir('dsh-tag-rules-hotreload-');
    try {
      let fc2Defaults = 'FC2-V1';
      let avDefaults = '';
      let blacklist = 'DropMe';

      const fetcher = new MetadataFetcher({
        retries: 1,
        retryDelayMs: 0,
        requestDelayMs: 0,
        fetchImpl: async () => ({
          status: 200,
          ok: true,
          text: async () =>
            makeCmadbHtml({
              videoId: '8888888',
              title: 'Hot Reload Video',
              writer: 'SellerHot',
              releaseDate: '2026-05-12',
              tags: ['DropMe', 'KeepHot'],
            }),
        }),
      });

      const service = new MediaLibrarySpikeService({
        baseDir: tempDir,
        metadataFetcher: fetcher,
        configuredFc2DefaultTags: () => fc2Defaults,
        configuredAvWikiDefaultTags: () => avDefaults,
        configuredMetadataTagBlacklist: () => blacklist,
      });
      await service.initialize();

      const dbPath = path.join(tempDir, 'media-library', 'library.sqlite3');
      const db = new DatabaseSync(dbPath);
      let mediaId = '';
      try {
        const nowIso = '2026-06-01T00:00:00.000Z';
        db.prepare(
          `INSERT OR IGNORE INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
           VALUES ('nas-main', 'NAS', '//NAS/Media', 1, ?)`,
        ).run(nowIso);
        mediaId = String(
          db
            .prepare(
              `INSERT INTO media_files (
                root_id, relative_path, filename, extension, title, catalog_number,
                added_at, status, revision
              ) VALUES ('nas-main', 'FC2-PPV-8888888.mp4', 'FC2-PPV-8888888.mp4', '.mp4', NULL, 'FC2-PPV-8888888', ?, 'indexed', 1)`,
            )
            .run(nowIso).lastInsertRowid,
        );
      } finally {
        db.close();
      }

      const first = await service.fetchBackfillMetadata({ mediaId });
      assert.equal(first.ok, true);
      assert.deepEqual(
        first.candidateTagPreviews.map((p) => p.rawName),
        ['SellerHot', 'KeepHot', 'FC2-V1'],
      );

      // Update volatile getters in-place and refetch on the same service instance.
      fc2Defaults = 'FC2-V2, ExtraTag';
      blacklist = 'SellerHot';

      const second = await service.fetchBackfillMetadata({ mediaId });
      assert.equal(second.ok, true);
      assert.deepEqual(
        second.candidateTagPreviews.map((p) => p.rawName),
        ['DropMe', 'KeepHot', 'FC2-V2', 'ExtraTag'],
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
