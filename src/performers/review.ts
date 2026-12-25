import type { DatabaseSync } from 'node:sqlite';
import { hasTable } from '../db/introspect.ts';
import { normalizePerformerName } from '../domain/normalize.ts';
import {
  abort,
  assertNotArchived,
  bumpMediaRevision,
  requireTag,
  runMutation,
  type RunMutationOptions,
} from '../mutations/transaction.ts';
import {
  attachHumanConfirmedPerformerTag,
  resolveOrCreatePerformerTag,
  upsertPerformerAliasRow,
} from '../mutations/tag-write-helpers.ts';
import { buildNormalTagPreview } from '../tags/tag-preview.ts';
import type {
  ListPerformerReviewInput,
  ManifestPerformerPreview,
  PerformerAliasPolicy,
  PerformerPreviewEntry,
  PerformerResolutionMode,
  PerformerReviewItem,
  PerformerReviewReason,
  PerformerReviewStatus,
  PerformerSkippedEntry,
  PromotePerformerTagInput,
  PromotePerformerTagResult,
  ResolvePerformerReviewInput,
  ResolvePerformerReviewResult,
} from '../types.ts';
import {
  classifyPerformerNameReadOnly,
  hydrateCandidateTags,
} from './aliases.ts';

function mapReviewRow(db: DatabaseSync, row: Record<string, unknown>): PerformerReviewItem {
  return {
    id: Number(row.id),
    manifestId: row.manifest_id !== null && row.manifest_id !== undefined ? Number(row.manifest_id) : null,
    manifestFilename:
      row.manifest_filename !== null && row.manifest_filename !== undefined ? String(row.manifest_filename) : null,
    mediaId: row.media_id !== null && row.media_id !== undefined ? Number(row.media_id) : null,
    rawName: String(row.raw_name),
    normalizedName: String(row.normalized_name),
    reason: String(row.reason) as PerformerReviewReason,
    candidateTags: hydrateCandidateTags(db, String(row.candidate_tag_ids_json ?? '[]')),
    status: String(row.status) as PerformerReviewStatus,
    resolutionMode:
      row.resolution_mode !== null && row.resolution_mode !== undefined
        ? (String(row.resolution_mode) as PerformerResolutionMode)
        : null,
    resolvedTagId:
      row.resolved_tag_id !== null && row.resolved_tag_id !== undefined ? Number(row.resolved_tag_id) : null,
    resolvedTagName:
      row.resolved_tag_name !== null && row.resolved_tag_name !== undefined ? String(row.resolved_tag_name) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function getPerformerReviewItemById(db: DatabaseSync, reviewId: number): PerformerReviewItem | null {
  const row = db
    .prepare(
      `SELECT q.*, m.filename AS manifest_filename, t.name AS resolved_tag_name
       FROM performer_review_queue q
       LEFT JOIN ingestion_manifests m ON m.id = q.manifest_id
       LEFT JOIN tags t ON t.id = q.resolved_tag_id
       WHERE q.id = ?`,
    )
    .get(reviewId) as Record<string, unknown> | undefined;
  return row ? mapReviewRow(db, row) : null;
}

export function listPerformerReviewQueue(
  db: DatabaseSync,
  input?: ListPerformerReviewInput,
): PerformerReviewItem[] {
  const status = input?.status ?? 'pending';
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (status !== 'all') {
    where.push('q.status = ?');
    params.push(status);
  }
  if (input?.manifestId !== undefined) {
    where.push('q.manifest_id = ?');
    params.push(input.manifestId);
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT q.*, m.filename AS manifest_filename, t.name AS resolved_tag_name
       FROM performer_review_queue q
       LEFT JOIN ingestion_manifests m ON m.id = q.manifest_id
       LEFT JOIN tags t ON t.id = q.resolved_tag_id
       ${whereClause}
       ORDER BY q.updated_at DESC, q.id DESC`,
    )
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map((r) => mapReviewRow(db, r));
}

/**
 * Evaluate performer aliases for a manifest idempotently (`B1`, `B2`).
 * - Unique active `auto` rule -> `autoMatched` (`performer-rule`, confidence 1.0).
 * - Unknown / ambiguous (`>=2` active tags or `always_ask`) / `archived_target` -> upserted into `performer_review_queue` as `pending`.
 * - Existing human `resolved` (with active tag) and `skipped` queue decisions are preserved across re-evaluations.
 */
export function evaluateManifestPerformers(
  db: DatabaseSync,
  manifestId: number,
  options?: { readonly now?: (() => Date) | undefined; readonly readOnly?: boolean | undefined },
): ManifestPerformerPreview {
  const readOnly = Boolean(options?.readOnly);
  if (
    !hasTable(db, 'ingestion_manifests') ||
    !hasTable(db, 'performer_review_queue') ||
    !hasTable(db, 'performer_aliases')
  ) {
    return {
      manifestId,
      canCommit: false,
      autoMatched: [],
      humanResolved: [],
      skipped: [],
      skippedEntries: [],
      pendingReview: [],
      normalTags: [],
    };
  }
  const manifestRow = db
    .prepare('SELECT id, filename, actresses_json, tags_json, indexed_media_id FROM ingestion_manifests WHERE id = ?')
    .get(manifestId) as
    | { id: number; filename: string; actresses_json: string; tags_json: string; indexed_media_id: number | null }
    | undefined;

  if (!manifestRow) {
    return {
      manifestId,
      canCommit: false,
      autoMatched: [],
      humanResolved: [],
      skipped: [],
      skippedEntries: [],
      pendingReview: [],
      normalTags: [],
    };
  }

  let rawActresses: string[] = [];
  try {
    const parsed = JSON.parse(manifestRow.actresses_json || '[]');
    if (Array.isArray(parsed)) {
      rawActresses = parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    }
  } catch {
    rawActresses = [];
  }

  const ts = (options?.now ? options.now() : new Date()).toISOString();
  const indexedMediaId =
    manifestRow.indexed_media_id !== null && manifestRow.indexed_media_id !== undefined
      ? Number(manifestRow.indexed_media_id)
      : null;

  const isAlreadyManualOnMedia = (tagId: number): boolean => {
    if (indexedMediaId === null) return false;
    const row = db
      .prepare('SELECT source FROM media_tags WHERE media_id = ? AND tag_id = ? LIMIT 1')
      .get(indexedMediaId, tagId) as { source: string } | undefined;
    return row?.source === 'manual';
  };

  const seenNorms = new Set<string>();
  const autoMatched: PerformerPreviewEntry[] = [];
  const humanResolved: PerformerPreviewEntry[] = [];
  const skipped: string[] = [];
  const skippedEntries: PerformerSkippedEntry[] = [];
  const readOnlyPending: PerformerReviewItem[] = [];
  let nextSyntheticPendingId = -1;

  for (const rawName of rawActresses) {
    const trimmed = rawName.trim();
    const norm = normalizePerformerName(trimmed);
    if (!norm || seenNorms.has(norm)) continue;
    seenNorms.add(norm);

    const existingQueue = db
      .prepare(
        `SELECT q.*, t.name AS resolved_tag_name, t.archived_at AS resolved_tag_archived
         FROM performer_review_queue q
         LEFT JOIN tags t ON t.id = q.resolved_tag_id
         WHERE q.manifest_id = ? AND q.normalized_name = ?
         LIMIT 1`,
      )
      .get(manifestId, norm) as
      | (Record<string, unknown> & { resolved_tag_name?: string | null; resolved_tag_archived?: string | null })
      | undefined;

    if (existingQueue) {
      const qStatus = String(existingQueue.status) as PerformerReviewStatus;
      if (qStatus === 'skipped') {
        skipped.push(trimmed);
        skippedEntries.push({
          reviewId: Number(existingQueue.id),
          rawName: trimmed,
          normalizedName: norm,
        });
        continue;
      }
      if (qStatus === 'resolved' && existingQueue.resolved_tag_id !== null && existingQueue.resolved_tag_id !== undefined) {
        if (!existingQueue.resolved_tag_archived && existingQueue.resolved_tag_name) {
          const tagId = Number(existingQueue.resolved_tag_id);
          humanResolved.push({
            reviewId: Number(existingQueue.id),
            rawName: trimmed,
            normalizedName: norm,
            tagId,
            tagName: String(existingQueue.resolved_tag_name),
            source: 'manual',
            confidence: null,
            resolutionMode:
              existingQueue.resolution_mode !== null && existingQueue.resolution_mode !== undefined
                ? (String(existingQueue.resolution_mode) as PerformerResolutionMode)
                : 'bind_existing',
            alreadyManual: isAlreadyManualOnMedia(tagId),
          });
          continue;
        }
        // Previously resolved tag was archived -> reopen as pending remediation.
        if (!readOnly) {
          db.prepare(
            `UPDATE performer_review_queue
             SET status = 'pending', reason = 'archived_target', candidate_tag_ids_json = '[]',
                 resolution_mode = NULL, resolved_tag_id = NULL, updated_at = ?
             WHERE id = ?`,
          ).run(ts, Number(existingQueue.id));
        } else {
          readOnlyPending.push({
            id: Number(existingQueue.id),
            manifestId,
            manifestFilename: String(manifestRow.filename),
            mediaId: indexedMediaId,
            rawName: trimmed,
            normalizedName: norm,
            reason: 'archived_target',
            candidateTags: [],
            status: 'pending',
            resolutionMode: null,
            resolvedTagId: null,
            resolvedTagName: null,
            createdAt: String(existingQueue.created_at ?? ts),
            updatedAt: String(existingQueue.updated_at ?? ts),
          });
        }
        continue;
      }
    }

    const recordAutoMatch = (tagId: number, tagName: string): void => {
      if (!readOnly && existingQueue && String(existingQueue.status) === 'pending') {
        db.prepare('DELETE FROM performer_review_queue WHERE id = ?').run(Number(existingQueue.id));
      }
      autoMatched.push({
        reviewId: null,
        rawName: trimmed,
        normalizedName: norm,
        tagId,
        tagName,
        source: 'performer-rule',
        confidence: 1.0,
        resolutionMode: null,
        alreadyManual: isAlreadyManualOnMedia(tagId),
      });
    };

    const classification = classifyPerformerNameReadOnly(db, trimmed, norm, true);
    if (classification.kind === 'auto') {
      recordAutoMatch(classification.tagId, classification.tagName);
      continue;
    }

    const reason = classification.reason;
    const candidateIds = classification.candidateIds;

    if (!readOnly) {
      db.prepare(
        `INSERT INTO performer_review_queue
           (manifest_id, media_id, raw_name, normalized_name, reason, candidate_tag_ids_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(manifest_id, normalized_name) DO UPDATE SET
           raw_name = excluded.raw_name,
           reason = excluded.reason,
           candidate_tag_ids_json = excluded.candidate_tag_ids_json,
           status = 'pending',
           updated_at = excluded.updated_at`,
      ).run(manifestId, indexedMediaId, trimmed, norm, reason, JSON.stringify(candidateIds), ts, ts);
    } else {
      readOnlyPending.push({
        id: existingQueue ? Number(existingQueue.id) : nextSyntheticPendingId--,
        manifestId,
        manifestFilename: String(manifestRow.filename),
        mediaId: indexedMediaId,
        rawName: trimmed,
        normalizedName: norm,
        reason,
        candidateTags: hydrateCandidateTags(db, JSON.stringify(candidateIds)),
        status: 'pending',
        resolutionMode: null,
        resolvedTagId: null,
        resolvedTagName: null,
        createdAt: existingQueue ? String(existingQueue.created_at ?? ts) : ts,
        updatedAt: existingQueue ? String(existingQueue.updated_at ?? ts) : ts,
      });
    }
  }

  const pendingReview = readOnly ? readOnlyPending : listPerformerReviewQueue(db, { status: 'pending', manifestId });
  const normalTags = buildNormalTagPreview(db, manifestRow.tags_json);

  return {
    manifestId,
    canCommit: !readOnly && pendingReview.length === 0,
    autoMatched,
    humanResolved,
    skipped,
    skippedEntries,
    pendingReview,
    normalTags,
  };
}

/**
 * Resolve or modify a performer decision atomically inside `runMutation` (`B3`, `B4` Option B):
 * - Accepts either an existing `reviewId` OR `{ manifestId, rawName }` (upserted inside the same transaction
 *   so any validation/DB error rolls back completely with zero orphan queue rows).
 * - `bind_existing`: bind to an existing active tag, optionally persisting `performer_aliases`.
 * - `create_performer_tag`: create a new `kind = 'performer'` tag (or reuse active normalized match) and optionally save rule.
 * - `skip`: skip performer tagging for this manifest.
 * - If already linked to an indexed media item, attaches/promotes `media_tags(source='manual', confidence=NULL)`.
 */
export function resolvePerformerReview(
  db: DatabaseSync,
  input: ResolvePerformerReviewInput,
  options?: RunMutationOptions,
): ResolvePerformerReviewResult {
  const inputReviewId: number | null =
    input.reviewId !== undefined && Number.isInteger(input.reviewId) && input.reviewId > 0 ? input.reviewId : null;
  const inputManifestId = input.manifestId;
  const inputRawName = (input.rawName ?? '').trim();
  const inputNorm = normalizePerformerName(inputRawName);

  if (
    inputReviewId === null &&
    (!inputManifestId || !Number.isInteger(inputManifestId) || inputManifestId <= 0 || !inputNorm)
  ) {
    return { ok: false, code: 'INVALID_INPUT', message: 'Provide either reviewId or (manifestId + rawName).' };
  }

  let reviewNotFound = false;

  const outcome = runMutation(
    db,
    'performer_review.resolve',
    (env) => {
      let effectiveReviewId: number;
      if (inputReviewId !== null) {
        const existingCheck = env.db
          .prepare('SELECT id FROM performer_review_queue WHERE id = ?')
          .get(inputReviewId) as { id: number } | undefined;
        if (!existingCheck) {
          reviewNotFound = true;
          abort('TAG_NOT_FOUND', `Performer review item #${inputReviewId} not found.`);
        }
        effectiveReviewId = Number(existingCheck.id);
      } else {
        const manifestExists = env.db
          .prepare('SELECT id, indexed_media_id FROM ingestion_manifests WHERE id = ?')
          .get(inputManifestId!) as { id: number; indexed_media_id: number | null } | undefined;
        if (!manifestExists) {
          reviewNotFound = true;
          abort('TAG_NOT_FOUND', `Manifest #${inputManifestId} not found.`);
        }
        const upserted = env.db
          .prepare(
            `INSERT INTO performer_review_queue
               (manifest_id, media_id, raw_name, normalized_name, reason, candidate_tag_ids_json, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'unknown', '[]', 'pending', ?, ?)
             ON CONFLICT(manifest_id, normalized_name) DO UPDATE SET
               raw_name = excluded.raw_name,
               updated_at = excluded.updated_at
             RETURNING id`,
          )
          .get(
            inputManifestId!,
            manifestExists.indexed_media_id ?? null,
            inputRawName,
            inputNorm,
            env.now,
            env.now,
          ) as { id: number };
        effectiveReviewId = Number(upserted.id);
      }

      const row = env.db
        .prepare(
          `SELECT q.*, m.indexed_media_id AS manifest_indexed_media_id
           FROM performer_review_queue q
           LEFT JOIN ingestion_manifests m ON m.id = q.manifest_id
           WHERE q.id = ?`,
        )
        .get(effectiveReviewId) as Record<string, unknown> | undefined;
      if (!row) {
        reviewNotFound = true;
        abort('TAG_NOT_FOUND', `Performer review item #${effectiveReviewId} not found.`);
      }

      const rawName = String(row.raw_name);
      const normalizedName = String(row.normalized_name);
      const manifestId = row.manifest_id !== null && row.manifest_id !== undefined ? Number(row.manifest_id) : null;
      const targetMediaId =
        row.media_id !== null && row.media_id !== undefined
          ? Number(row.media_id)
          : row.manifest_indexed_media_id !== null && row.manifest_indexed_media_id !== undefined
            ? Number(row.manifest_indexed_media_id)
            : null;

      let resolvedTagId: number | null = null;
      let createdTagId: number | null = null;
      const rememberRule = input.rememberRule ?? input.mode !== 'skip';
      const rulePolicy: PerformerAliasPolicy = input.rulePolicy === 'always_ask' ? 'always_ask' : 'auto';

      if (input.mode === 'skip') {
        env.db
          .prepare(
            `UPDATE performer_review_queue
             SET status = 'skipped', resolution_mode = 'skip', resolved_tag_id = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(env.now, effectiveReviewId);
      } else if (input.mode === 'bind_existing') {
        if (!Number.isInteger(input.tagId) || (input.tagId ?? 0) <= 0) {
          abort('INVALID_INPUT', 'tagId is required for bind_existing.');
        }
        const tag = requireTag(env.db, input.tagId!);
        assertNotArchived(tag);
        resolvedTagId = tag.id;

        if (rememberRule) {
          upsertPerformerAliasRow(env, {
            normalizedName,
            rawAlias: rawName,
            tagId: resolvedTagId,
            policy: rulePolicy,
          });
        }

        env.db
          .prepare(
            `UPDATE performer_review_queue
             SET status = 'resolved', resolution_mode = 'bind_existing', resolved_tag_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(resolvedTagId, env.now, effectiveReviewId);
      } else if (input.mode === 'create_performer_tag') {
        const resolved = resolveOrCreatePerformerTag(env, input.newTagName ?? rawName, {
          requirePerformerKind: false,
          strictLabel: false,
        });
        resolvedTagId = resolved.tagId;
        createdTagId = resolved.created ? resolved.tagId : null;

        if (rememberRule) {
          upsertPerformerAliasRow(env, {
            normalizedName,
            rawAlias: rawName,
            tagId: resolvedTagId,
            policy: rulePolicy,
          });
        }

        env.db
          .prepare(
            `UPDATE performer_review_queue
             SET status = 'resolved', resolution_mode = 'create_performer_tag', resolved_tag_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(resolvedTagId, env.now, effectiveReviewId);
      } else {
        abort('INVALID_INPUT', `Unsupported resolution mode "${String(input.mode)}".`);
      }

      // Option B: human-confirmed performer resolution writes/promotes `source='manual'` when media is already indexed.
      if (targetMediaId !== null && resolvedTagId !== null) {
        attachHumanConfirmedPerformerTag(env, targetMediaId, resolvedTagId);
        bumpMediaRevision(env.db, targetMediaId);
      }

      return {
        payload: {
          reviewId: effectiveReviewId,
          manifestId,
          mediaId: targetMediaId,
          rawName,
          normalizedName,
          mode: input.mode,
          resolvedTagId,
          createdTagId,
          rememberRule,
          rulePolicy,
          confirmedByHuman: true,
          resultingSource: resolvedTagId !== null ? 'manual' : null,
        },
        result: { reviewId: effectiveReviewId, createdTagId },
      };
    },
    options,
  );

  if (!outcome.ok) {
    return {
      ok: false,
      code: reviewNotFound ? 'REVIEW_NOT_FOUND' : outcome.code,
      message: outcome.message,
    };
  }
  return {
    ok: true,
    item: getPerformerReviewItemById(db, outcome.reviewId),
    createdTagId: outcome.createdTagId,
  };
}

/**
 * Promote an auto-applied `performer-rule` association on a media item to `manual` (`B4`).
 */
export function promotePerformerTagToManual(
  db: DatabaseSync,
  input: PromotePerformerTagInput,
  options?: RunMutationOptions,
): PromotePerformerTagResult {
  const mediaId = Number.parseInt(String(input.mediaId), 10);
  if (!Number.isInteger(mediaId) || mediaId <= 0 || !Number.isInteger(input.tagId) || input.tagId <= 0) {
    return { ok: false, code: 'INVALID_INPUT', message: 'Invalid mediaId or tagId.' };
  }

  const outcome = runMutation(
    db,
    'media_tags.promote_to_manual',
    (env) => {
      const res = env.db
        .prepare(
          `UPDATE media_tags
           SET source = 'manual', confidence = NULL
           WHERE media_id = ? AND tag_id = ? AND source = 'performer-rule'`,
        )
        .run(mediaId, input.tagId);
      const promoted = Number(res.changes) > 0;
      if (promoted) {
        bumpMediaRevision(env.db, mediaId);
      }
      return {
        payload: { mediaId, tagId: input.tagId, promoted, confirmedByHuman: true },
        result: { promoted },
      };
    },
    options,
  );

  if (!outcome.ok) {
    return { ok: false, code: outcome.code, message: outcome.message };
  }
  return { ok: true, promoted: outcome.promoted };
}
