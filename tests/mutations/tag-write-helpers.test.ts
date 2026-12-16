import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { applyMediaBackfill } from '../../src/backfill/index.ts';
import { commitIngestionManifest, defaultIngestionFileOps, type IngestionFileOps } from '../../src/ingestion/index.ts';
import {
  archiveTag,
  findActiveTagByNameOrAlias,
  resolveOrCreateCustomTag,
  resolveOrCreatePerformerTag,
  runMutation,
  upsertPerformerAliasRow,
} from '../../src/mutations/index.ts';
import { resolvePerformerReview, upsertPerformerAlias } from '../../src/performers/index.ts';
import { openSeededDb, tagRow } from './helpers.ts';

function seedManifestRow(
  db: Awaited<ReturnType<typeof openSeededDb>>['db'],
  opts: {
    sourceId: string;
    tempPath: string;
    targetRelativePath: string;
    filename: string;
    fileSize?: number;
    tags: Array<{ tagId?: number; name: string }>;
    state?: string;
  },
): number {
  const ts = '2026-12-01T00:00:00.000Z';
  const res = db
    .prepare(
      `INSERT INTO ingestion_manifests (
         source_id, temp_path, filename, file_size, checksum_sha256,
         target_root_id, target_relative_path, state, review_decision,
         tags_json, actresses_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'nas-main', ?, ?, 'approved', ?, '[]', ?, ?)`,
    )
    .run(
      opts.sourceId,
      opts.tempPath,
      opts.filename,
      opts.fileSize ?? 1024,
      `sha-${opts.sourceId}`,
      opts.targetRelativePath,
      opts.state ?? 'reviewed',
      JSON.stringify(opts.tags),
      ts,
      ts,
    );
  return Number(res.lastInsertRowid);
}

function seedReviewRow(
  db: Awaited<ReturnType<typeof openSeededDb>>['db'],
  manifestId: number,
  rawName: string,
  normalizedName: string,
): number {
  const ts = '2026-12-01T00:00:00.000Z';
  const res = db
    .prepare(
      `INSERT INTO performer_review_queue (
         manifest_id, raw_name, normalized_name, reason, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'unknown', 'pending', ?, ?)`,
    )
    .run(manifestId, rawName, normalizedName, ts, ts);
  return Number(res.lastInsertRowid);
}

describe('Shared tag & performer_aliases write characterization pin (Issue #90)', () => {
  it('resolvePerformerReview pins create_performer_tag kind reuse, archived conflict, and note preservation vs upsertPerformerAlias', async () => {
    const s = await openSeededDb();
    const m1 = seedManifestRow(s.db, {
      sourceId: 'src-1',
      tempPath: 'a.mkv',
      targetRelativePath: '2026/12/a.mkv',
      filename: 'a.mkv',
      tags: [],
    });

    const existingCustomId = s.tag('Existing Custom');
    const archivedTagId = s.tag('Archived Actress');
    const arch = archiveTag(s.db, { tagId: archivedTagId, expectedRevision: 1 });
    assert.ok(arch.ok);

    // 1) create_performer_tag creates kind='performer' when absent
    const revCreate = seedReviewRow(s.db, m1, 'Brand New Actress', 'brand new actress');
    const createdRes = resolvePerformerReview(s.db, {
      reviewId: revCreate,
      mode: 'create_performer_tag',
      rememberRule: true,
      rulePolicy: 'auto',
    });
    assert.ok(createdRes.ok);
    assert.ok(createdRes.createdTagId !== null && createdRes.createdTagId !== undefined);
    assert.equal(createdRes.item?.resolvedTagId, createdRes.createdTagId);
    const createdTagId = createdRes.createdTagId;
    const createdRow = s.db.prepare('SELECT kind, name FROM tags WHERE id = ?').get(createdTagId) as {
      kind: string;
      name: string;
    };
    assert.equal(createdRow.kind, 'performer');
    assert.equal(createdRow.name, 'Brand New Actress');

    // 2) upsertPerformerAlias overwrites note explicitly, while resolvePerformerReview rememberRule preserves note
    const withNote = upsertPerformerAlias(s.db, {
      rawAlias: 'Brand New Actress',
      tagId: createdTagId,
      policy: 'auto',
      note: 'keep-this-note',
    });
    assert.ok(withNote.ok);

    const m2 = seedManifestRow(s.db, {
      sourceId: 'src-2',
      tempPath: 'b.mkv',
      targetRelativePath: '2026/12/b.mkv',
      filename: 'b.mkv',
      tags: [],
    });
    const revBind = seedReviewRow(s.db, m2, 'Brand New Actress', 'brand new actress');
    const bindRes = resolvePerformerReview(s.db, {
      reviewId: revBind,
      mode: 'bind_existing',
      tagId: createdTagId,
      rememberRule: true,
      rulePolicy: 'always_ask',
    });
    assert.ok(bindRes.ok);
    const aliasAfterBind = s.db
      .prepare('SELECT policy, note FROM performer_aliases WHERE normalized_name = ? AND tag_id = ?')
      .get('brand new actress', createdTagId) as { policy: string; note: string };
    assert.equal(aliasAfterBind.policy, 'always_ask');
    assert.equal(aliasAfterBind.note, 'keep-this-note');

    const overwriteNote = upsertPerformerAlias(s.db, {
      rawAlias: 'Brand New Actress',
      tagId: createdTagId,
      policy: 'auto',
      note: 'updated-note',
    });
    assert.ok(overwriteNote.ok);
    const aliasAfterUpsert = s.db
      .prepare('SELECT policy, note FROM performer_aliases WHERE normalized_name = ? AND tag_id = ?')
      .get('brand new actress', createdTagId) as { policy: string; note: string };
    assert.equal(aliasAfterUpsert.policy, 'auto');
    assert.equal(aliasAfterUpsert.note, 'updated-note');

    // 3) resolvePerformerReview create_performer_tag reuses an existing active custom tag (existing #8 behavior)
    const revCustom = seedReviewRow(s.db, m1, 'Existing Custom', 'existing custom');
    const reuseRes = resolvePerformerReview(s.db, {
      reviewId: revCustom,
      mode: 'create_performer_tag',
      rememberRule: false,
    });
    assert.ok(reuseRes.ok);
    assert.equal(reuseRes.item?.resolvedTagId, existingCustomId);
    assert.equal(reuseRes.createdTagId, null);

    // 4) resolvePerformerReview create_performer_tag rejects archived tag with TAG_NAME_CONFLICT
    const revArchived = seedReviewRow(s.db, m1, 'Archived Actress', 'archived actress');
    const archivedErr = resolvePerformerReview(s.db, {
      reviewId: revArchived,
      mode: 'create_performer_tag',
      rememberRule: false,
    });
    assert.equal(archivedErr.ok, false);
    if (!archivedErr.ok) {
      assert.equal(archivedErr.code, 'TAG_NAME_CONFLICT');
    }

    // 5) resolvePerformerReview preserves >200-character name acceptance
    const longName = 'A'.repeat(201);
    const revLong = seedReviewRow(s.db, m1, longName, longName.toLowerCase());
    const longRes = resolvePerformerReview(s.db, {
      reviewId: revLong,
      mode: 'create_performer_tag',
      rememberRule: false,
    });
    assert.ok(longRes.ok);
    assert.ok(longRes.createdTagId !== null && longRes.createdTagId !== undefined);
    assert.equal(tagRow(s.db, longRes.createdTagId).name, longName);
  });

  it('applyMediaBackfill pins custom tag resolution (direct/alias lowest id/archived/create), performer kind guard, and alias note preservation', async () => {
    const s = await openSeededDb();
    const [mediaId] = s.media(1);
    assert.ok(mediaId !== undefined);

    const directTagId = s.tag('Direct Tag');
    const lowAliasTagId = s.tag('Low Alias Owner');
    const highAliasTagId = s.tag('High Alias Owner');
    s.alias(highAliasTagId, 'Shared Alias');
    s.alias(lowAliasTagId, 'Shared Alias');

    const archivedCustomId = s.tag('Archived Custom');
    assert.ok(archiveTag(s.db, { tagId: archivedCustomId, expectedRevision: 1 }).ok);

    const existingCustomForPerformer = s.tag('Custom Not Performer');
    const existingPerformerRes = s.db
      .prepare(
        `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at, revision)
         VALUES ('Existing Perf', 'existing perf', 'performer', 'now', 'now', 1)`,
      )
      .run();
    const existingPerformerId = Number(existingPerformerRes.lastInsertRowid);

    const seedAlias = upsertPerformerAlias(s.db, {
      rawAlias: 'Existing Perf',
      tagId: existingPerformerId,
      policy: 'always_ask',
      note: 'preserved-backfill-note',
    });
    assert.ok(seedAlias.ok);

    // Rejects non-performer kind collision on create_performer_tag
    const kindErr = applyMediaBackfill(s.db, {
      mediaId: String(mediaId),
      expectedRevision: 1,
      performerDecisions: [
        {
          rawName: 'Custom Not Performer',
          mode: 'create_performer_tag',
          rememberRule: false,
        },
      ],
    });
    assert.equal(kindErr.ok, false);
    if (!kindErr.ok) {
      assert.equal(kindErr.code, 'TAG_NAME_CONFLICT');
    }
    assert.equal(existingCustomForPerformer > 0, true);

    // Rejects archived addTagNames collision with TAG_ARCHIVED and rolls back
    const beforeSnapshot = s.snapshot();
    const archivedErr = applyMediaBackfill(s.db, {
      mediaId: String(mediaId),
      expectedRevision: 1,
      addTagNames: ['Created Before Failure', 'Archived Custom'],
    });
    assert.equal(archivedErr.ok, false);
    if (!archivedErr.ok) {
      assert.equal(archivedErr.code, 'TAG_ARCHIVED');
    }
    assert.equal(s.snapshot(), beforeSnapshot);

    // Succeeds with direct match, shared alias lowest tag.id, new custom tag, existing performer reuse + note preservation, and new performer creation
    const okRes = applyMediaBackfill(s.db, {
      mediaId: String(mediaId),
      expectedRevision: 1,
      addTagNames: ['direct tag', 'shared alias', 'Brand New Custom'],
      performerDecisions: [
        {
          rawName: 'Existing Perf',
          mode: 'create_performer_tag',
          rememberRule: true,
          rulePolicy: 'auto',
        },
        {
          rawName: 'New Backfill Perf',
          mode: 'create_performer_tag',
          rememberRule: true,
          rulePolicy: 'always_ask',
        },
      ],
    });
    assert.ok(okRes.ok);
    assert.equal(okRes.createdTagIds.length, 2);
    assert.equal(okRes.addedTagCount, 5);
    const attachedTagIds = (
      s.db.prepare('SELECT tag_id FROM media_tags WHERE media_id = ?').all(mediaId) as Array<{ tag_id: number }>
    ).map((r) => Number(r.tag_id));
    assert.ok(attachedTagIds.includes(directTagId));
    assert.ok(attachedTagIds.includes(lowAliasTagId));
    assert.ok(!attachedTagIds.includes(highAliasTagId));
    assert.ok(attachedTagIds.includes(existingPerformerId));

    const aliasRow = s.db
      .prepare('SELECT policy, note FROM performer_aliases WHERE normalized_name = ? AND tag_id = ?')
      .get('existing perf', existingPerformerId) as { policy: string; note: string };
    assert.equal(aliasRow.policy, 'auto');
    assert.equal(aliasRow.note, 'preserved-backfill-note');

    const newCustom = s.db
      .prepare('SELECT kind FROM tags WHERE normalized_name = ?')
      .get('brand new custom') as { kind: string };
    assert.equal(newCustom.kind, 'custom');

    const newPerf = s.db
      .prepare('SELECT kind FROM tags WHERE normalized_name = ?')
      .get('new backfill perf') as { kind: string };
    assert.equal(newPerf.kind, 'performer');
  });

  it('commitIngestionManifest pins custom tag resolution (direct/alias lowest id/create), ingestion provenance, and TAG_ARCHIVED rollback', async () => {
    const s = await openSeededDb();
    const tempDir = fs.mkdtempSync(path.join(tmpdir(), 'dsh-ml-90-pin-'));
    try {
      const stagingDir = path.join(tempDir, 'staging');
      const rootDir = path.join(tempDir, 'root');
      fs.mkdirSync(stagingDir, { recursive: true });
      fs.mkdirSync(rootDir, { recursive: true });

      const directTagId = s.tag('Ingest Direct');
      const lowAliasOwner = s.tag('Ingest Low Owner');
      const highAliasOwner = s.tag('Ingest High Owner');
      s.alias(highAliasOwner, 'Ingest Alias');
      s.alias(lowAliasOwner, 'Ingest Alias');

      const archivedTagId = s.tag('Ingest Archived');
      assert.ok(archiveTag(s.db, { tagId: archivedTagId, expectedRevision: 1 }).ok);
      assert.notEqual(tagRow(s.db, archivedTagId).archived_at, null);

      const okFile = path.join(stagingDir, 'ok.mkv');
      fs.writeFileSync(okFile, 'video-ok');
      const longCustomTag = 'T'.repeat(201);
      const okManifestId = seedManifestRow(s.db, {
        sourceId: 'ingest-ok',
        tempPath: okFile,
        targetRelativePath: '2026/12/ok.mkv',
        filename: 'ok.mkv',
        fileSize: fs.statSync(okFile).size,
        tags: [
          { name: 'ingest direct' },
          { name: 'ingest alias' },
          { name: 'Ingest Brand New' },
          { name: longCustomTag },
        ],
      });

      const uncRoot = '\\\\NAS\\Media';
      const uncPrefix = '//NAS/Media';
      const mapPath = (p: string): string => {
        const normalized = p.replace(/\\/g, '/');
        if (normalized.toLowerCase().startsWith(uncPrefix.toLowerCase())) {
          const rel = normalized.slice(uncPrefix.length).replace(/^\/+/, '');
          return path.join(rootDir, rel);
        }
        return p;
      };
      const fileOps: IngestionFileOps = {
        exists: (p) => defaultIngestionFileOps.exists(mapPath(p)),
        statSize: (p) => defaultIngestionFileOps.statSize(mapPath(p)),
        sha256: (p) => defaultIngestionFileOps.sha256(mapPath(p)),
        readRange: (p, offset, length) => defaultIngestionFileOps.readRange(mapPath(p), offset, length),
        ensureDir: (d) => defaultIngestionFileOps.ensureDir(mapPath(d)),
        rename: (src, dest) => defaultIngestionFileOps.rename(mapPath(src), mapPath(dest)),
        copyFile: (src, dest) => defaultIngestionFileOps.copyFile(mapPath(src), mapPath(dest)),
        removeFile: (p) => defaultIngestionFileOps.removeFile(mapPath(p)),
      };
      const roots = [{ rootId: 'nas-main', label: 'NAS', canonicalUncRoot: uncRoot, enabled: true }];
      const okCommit = await commitIngestionManifest(s.db, {
        manifestId: okManifestId,
        stagingDir,
        roots,
        fileOps,
      });
      assert.ok(okCommit.ok, okCommit.ok ? undefined : `${okCommit.code}: ${okCommit.message}`);
      assert.ok(typeof okCommit.mediaId === 'number');

      const mediaTags = s.db
        .prepare('SELECT tag_id, source FROM media_tags WHERE media_id = ? ORDER BY tag_id ASC')
        .all(okCommit.mediaId) as Array<{ tag_id: number; source: string }>;
      const tagIds = mediaTags.map((row) => Number(row.tag_id));
      assert.ok(tagIds.includes(directTagId));
      assert.ok(tagIds.includes(lowAliasOwner));
      assert.ok(!tagIds.includes(highAliasOwner));
      assert.equal(tagIds.length, 4);
      const longTagRow = s.db
        .prepare('SELECT id FROM tags WHERE normalized_name = ?')
        .get(longCustomTag.toLowerCase()) as { id: number } | undefined;
      assert.ok(longTagRow !== undefined);
      assert.ok(tagIds.includes(Number(longTagRow.id)));
      for (const row of mediaTags) {
        assert.equal(row.source, 'ingestion');
      }

      // Archived tag collision aborts index transaction with TAG_ARCHIVED and creates no media_files row
      const badFile = path.join(stagingDir, 'bad.mkv');
      fs.writeFileSync(badFile, 'video-bad');
      const badManifestId = seedManifestRow(s.db, {
        sourceId: 'ingest-bad',
        tempPath: badFile,
        targetRelativePath: '2026/12/bad.mkv',
        filename: 'bad.mkv',
        fileSize: fs.statSync(badFile).size,
        tags: [{ name: 'Should Roll Back' }, { name: 'ingest archived' }],
      });

      const badCommit = await commitIngestionManifest(s.db, {
        manifestId: badManifestId,
        stagingDir,
        roots,
        fileOps,
      });
      assert.equal(badCommit.ok, false);
      if (!badCommit.ok) {
        assert.match(badCommit.message, /TAG_ARCHIVED/);
      }
      const badMedia = s.db
        .prepare('SELECT id FROM media_files WHERE filename = ?')
        .get('bad.mkv');
      assert.equal(badMedia, undefined);
      const rolledBackTag = s.db
        .prepare('SELECT id FROM tags WHERE normalized_name = ?')
        .get('should roll back');
      assert.equal(rolledBackTag, undefined);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('tag-write-helpers direct unit tests', () => {
  it('findActiveTagByNameOrAlias resolves direct match, lowest-id active alias, and ignores archived or empty', async () => {
    const s = await openSeededDb();
    assert.equal(findActiveTagByNameOrAlias(s.db, ''), undefined);
    assert.equal(findActiveTagByNameOrAlias(s.db, 'nonexistent'), undefined);

    const directId = s.tag('Direct Match');
    const lowAliasOwner = s.tag('Low Owner');
    const highAliasOwner = s.tag('High Owner');
    s.alias(highAliasOwner, 'Shared Alias');
    s.alias(lowAliasOwner, 'Shared Alias');

    const archivedId = s.tag('Archived Direct');
    s.alias(archivedId, 'Archived Only Alias');
    assert.ok(archiveTag(s.db, { tagId: archivedId, expectedRevision: 1 }).ok);

    assert.deepEqual(findActiveTagByNameOrAlias(s.db, 'direct match'), { id: directId, name: 'Direct Match', kind: 'custom' });
    assert.deepEqual(findActiveTagByNameOrAlias(s.db, 'shared alias'), { id: lowAliasOwner, name: 'Low Owner', kind: 'custom' });
    assert.equal(findActiveTagByNameOrAlias(s.db, 'archived direct'), undefined);
    assert.equal(findActiveTagByNameOrAlias(s.db, 'archived only alias'), undefined);
  });

  it('resolveOrCreateCustomTag reuses direct/alias, creates custom tag, and aborts on archived or empty input', async () => {
    const s = await openSeededDb();
    const directId = s.tag('Existing Direct');
    const aliasOwnerId = s.tag('Alias Owner');
    s.alias(aliasOwnerId, 'Mapped Alias');
    const archivedId = s.tag('Archived Custom');
    assert.ok(archiveTag(s.db, { tagId: archivedId, expectedRevision: 1 }).ok);

    const fixedNow = () => new Date('2026-12-02T10:00:00.000Z');
    const okOutcome = runMutation(
      s.db,
      'test.custom_tag',
      (env) => {
        const direct = resolveOrCreateCustomTag(env, '  existing direct  ');
        const viaAlias = resolveOrCreateCustomTag(env, 'mapped alias');
        const created = resolveOrCreateCustomTag(env, '  Fresh Custom  ');
        return { payload: {}, result: { direct, viaAlias, created } };
      },
      { now: fixedNow },
    );
    assert.ok(okOutcome.ok);
    assert.deepEqual(okOutcome.direct, { tagId: directId, created: false });
    assert.deepEqual(okOutcome.viaAlias, { tagId: aliasOwnerId, created: false });
    assert.equal(okOutcome.created.created, true);

    const createdRow = s.db
      .prepare('SELECT name, normalized_name, kind, created_at, updated_at, revision FROM tags WHERE id = ?')
      .get(okOutcome.created.tagId) as {
      name: string;
      normalized_name: string;
      kind: string;
      created_at: string;
      updated_at: string;
      revision: number;
    };
    assert.deepEqual({ ...createdRow }, {
      name: 'Fresh Custom',
      normalized_name: 'fresh custom',
      kind: 'custom',
      created_at: '2026-12-02T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      revision: 1,
    });

    const archivedOutcome = runMutation(s.db, 'test.custom_archived', (env) => ({
      payload: {},
      result: resolveOrCreateCustomTag(env, 'Archived Custom'),
    }));
    assert.equal(archivedOutcome.ok, false);
    if (!archivedOutcome.ok) assert.equal(archivedOutcome.code, 'TAG_ARCHIVED');

    const emptyOutcome = runMutation(s.db, 'test.custom_empty', (env) => ({
      payload: {},
      result: resolveOrCreateCustomTag(env, '   '),
    }));
    assert.equal(emptyOutcome.ok, false);
    if (!emptyOutcome.ok) assert.equal(emptyOutcome.code, 'INVALID_INPUT');

    const longName = 'C'.repeat(201);
    const strictLong = runMutation(s.db, 'test.custom_strict_long', (env) => ({
      payload: {},
      result: resolveOrCreateCustomTag(env, longName, { strictLabel: true }),
    }));
    assert.equal(strictLong.ok, false);
    if (!strictLong.ok) assert.equal(strictLong.code, 'INVALID_INPUT');

    const permissiveLong = runMutation(s.db, 'test.custom_permissive_long', (env) => ({
      payload: {},
      result: resolveOrCreateCustomTag(env, longName, { strictLabel: false }),
    }));
    assert.ok(permissiveLong.ok);
    assert.equal(permissiveLong.created, true);
  });

  it('resolveOrCreatePerformerTag enforces requirePerformerKind, rejects archived/empty, and creates performer tags', async () => {
    const s = await openSeededDb();
    const customId = s.tag('Existing Custom');
    const archivedId = s.tag('Archived Perf');
    assert.ok(archiveTag(s.db, { tagId: archivedId, expectedRevision: 1 }).ok);

    const strictCollision = runMutation(s.db, 'test.perf_strict_collision', (env) => ({
      payload: {},
      result: resolveOrCreatePerformerTag(env, 'Existing Custom', { requirePerformerKind: true }),
    }));
    assert.equal(strictCollision.ok, false);
    if (!strictCollision.ok) assert.equal(strictCollision.code, 'TAG_NAME_CONFLICT');

    const permissiveReuse = runMutation(s.db, 'test.perf_permissive_reuse', (env) => ({
      payload: {},
      result: resolveOrCreatePerformerTag(env, '  Existing Custom ', { requirePerformerKind: false }),
    }));
    assert.ok(permissiveReuse.ok);
    assert.deepEqual(
      { tagId: permissiveReuse.tagId, tagName: permissiveReuse.tagName, created: permissiveReuse.created },
      { tagId: customId, tagName: 'Existing Custom', created: false },
    );

    const createdOutcome = runMutation(s.db, 'test.perf_create_and_reuse', (env) => {
      const created = resolveOrCreatePerformerTag(env, '  New Star ', { requirePerformerKind: true });
      const reused = resolveOrCreatePerformerTag(env, 'new star', { requirePerformerKind: true });
      return { payload: {}, result: { created, reused } };
    });
    assert.ok(createdOutcome.ok);
    assert.equal(createdOutcome.created.created, true);
    assert.equal(createdOutcome.created.tagName, 'New Star');
    assert.deepEqual(createdOutcome.reused, {
      tagId: createdOutcome.created.tagId,
      tagName: 'new star',
      created: false,
    });
    const perfRow = s.db.prepare('SELECT kind, name FROM tags WHERE id = ?').get(createdOutcome.created.tagId) as {
      kind: string;
      name: string;
    };
    assert.deepEqual({ ...perfRow }, { kind: 'performer', name: 'New Star' });

    const archivedErr = runMutation(s.db, 'test.perf_archived', (env) => ({
      payload: {},
      result: resolveOrCreatePerformerTag(env, 'Archived Perf'),
    }));
    assert.equal(archivedErr.ok, false);
    if (!archivedErr.ok) assert.equal(archivedErr.code, 'TAG_NAME_CONFLICT');

    const emptyErr = runMutation(s.db, 'test.perf_empty', (env) => ({
      payload: {},
      result: resolveOrCreatePerformerTag(env, '   '),
    }));
    assert.equal(emptyErr.ok, false);
    if (!emptyErr.ok) assert.equal(emptyErr.code, 'INVALID_INPUT');

    const longPerf = 'P'.repeat(201);
    const strictLongPerf = runMutation(s.db, 'test.perf_strict_long', (env) => ({
      payload: {},
      result: resolveOrCreatePerformerTag(env, longPerf, { strictLabel: true }),
    }));
    assert.equal(strictLongPerf.ok, false);
    if (!strictLongPerf.ok) assert.equal(strictLongPerf.code, 'INVALID_INPUT');

    const permissiveLongPerf = runMutation(s.db, 'test.perf_permissive_long', (env) => ({
      payload: {},
      result: resolveOrCreatePerformerTag(env, longPerf, { strictLabel: false }),
    }));
    assert.ok(permissiveLongPerf.ok);
    assert.equal(permissiveLongPerf.created, true);
  });

  it('upsertPerformerAliasRow returns exact row id on insert/update and handles explicit vs omitted note', async () => {
    const s = await openSeededDb();
    const tagId = s.tag('Star Tag');

    const emptyErr = runMutation(s.db, 'test.alias_empty', (env) => ({
      payload: {},
      result: {
        id: upsertPerformerAliasRow(env, {
          normalizedName: '',
          rawAlias: '',
          tagId,
          policy: 'auto',
        }),
      },
    }));
    assert.equal(emptyErr.ok, false);
    if (!emptyErr.ok) assert.equal(emptyErr.code, 'INVALID_INPUT');

    const insWithoutNote = runMutation(
      s.db,
      'test.alias_insert_no_note',
      (env) => ({
        payload: {},
        result: {
          id: upsertPerformerAliasRow(env, {
            normalizedName: 'star one',
            rawAlias: 'Star One',
            tagId,
            policy: 'auto',
          }),
        },
      }),
      { now: () => new Date('2026-12-01T00:00:00.000Z') },
    );
    assert.ok(insWithoutNote.ok);
    const aliasId = insWithoutNote.id;
    assert.ok(aliasId > 0);
    const row1 = s.db
      .prepare('SELECT id, raw_alias, policy, note, updated_at FROM performer_aliases WHERE id = ?')
      .get(aliasId) as { id: number; raw_alias: string; policy: string; note: string; updated_at: string };
    assert.deepEqual({ ...row1 }, {
      id: aliasId,
      raw_alias: 'Star One',
      policy: 'auto',
      note: '',
      updated_at: '2026-12-01T00:00:00.000Z',
    });

    const updWithNote = runMutation(
      s.db,
      'test.alias_update_with_note',
      (env) => ({
        payload: {},
        result: {
          id: upsertPerformerAliasRow(env, {
            normalizedName: 'star one',
            rawAlias: 'Star One Alt',
            tagId,
            policy: 'always_ask',
            note: 'explicit-note',
          }),
        },
      }),
      { now: () => new Date('2026-12-02T00:00:00.000Z') },
    );
    assert.ok(updWithNote.ok);
    assert.equal(updWithNote.id, aliasId);
    const row2 = s.db
      .prepare('SELECT id, raw_alias, policy, note, updated_at FROM performer_aliases WHERE id = ?')
      .get(aliasId) as { id: number; raw_alias: string; policy: string; note: string; updated_at: string };
    assert.deepEqual({ ...row2 }, {
      id: aliasId,
      raw_alias: 'Star One Alt',
      policy: 'always_ask',
      note: 'explicit-note',
      updated_at: '2026-12-02T00:00:00.000Z',
    });

    const updOmitNote = runMutation(
      s.db,
      'test.alias_update_omit_note',
      (env) => ({
        payload: {},
        result: {
          id: upsertPerformerAliasRow(env, {
            normalizedName: 'star one',
            rawAlias: 'Star One Final',
            tagId,
            policy: 'auto',
          }),
        },
      }),
      { now: () => new Date('2026-12-03T00:00:00.000Z') },
    );
    assert.ok(updOmitNote.ok);
    assert.equal(updOmitNote.id, aliasId);
    const row3 = s.db
      .prepare('SELECT id, raw_alias, policy, note, updated_at FROM performer_aliases WHERE id = ?')
      .get(aliasId) as { id: number; raw_alias: string; policy: string; note: string; updated_at: string };
    assert.deepEqual({ ...row3 }, {
      id: aliasId,
      raw_alias: 'Star One Final',
      policy: 'auto',
      note: 'explicit-note',
      updated_at: '2026-12-03T00:00:00.000Z',
    });
  });
});
