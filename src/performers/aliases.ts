import type { DatabaseSync } from 'node:sqlite';
import { hasTable } from '../db/introspect.ts';
import { normalizePerformerName } from '../domain/normalize.ts';
import {
  abort,
  assertNotArchived,
  normalizeLabel,
  requireTag,
  runMutation,
  type RunMutationOptions,
} from '../mutations/transaction.ts';
import { upsertPerformerAliasRow } from '../mutations/tag-write-helpers.ts';
import type {
  BackfillPerformerAutoMatch,
  BackfillPerformerEvaluation,
  BackfillPerformerPending,
  DeletePerformerAliasInput,
  DeletePerformerAliasResult,
  PerformerAliasPolicy,
  PerformerAliasRecord,
  PerformerCandidateTag,
  PerformerReviewReason,
  UpsertPerformerAliasInput,
  UpsertPerformerAliasResult,
} from '../types.ts';

export { normalizePerformerName };

interface AliasRuleRow {
  readonly id: number;
  readonly normalized_name: string;
  readonly raw_alias: string;
  readonly tag_id: number;
  readonly policy: PerformerAliasPolicy;
  readonly note: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly tag_name: string;
  readonly tag_kind: string;
  readonly archived_at: string | null;
}

export function queryExactActiveTagMatches(
  db: DatabaseSync,
  rawPerformerName: string,
  normalizedPerformerName: string,
): Array<{ id: number; name: string }> {
  const labelNorm = normalizeLabel(rawPerformerName);
  const lookupKeys =
    labelNorm && labelNorm !== normalizedPerformerName
      ? [normalizedPerformerName, labelNorm]
      : [normalizedPerformerName];
  const placeholders = lookupKeys.map(() => '?').join(', ');
  const byId = new Map<number, string>();

  const directRows = db
    .prepare(`SELECT id, name FROM tags WHERE normalized_name IN (${placeholders}) AND archived_at IS NULL ORDER BY id ASC`)
    .all(...lookupKeys) as Array<{ id: number; name: string }>;
  for (const r of directRows) {
    byId.set(Number(r.id), String(r.name));
  }

  const aliasRows = db
    .prepare(
      `SELECT t.id, t.name
       FROM tag_aliases ta
       JOIN tags t ON t.id = ta.tag_id
       WHERE ta.normalized_alias IN (${placeholders}) AND t.archived_at IS NULL
       ORDER BY t.id ASC`,
    )
    .all(...lookupKeys) as Array<{ id: number; name: string }>;
  for (const r of aliasRows) {
    if (!byId.has(Number(r.id))) {
      byId.set(Number(r.id), String(r.name));
    }
  }

  // Fallback for NFKC-equivalent active tags/aliases (e.g., fullwidth Latin or halfwidth Katakana
  // stored via non-NFKC `normalizeLabel`) when the indexed exact lookup finds no match.
  if (byId.size === 0) {
    const allTags = db
      .prepare('SELECT id, name FROM tags WHERE archived_at IS NULL ORDER BY id ASC')
      .all() as Array<{ id: number; name: string }>;
    for (const r of allTags) {
      if (normalizePerformerName(String(r.name)) === normalizedPerformerName) {
        byId.set(Number(r.id), String(r.name));
      }
    }
    const allAliases = db
      .prepare(
        `SELECT t.id, t.name, ta.alias
         FROM tag_aliases ta
         JOIN tags t ON t.id = ta.tag_id
         WHERE t.archived_at IS NULL
         ORDER BY t.id ASC`,
      )
      .all() as Array<{ id: number; name: string; alias: string }>;
    for (const r of allAliases) {
      if (!byId.has(Number(r.id)) && normalizePerformerName(String(r.alias)) === normalizedPerformerName) {
        byId.set(Number(r.id), String(r.name));
      }
    }
  }

  return [...byId.entries()].map(([id, name]) => ({ id, name }));
}

export function queryAliasesByNormalized(db: DatabaseSync, normalizedName: string): AliasRuleRow[] {
  return db
    .prepare(
      `SELECT pa.id, pa.normalized_name, pa.raw_alias, pa.tag_id, pa.policy, pa.note, pa.created_at, pa.updated_at,
              t.name AS tag_name, t.kind AS tag_kind, t.archived_at
       FROM performer_aliases pa
       JOIN tags t ON t.id = pa.tag_id
       WHERE pa.normalized_name = ?
       ORDER BY pa.id ASC`,
    )
    .all(normalizedName) as unknown as AliasRuleRow[];
}

export function hydrateCandidateTagsByIds(db: DatabaseSync, ids: readonly number[]): PerformerCandidateTag[] {
  const validIds = ids.filter((x): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0);
  if (validIds.length === 0) return [];
  const placeholders = validIds.map(() => '?').join(', ');
  const rows = db
    .prepare(`SELECT id, name, kind FROM tags WHERE id IN (${placeholders}) AND archived_at IS NULL ORDER BY id ASC`)
    .all(...validIds) as Array<{ id: number; name: string; kind: string }>;
  return rows.map((r) => ({ id: Number(r.id), name: String(r.name), kind: String(r.kind) }));
}

export function hydrateCandidateTags(db: DatabaseSync, rawJson: string): PerformerCandidateTag[] {
  let ids: number[] = [];
  try {
    const parsed = JSON.parse(rawJson);
    if (Array.isArray(parsed)) {
      ids = parsed.filter((x): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0);
    }
  } catch {
    ids = [];
  }
  return hydrateCandidateTagsByIds(db, ids);
}

export function listPerformerAliases(db: DatabaseSync): PerformerAliasRecord[] {
  const rows = db
    .prepare(
      `SELECT pa.id, pa.normalized_name, pa.raw_alias, pa.tag_id, pa.policy, pa.note, pa.created_at, pa.updated_at,
              t.name AS tag_name, t.kind AS tag_kind, t.archived_at
       FROM performer_aliases pa
       JOIN tags t ON t.id = pa.tag_id
       ORDER BY pa.normalized_name ASC, pa.id ASC`,
    )
    .all() as unknown as AliasRuleRow[];

  const activeCountByNorm = new Map<string, number>();
  for (const r of rows) {
    if (!r.archived_at) {
      activeCountByNorm.set(r.normalized_name, (activeCountByNorm.get(r.normalized_name) ?? 0) + 1);
    }
  }

  return rows.map((r) => {
    const targetArchived = r.archived_at !== null && r.archived_at !== undefined;
    const activeCount = activeCountByNorm.get(r.normalized_name) ?? 0;
    return {
      id: Number(r.id),
      normalizedName: String(r.normalized_name),
      rawAlias: String(r.raw_alias),
      tagId: Number(r.tag_id),
      tagName: String(r.tag_name),
      tagKind: String(r.tag_kind),
      targetArchived,
      needsRemediation: targetArchived,
      policy: r.policy === 'always_ask' ? 'always_ask' : 'auto',
      isAmbiguous: !targetArchived && (activeCount >= 2 || r.policy === 'always_ask'),
      note: String(r.note ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  });
}

export function upsertPerformerAlias(
  db: DatabaseSync,
  input: UpsertPerformerAliasInput,
  options?: RunMutationOptions,
): UpsertPerformerAliasResult {
  const rawAlias = (input.rawAlias ?? '').trim();
  const normalizedName = normalizePerformerName(rawAlias);
  if (!normalizedName) {
    return { ok: false, code: 'INVALID_INPUT', message: 'Performer alias cannot be empty.' };
  }
  const policy: PerformerAliasPolicy = input.policy === 'always_ask' ? 'always_ask' : 'auto';
  const note = (input.note ?? '').trim();

  const outcome = runMutation(
    db,
    'performer_alias.upsert',
    (env) => {
      const tag = requireTag(env.db, input.tagId);
      assertNotArchived(tag);

      const aliasId = upsertPerformerAliasRow(env, {
        normalizedName,
        rawAlias,
        tagId: tag.id,
        policy,
        note,
      });

      return {
        payload: {
          aliasId,
          normalizedName,
          rawAlias,
          tagId: tag.id,
          tagName: tag.name,
          policy,
          note,
        },
        result: { aliasId },
      };
    },
    options,
  );

  if (!outcome.ok) {
    return { ok: false, code: outcome.code, message: outcome.message };
  }
  const alias = listPerformerAliases(db).find((a) => a.id === outcome.aliasId) ?? null;
  return { ok: true, alias };
}

export function deletePerformerAlias(
  db: DatabaseSync,
  input: DeletePerformerAliasInput,
  options?: RunMutationOptions,
): DeletePerformerAliasResult {
  if (!Number.isInteger(input.aliasId) || input.aliasId <= 0) {
    return { ok: false, code: 'INVALID_INPUT', message: 'Invalid performer alias id.' };
  }
  const outcome = runMutation(
    db,
    'performer_alias.delete',
    (env) => {
      const existing = env.db
        .prepare('SELECT id, normalized_name, raw_alias, tag_id FROM performer_aliases WHERE id = ?')
        .get(input.aliasId) as
        | { id: number; normalized_name: string; raw_alias: string; tag_id: number }
        | undefined;
      if (!existing) {
        abort('TAG_NOT_FOUND', `Performer alias #${input.aliasId} not found.`);
      }
      env.db.prepare('DELETE FROM performer_aliases WHERE id = ?').run(input.aliasId);
      return {
        payload: {
          aliasId: Number(existing.id),
          normalizedName: String(existing.normalized_name),
          rawAlias: String(existing.raw_alias),
          tagId: Number(existing.tag_id),
        },
        result: { deleted: true },
      };
    },
    options,
  );

  if (!outcome.ok) {
    return { ok: false, code: outcome.code, message: outcome.message };
  }
  return { ok: true };
}

export type PerformerRuleClassification =
  | { readonly kind: 'auto'; readonly tagId: number; readonly tagName: string }
  | { readonly kind: 'pending'; readonly reason: PerformerReviewReason; readonly candidateIds: readonly number[] };

export function classifyPerformerNameReadOnly(
  db: DatabaseSync,
  trimmed: string,
  norm: string,
  hasPerformerAliasesTable: boolean,
): PerformerRuleClassification {
  const rules = hasPerformerAliasesTable ? queryAliasesByNormalized(db, norm) : [];
  const activeRules = rules.filter((r) => !r.archived_at);
  const archivedRules = rules.filter((r) => Boolean(r.archived_at));

  if (activeRules.length === 1 && activeRules[0]!.policy === 'auto' && archivedRules.length === 0) {
    const match = activeRules[0]!;
    return { kind: 'auto', tagId: Number(match.tag_id), tagName: String(match.tag_name) };
  }

  if (rules.length === 0) {
    const exactMatches = queryExactActiveTagMatches(db, trimmed, norm);
    if (exactMatches.length === 1) {
      const match = exactMatches[0]!;
      return { kind: 'auto', tagId: match.id, tagName: match.name };
    }
    if (exactMatches.length >= 2) {
      return { kind: 'pending', reason: 'ambiguous', candidateIds: exactMatches.map((m) => m.id) };
    }
    return { kind: 'pending', reason: 'unknown', candidateIds: [] };
  }

  if (activeRules.length >= 2 || (activeRules.length === 1 && activeRules[0]!.policy === 'always_ask')) {
    return { kind: 'pending', reason: 'ambiguous', candidateIds: activeRules.map((r) => Number(r.tag_id)) };
  }
  if (activeRules.length === 0 && archivedRules.length > 0) {
    return { kind: 'pending', reason: 'archived_target', candidateIds: [] };
  }
  if (activeRules.length === 1 && archivedRules.length > 0) {
    return { kind: 'pending', reason: 'ambiguous', candidateIds: activeRules.map((r) => Number(r.tag_id)) };
  }
  return { kind: 'pending', reason: 'unknown', candidateIds: [] };
}

/**
 * Pure read-only performer classifier shared with Metadata Backfill (`Issue #66 B4`).
 * Mirrors `evaluateManifestPerformers` rules without ever writing to SQLite tables.
 */
export function evaluatePerformerNamesReadOnly(
  db: DatabaseSync,
  rawActresses: readonly string[],
  options?: { readonly mediaId?: number | null | undefined },
): BackfillPerformerEvaluation {
  if (!Array.isArray(rawActresses) || rawActresses.length === 0 || !hasTable(db, 'tags')) {
    return { autoMatched: [], pending: [] };
  }

  const hasPerformerAliasesTable = hasTable(db, 'performer_aliases');
  const mediaId =
    typeof options?.mediaId === 'number' && Number.isSafeInteger(options.mediaId) && options.mediaId > 0
      ? options.mediaId
      : null;
  const mediaTagStmt =
    mediaId !== null && hasTable(db, 'media_tags')
      ? db.prepare('SELECT source FROM media_tags WHERE media_id = ? AND tag_id = ? LIMIT 1')
      : null;

  const seenNorms = new Set<string>();
  const autoMatched: BackfillPerformerAutoMatch[] = [];
  const pending: BackfillPerformerPending[] = [];

  for (const rawName of rawActresses) {
    if (typeof rawName !== 'string') continue;
    const trimmed = rawName.trim();
    const norm = normalizePerformerName(trimmed);
    if (!norm || seenNorms.has(norm)) continue;
    seenNorms.add(norm);

    const classification = classifyPerformerNameReadOnly(db, trimmed, norm, hasPerformerAliasesTable);
    if (classification.kind === 'auto') {
      const existing = mediaTagStmt
        ? (mediaTagStmt.get(mediaId!, classification.tagId) as { source: string } | undefined)
        : undefined;
      autoMatched.push({
        rawName: trimmed,
        normalizedName: norm,
        tagId: classification.tagId,
        tagName: classification.tagName,
        alreadyAssigned: existing !== undefined,
        alreadyManual: existing?.source === 'manual',
      });
    } else {
      pending.push({
        rawName: trimmed,
        normalizedName: norm,
        reason: classification.reason,
        candidateTags: hydrateCandidateTagsByIds(db, classification.candidateIds),
      });
    }
  }

  return { autoMatched, pending };
}
