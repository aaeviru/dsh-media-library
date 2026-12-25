import type { DatabaseSync } from 'node:sqlite';
import { normalizePerformerName, normalizeTagName } from '../domain/normalize.ts';
import type {
  ApplyMediaBackfillInput,
  IngestionTask,
  MergeTagsInput,
  ResolvePerformerReviewInput,
} from '../types.ts';
import { listFrozenIngestionManifests } from './manifest-store.ts';
import { findManifestTask } from './task-queue.ts';

/**
 * Locate any running ingestion task whose frozen manifest references either tag involved in a merge
 * (via normal tags, performer alias rules, or resolved performer review decisions).
 */
export function findTagMergeFreezeTask(db: DatabaseSync, input: MergeTagsInput): IngestionTask | null {
  const ids = [input.sourceTagId, input.targetTagId];
  const tagNames = db
    .prepare(
      `SELECT normalized_name AS name FROM tags WHERE id IN (?, ?)
       UNION SELECT normalized_alias AS name FROM tag_aliases WHERE tag_id IN (?, ?)`,
    )
    .all(...ids, ...ids) as Array<{ name: string }>;
  const names = new Set(tagNames.map((row) => row.name));
  const aliases = db
    .prepare('SELECT normalized_name FROM performer_aliases WHERE tag_id IN (?, ?)')
    .all(...ids) as Array<{ normalized_name: string }>;
  for (const manifest of listFrozenIngestionManifests(db)) {
    const normalTag = manifest.tags.some(
      (tag) =>
        (tag.tagId !== undefined && ids.includes(tag.tagId)) ||
        names.has(normalizeTagName(tag.name)),
    );
    const performerRule = manifest.actresses.some((name) =>
      aliases.some((alias) => alias.normalized_name === normalizePerformerName(name)),
    );
    const performerDecision = db
      .prepare(
        `SELECT 1 FROM performer_review_queue
         WHERE manifest_id = ? AND resolved_tag_id IN (?, ?) AND status = 'resolved' LIMIT 1`,
      )
      .get(manifest.id, ...ids);
    if (normalTag || performerRule || performerDecision) {
      return findManifestTask(db, manifest.id);
    }
  }
  return null;
}

/** Locate any running ingestion task whose frozen manifest references `rawName` in `actresses`. */
export function findPerformerRuleFreezeTask(db: DatabaseSync, rawName: string): IngestionTask | null {
  const name = normalizePerformerName(rawName);
  for (const manifest of listFrozenIngestionManifests(db)) {
    if (manifest.actresses.some((a) => normalizePerformerName(a) === name)) {
      return findManifestTask(db, manifest.id);
    }
  }
  return null;
}

/** Locate any running ingestion task blocking deletion of a `performer_aliases` row. */
export function findPerformerAliasDeleteFreezeTask(db: DatabaseSync, aliasId: number): IngestionTask | null {
  const alias = db
    .prepare('SELECT raw_alias FROM performer_aliases WHERE id = ?')
    .get(aliasId) as { raw_alias: string } | undefined;
  return alias ? findPerformerRuleFreezeTask(db, alias.raw_alias) : null;
}

/** Locate any running ingestion task blocking resolution of a performer review item or remembered rule. */
export function findPerformerReviewFreezeTask(
  db: DatabaseSync,
  input: ResolvePerformerReviewInput,
): IngestionTask | null {
  const review = input.reviewId
    ? (db
        .prepare('SELECT manifest_id, raw_name FROM performer_review_queue WHERE id = ?')
        .get(input.reviewId) as { manifest_id: number; raw_name: string } | undefined)
    : undefined;
  const manifestId = review?.manifest_id ?? input.manifestId;
  const active = manifestId ? findManifestTask(db, manifestId) : null;
  const ruleTask =
    input.rememberRule && input.mode !== 'skip'
      ? findPerformerRuleFreezeTask(db, review?.raw_name ?? input.rawName ?? '')
      : null;
  return active ?? ruleTask;
}

/** Locate any running ingestion task blocking remembered performer rules submitted by Backfill. */
export function findBackfillPerformerFreezeTask(
  db: DatabaseSync,
  decisions: ApplyMediaBackfillInput['performerDecisions'],
): IngestionTask | null {
  if (!Array.isArray(decisions)) return null;
  for (const decision of decisions) {
    if (
      decision &&
      typeof decision === 'object' &&
      decision.mode !== 'skip' &&
      decision.mode !== 'auto' &&
      decision.rememberRule === true &&
      typeof decision.rawName === 'string' &&
      decision.rawName.trim().length > 0
    ) {
      const active = findPerformerRuleFreezeTask(db, decision.rawName);
      if (active) return active;
    }
  }
  return null;
}
