import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  migrateDatabase,
  openMediaLibraryDatabase,
  V1_SCHEMA_MIGRATION,
  V2_MEDIA_STATUS_MIGRATION,
} from '../../src/db/schema.ts';
import { searchMediaInDatabase } from '../../src/search/search-repository.ts';
import type { MediaSortField, MediaSortOrder } from '../../src/types.ts';

async function createSeededDb(): Promise<{
  db: DatabaseSync;
  activeTagId: number;
  archivedTagId: number;
}> {
  const { db } = openMediaLibraryDatabase({ dbPath: ':memory:' });
  await migrateDatabase(db);
  const now = '2026-04-01T00:00:00.000Z';

  db.prepare(
    `INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
     VALUES ('nas-main', 'NAS Main', '//NAS/Media', 1, ?)`,
  ).run(now);

  const activeTagRes = db
    .prepare(
      `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at, revision)
       VALUES ('ActiveTag', 'activetag', 'custom', ?, ?, 1)`,
    )
    .run(now, now);
  const activeTagId = Number(activeTagRes.lastInsertRowid);

  const archivedTagRes = db
    .prepare(
      `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at, revision, archived_at)
       VALUES ('ArchivedTag', 'archivedtag', 'custom', ?, ?, 1, ?)`,
    )
    .run(now, now, now);
  const archivedTagId = Number(archivedTagRes.lastInsertRowid);

  const insertMedia = db.prepare(
    `INSERT INTO media_files
       (root_id, relative_path, filename, extension, title, catalog_number, catalog_source, media_date, date_source, added_at, status, revision)
     VALUES ('nas-main', ?, ?, '.mp4', ?, ?, 'filename', ?, 'filename_or_path', ?, 'indexed', 1)`,
  );

  // 1: completely untagged (FC2, dated)
  const m1 = Number(
    insertMedia.run(
      'fc2/FC2-PPV-1111111.mp4',
      'FC2-PPV-1111111.mp4',
      'Alpha untagged video',
      'FC2-PPV-1111111',
      '2025-01-10',
      '2026-01-01T10:00:00.000Z',
    ).lastInsertRowid,
  );
  // 2: archived-only tag -> MUST be treated as untagged
  const m2 = Number(
    insertMedia.run(
      'fc2/FC2-PPV-2222222.mp4',
      'FC2-PPV-2222222.mp4',
      'Beta archived-only video',
      'FC2-PPV-2222222',
      '2025-02-15',
      '2026-01-02T10:00:00.000Z',
    ).lastInsertRowid,
  );
  // 3: active tag -> excluded from untaggedOnly
  const m3 = Number(
    insertMedia.run(
      'fc2/FC2-PPV-3333333.mp4',
      'FC2-PPV-3333333.mp4',
      'Gamma active tagged video',
      'FC2-PPV-3333333',
      '2025-03-20',
      '2026-01-03T10:00:00.000Z',
    ).lastInsertRowid,
  );
  // 4: BOTH active and archived tags -> excluded from untaggedOnly
  const m4 = Number(
    insertMedia.run(
      'fc2/FC2-PPV-4444444.mp4',
      'FC2-PPV-4444444.mp4',
      'Delta mixed tags video',
      'FC2-PPV-4444444',
      '2025-04-25',
      '2026-01-04T10:00:00.000Z',
    ).lastInsertRowid,
  );
  // 5: completely untagged with NULL media_date and NULL catalog_number
  const m5 = Number(
    insertMedia.run(
      'misc/untagged-nodate.mp4',
      'untagged-nodate.mp4',
      'Epsilon untagged no date',
      null,
      null,
      '2026-01-05T10:00:00.000Z',
    ).lastInsertRowid,
  );
  // 6: completely untagged with same date as m1 (tests keyset tie-breaking)
  const m6 = Number(
    insertMedia.run(
      'fc2/FC2-PPV-6666666.mp4',
      'FC2-PPV-6666666.mp4',
      'Zeta untagged tie date',
      'FC2-PPV-6666666',
      '2025-01-10',
      '2026-01-06T10:00:00.000Z',
    ).lastInsertRowid,
  );
  // 7: completely untagged, non-FC2 catalog
  const m7 = Number(
    insertMedia.run(
      'studio/ABP-123.mp4',
      'ABP-123.mp4',
      'Eta untagged studio',
      'ABP-123',
      '2025-05-01',
      '2026-01-07T10:00:00.000Z',
    ).lastInsertRowid,
  );

  const insertMediaTag = db.prepare(
    `INSERT INTO media_tags (media_id, tag_id, source, created_at) VALUES (?, ?, 'manual', ?)`,
  );
  insertMediaTag.run(m2, archivedTagId, now);
  insertMediaTag.run(m3, activeTagId, now);
  insertMediaTag.run(m4, activeTagId, now);
  insertMediaTag.run(m4, archivedTagId, now);

  assert.equal(m1 > 0 && m5 > 0 && m6 > 0 && m7 > 0, true);
  return { db, activeTagId, archivedTagId };
}

describe('Issue #66 B1: searchMedia untaggedOnly filter', () => {
  it('returns untagged and archived-only items while excluding items with any active tag', async () => {
    const { db } = await createSeededDb();
    try {
      const all = searchMediaInDatabase(db, { limit: 50 });
      assert.equal(all.totalMatching, 7);

      const untagged = searchMediaInDatabase(db, { untaggedOnly: true, limit: 50 });
      assert.equal(untagged.totalMatching, 5);
      const filenames = untagged.items.map((i) => i.filename).sort();
      assert.deepEqual(filenames, [
        'ABP-123.mp4',
        'FC2-PPV-1111111.mp4',
        'FC2-PPV-2222222.mp4',
        'FC2-PPV-6666666.mp4',
        'untagged-nodate.mp4',
      ]);

      const explicitFalse = searchMediaInDatabase(db, { untaggedOnly: false, limit: 50 });
      assert.equal(explicitFalse.totalMatching, 7);
    } finally {
      db.close();
    }
  });

  it('stacks cleanly with text, catalogNumber, date range, and tagIds filters', async () => {
    const { db, activeTagId, archivedTagId } = await createSeededDb();
    try {
      // Stacked with catalogNumber prefix
      const fc2Untagged = searchMediaInDatabase(db, {
        untaggedOnly: true,
        catalogNumber: 'FC2-',
        catalogMatchMode: 'prefix',
      });
      assert.equal(fc2Untagged.totalMatching, 3);
      assert.deepEqual(
        fc2Untagged.items.map((i) => i.catalogNumber).sort(),
        ['FC2-PPV-1111111', 'FC2-PPV-2222222', 'FC2-PPV-6666666'],
      );

      // Stacked with text search
      const textUntagged = searchMediaInDatabase(db, {
        untaggedOnly: true,
        text: 'archived-only',
      });
      assert.equal(textUntagged.totalMatching, 1);
      assert.equal(textUntagged.items[0]!.filename, 'FC2-PPV-2222222.mp4');

      // Stacked with date range (excludes NULL date item and out-of-range dates)
      const dateUntagged = searchMediaInDatabase(db, {
        untaggedOnly: true,
        dateFrom: '2025-01-01',
        dateTo: '2025-03-01',
      });
      assert.equal(dateUntagged.totalMatching, 3);
      assert.deepEqual(
        dateUntagged.items.map((i) => i.filename).sort(),
        ['FC2-PPV-1111111.mp4', 'FC2-PPV-2222222.mp4', 'FC2-PPV-6666666.mp4'],
      );

      // Stacked with active tagId -> 0 matches
      const activeConflict = searchMediaInDatabase(db, {
        untaggedOnly: true,
        tagIds: [activeTagId],
      });
      assert.equal(activeConflict.totalMatching, 0);
      assert.equal(activeConflict.items.length, 0);

      // Stacked with archived tagId -> matches only m2 (archived-only, not m4 which also has activeTagId)
      const archivedOnlyMatch = searchMediaInDatabase(db, {
        untaggedOnly: true,
        tagIds: [archivedTagId],
      });
      assert.equal(archivedOnlyMatch.totalMatching, 1);
      assert.equal(archivedOnlyMatch.items[0]!.filename, 'FC2-PPV-2222222.mp4');
    } finally {
      db.close();
    }
  });

  it('maintains stable multi-page keyset pagination across all sortBy and sortOrder combinations', async () => {
    const { db } = await createSeededDb();
    try {
      const sortFields: readonly MediaSortField[] = ['media_date', 'added_at', 'catalog_number', 'filename'];
      const sortOrders: readonly MediaSortOrder[] = ['desc', 'asc'];

      for (const sortBy of sortFields) {
        for (const sortOrder of sortOrders) {
          const singlePage = searchMediaInDatabase(db, {
            untaggedOnly: true,
            sortBy,
            sortOrder,
            limit: 50,
          });
          assert.equal(singlePage.totalMatching, 5);

          const collectedIds: number[] = [];
          let cursor: string | undefined;
          let pageCount = 0;

          while (true) {
            const page = searchMediaInDatabase(db, {
              untaggedOnly: true,
              sortBy,
              sortOrder,
              limit: 2,
              cursor,
            });
            pageCount += 1;
            assert.equal(page.totalMatching, 5, `${sortBy} ${sortOrder} page ${pageCount} totalMatching`);
            for (const item of page.items) {
              collectedIds.push(item.id);
            }
            if (!page.nextCursor) break;
            cursor = page.nextCursor;
            assert.ok(pageCount <= 10, `Infinite pagination loop detected for ${sortBy} ${sortOrder}`);
          }

          assert.equal(
            collectedIds.length,
            new Set(collectedIds).size,
            `Duplicate IDs in ${sortBy} ${sortOrder}`,
          );
          assert.deepEqual(
            collectedIds,
            singlePage.items.map((i) => i.id),
            `Keyset page order mismatch for ${sortBy} ${sortOrder}`,
          );
        }
      }
    } finally {
      db.close();
    }
  });

  it('falls back cleanly on pre-v3 databases without tags.archived_at column', async () => {
    const { db } = openMediaLibraryDatabase({ dbPath: ':memory:' });
    try {
      await migrateDatabase(db, {
        migrations: [V1_SCHEMA_MIGRATION, V2_MEDIA_STATUS_MIGRATION],
      });
      const now = '2026-04-01T00:00:00.000Z';
      db.prepare(
        `INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
         VALUES ('nas-main', 'NAS Main', '//NAS/Media', 1, ?)`,
      ).run(now);
      const tagId = Number(
        db
          .prepare(
            `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at, revision)
             VALUES ('LegacyTag', 'legacytag', 'custom', ?, ?, 1)`,
          )
          .run(now, now).lastInsertRowid,
      );
      const taggedId = Number(
        db
          .prepare(
            `INSERT INTO media_files (root_id, relative_path, filename, extension, status, revision)
             VALUES ('nas-main', 'a.mp4', 'a.mp4', '.mp4', 'indexed', 1)`,
          )
          .run().lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO media_files (root_id, relative_path, filename, extension, status, revision)
         VALUES ('nas-main', 'b.mp4', 'b.mp4', '.mp4', 'indexed', 1)`,
      ).run();
      db.prepare(
        `INSERT INTO media_tags (media_id, tag_id, source, created_at) VALUES (?, ?, 'manual', ?)`,
      ).run(taggedId, tagId, now);

      const res = searchMediaInDatabase(db, { untaggedOnly: true });
      assert.equal(res.totalMatching, 1);
      assert.equal(res.items[0]!.filename, 'b.mp4');
    } finally {
      db.close();
    }
  });
});
