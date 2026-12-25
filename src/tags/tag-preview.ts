import type { DatabaseSync } from 'node:sqlite';
import { hasColumn, hasTable } from '../db/introspect.ts';
import { normalizeTagName } from '../domain/normalize.ts';
import type { NormalTagPreviewEntry, TagKind } from '../types.ts';

/**
 * Pure read-only resolver for arbitrary draft tag names against active `tags` and `tag_aliases` (`Issue #71`).
 * - Direct match on `tags.normalized_name` (`archived_at IS NULL`) -> `matchedVia: 'name'`.
 * - Alias match on `tag_aliases.normalized_alias` joined to active `tags` (`ORDER BY tg.id ASC LIMIT 1`) -> `matchedVia: 'alias'`.
 * - Otherwise (unknown or archived-only) -> `matchedVia: 'new'`.
 * Preserves input order and trimmed `rawName`, caching SQLite lookups per normalized key.
 */
export function previewTagNames(
  db: DatabaseSync,
  names: readonly string[],
): NormalTagPreviewEntry[] {
  if (!Array.isArray(names) || names.length === 0) return [];
  const hasTagsTable = hasTable(db, 'tags');
  const hasAliasesTable = hasTagsTable && hasTable(db, 'tag_aliases');
  const hasArchivedAt = hasTagsTable && hasColumn(db, 'tags', 'archived_at');
  const activeTagFilter = hasArchivedAt ? 'AND archived_at IS NULL' : '';
  const activeAliasTagFilter = hasArchivedAt ? 'AND tg.archived_at IS NULL' : '';
  const hasKind = hasTagsTable && hasColumn(db, 'tags', 'kind');
  const kindSelect = hasKind ? 'kind' : "'custom' AS kind";
  const aliasKindSelect = hasKind ? 'tg.kind' : "'custom' AS kind";
  const directStmt = hasTagsTable
    ? db.prepare(`SELECT id, name, ${kindSelect} FROM tags WHERE normalized_name = ? ${activeTagFilter} LIMIT 1`)
    : null;
  const aliasStmt = hasAliasesTable
    ? db.prepare(
        `SELECT tg.id, tg.name, ${aliasKindSelect}
         FROM tag_aliases ta
         JOIN tags tg ON tg.id = ta.tag_id
         WHERE ta.normalized_alias = ? ${activeAliasTagFilter}
         ORDER BY tg.id ASC
         LIMIT 1`,
      )
    : null;

  interface CachedLookup {
    readonly matchedTagId: number | null;
    readonly matchedTagName: string | null;
    readonly matchedVia: 'name' | 'alias' | 'new';
    readonly kind?: TagKind | undefined;
  }
  const cache = new Map<string, CachedLookup>();
  const out: NormalTagPreviewEntry[] = [];

  for (const raw of names) {
    if (typeof raw !== 'string') continue;
    const cleanName = raw.trim();
    if (!cleanName) continue;
    const norm = normalizeTagName(cleanName);
    if (!norm) continue;

    let resolved = cache.get(norm);
    if (!resolved) {
      const direct = directStmt?.get(norm) as { id: number; name: string; kind: string } | undefined;
      if (direct) {
        const matchedKind = String(direct.kind || 'custom') as TagKind;
        resolved = {
          matchedTagId: Number(direct.id),
          matchedTagName: String(direct.name),
          matchedVia: 'name',
          ...(matchedKind !== 'custom' ? { kind: matchedKind } : {}),
        };
      } else {
        const viaAlias = aliasStmt?.get(norm) as { id: number; name: string; kind: string } | undefined;
        if (viaAlias) {
          const matchedKind = String(viaAlias.kind || 'custom') as TagKind;
          resolved = {
            matchedTagId: Number(viaAlias.id),
            matchedTagName: String(viaAlias.name),
            matchedVia: 'alias',
            ...(matchedKind !== 'custom' ? { kind: matchedKind } : {}),
          };
        } else {
          resolved = {
            matchedTagId: null,
            matchedTagName: null,
            matchedVia: 'new',
          };
        }
      }
      cache.set(norm, resolved);
    }

    out.push({
      rawName: cleanName,
      matchedTagId: resolved.matchedTagId,
      matchedTagName: resolved.matchedTagName,
      matchedVia: resolved.matchedVia,
      ...(resolved.kind ? { kind: resolved.kind } : {}),
    });
  }

  return out;
}

/**
 * Resolve persisted manifest `tags_json` entries into `NormalTagPreviewEntry[]`, preserving
 * structured `kind` hints (e.g. `seller` / `studio`) for brand-new tags not yet in `tags`.
 */
export function buildNormalTagPreview(db: DatabaseSync, rawTagsJson: string): NormalTagPreviewEntry[] {
  let tagNames: Array<{ tagId?: number; name: string; kind?: TagKind }> = [];
  try {
    const parsed = JSON.parse(rawTagsJson);
    if (Array.isArray(parsed)) {
      tagNames = parsed.filter(
        (t): t is { tagId?: number; name: string; kind?: TagKind } =>
          Boolean(t && typeof t.name === 'string'),
      );
    }
  } catch {
    tagNames = [];
  }

  const savedKindByNorm = new Map<string, TagKind>();
  for (const t of tagNames) {
    if (t.kind) {
      const norm = normalizeTagName(t.name);
      if (norm) savedKindByNorm.set(norm, t.kind);
    }
  }

  return previewTagNames(
    db,
    tagNames.map((t) => t.name),
  ).map((entry) => {
    if (entry.matchedVia === 'new' && !entry.kind) {
      const saved = savedKindByNorm.get(normalizeTagName(entry.rawName));
      if (saved) return { ...entry, kind: saved };
    }
    return entry;
  });
}
