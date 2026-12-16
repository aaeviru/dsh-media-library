import type { DatabaseSync } from 'node:sqlite'
import type { PerformerAliasPolicy, TagKind } from '../types.ts'
import { VALID_TAG_KINDS } from './tag-groups.ts'
import { abort, cleanLabel, normalizeLabel, type MutationEnv } from './transaction.ts'

export interface ActiveTagMatch {
  readonly id: number
  readonly name: string
  readonly kind: TagKind
}

export interface ResolveOrCreateCustomTagOptions {
  readonly strictLabel?: boolean | undefined
  readonly createKind?: TagKind | undefined
}

export interface ResolvedCustomTag {
  readonly tagId: number
  readonly created: boolean
}

export interface ResolveOrCreatePerformerTagOptions {
  readonly requirePerformerKind?: boolean | undefined
  readonly strictLabel?: boolean | undefined
}

export interface ResolvedPerformerTag {
  readonly tagId: number
  readonly tagName: string
  readonly created: boolean
}

export interface UpsertPerformerAliasRowParams {
  readonly normalizedName: string
  readonly rawAlias: string
  readonly tagId: number
  readonly policy: PerformerAliasPolicy
  readonly note?: string | undefined
}

/**
 * Look up an active (non-archived) tag by normalized canonical name, falling back to an active
 * `tag_aliases` match ordered deterministically by lowest `tags.id`.
 */
export function findActiveTagByNameOrAlias(db: DatabaseSync, normalizedName: string): ActiveTagMatch | undefined {
  if (!normalizedName) return undefined
  const direct = db
    .prepare('SELECT id, name, kind FROM tags WHERE normalized_name = ? AND archived_at IS NULL LIMIT 1')
    .get(normalizedName) as { id: number; name: string; kind: string } | undefined
  if (direct) {
    return {
      id: Number(direct.id),
      name: String(direct.name),
      kind: String(direct.kind || 'custom') as TagKind,
    }
  }

  const viaAlias = db
    .prepare(
      `SELECT tg.id, tg.name, tg.kind
       FROM tag_aliases ta
       JOIN tags tg ON tg.id = ta.tag_id
       WHERE ta.normalized_alias = ? AND tg.archived_at IS NULL
       ORDER BY tg.id ASC
       LIMIT 1`,
    )
    .get(normalizedName) as { id: number; name: string; kind: string } | undefined
  return viaAlias
    ? {
        id: Number(viaAlias.id),
        name: String(viaAlias.name),
        kind: String(viaAlias.kind || 'custom') as TagKind,
      }
    : undefined
}

/**
 * Resolve an active tag by name/alias or create a new tag (defaulting to `kind = 'custom'`,
 * or `options.createKind` when creating a new structured tag such as `seller` or `studio`)
 * inside an active mutation transaction. Reuses matched active tags without mutating their `kind`.
 * Aborts with `TAG_ARCHIVED` if the normalized name belongs to an archived tag.
 */
export function resolveOrCreateCustomTag(
  env: MutationEnv,
  rawName: string,
  options?: ResolveOrCreateCustomTagOptions,
): ResolvedCustomTag {
  const tagName = options?.strictLabel
    ? cleanLabel(rawName, 'Tag name')
    : typeof rawName === 'string'
      ? rawName.trim()
      : ''
  const tagNorm = normalizeLabel(tagName)
  if (!tagNorm) {
    abort('INVALID_INPUT', 'Tag name cannot be empty.')
  }

  const createKind: TagKind = options?.createKind ?? 'custom'
  if (!VALID_TAG_KINDS.has(createKind)) {
    abort('INVALID_INPUT', `Invalid tag kind: ${String(createKind)}`)
  }

  const existing = findActiveTagByNameOrAlias(env.db, tagNorm)
  if (existing) {
    return { tagId: existing.id, created: false }
  }

  const archived = env.db
    .prepare('SELECT id, name FROM tags WHERE normalized_name = ? AND archived_at IS NOT NULL LIMIT 1')
    .get(tagNorm) as { id: number; name: string } | undefined
  if (archived) {
    abort('TAG_ARCHIVED', `Tag "${tagName}" is archived; restore it or choose another tag.`)
  }

  const res = env.db
    .prepare(
      `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, 1)`,
    )
    .run(tagName, tagNorm, createKind, env.now, env.now)
  return { tagId: Number(res.lastInsertRowid), created: true }
}

/**
 * Resolve an existing active tag by normalized name or create a new `kind = 'performer'` tag
 * inside an active mutation transaction. Aborts with `TAG_NAME_CONFLICT` on archived matches or
 * (when `requirePerformerKind` is set) non-performer kind collisions.
 */
export function resolveOrCreatePerformerTag(
  env: MutationEnv,
  rawName: string,
  options?: ResolveOrCreatePerformerTagOptions,
): ResolvedPerformerTag {
  const tagName = options?.strictLabel
    ? cleanLabel(rawName, 'Performer tag name')
    : typeof rawName === 'string'
      ? rawName.trim()
      : ''
  const tagNorm = normalizeLabel(tagName)
  if (!tagNorm) {
    abort('INVALID_INPUT', 'Performer tag name cannot be empty.')
  }

  const existing = env.db
    .prepare('SELECT id, kind, archived_at FROM tags WHERE normalized_name = ? LIMIT 1')
    .get(tagNorm) as { id: number; kind: string; archived_at: string | null } | undefined
  if (existing) {
    if (existing.archived_at !== null) {
      abort('TAG_NAME_CONFLICT', `Tag "${tagName}" exists as an archived tag; restore or bind another tag.`)
    }
    if (options?.requirePerformerKind && existing.kind !== 'performer') {
      abort(
        'TAG_NAME_CONFLICT',
        `Tag "${tagName}" already exists with kind "${existing.kind}"; choose "Bind Existing" instead of creating a new performer tag.`,
      )
    }
    return { tagId: Number(existing.id), tagName, created: false }
  }

  const res = env.db
    .prepare(
      `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at, revision)
       VALUES (?, ?, 'performer', ?, ?, 1)`,
    )
    .run(tagName, tagNorm, env.now, env.now)
  return { tagId: Number(res.lastInsertRowid), tagName, created: true }
}

/**
 * Upsert a `performer_aliases` rule and return the row id. When `note` is omitted, inserts `''`
 * for new rows and preserves existing `note` on conflict updates.
 */
export function upsertPerformerAliasRow(env: MutationEnv, params: UpsertPerformerAliasRowParams): number {
  if (!params.normalizedName) {
    abort('INVALID_INPUT', 'Performer alias cannot be empty.')
  }

  const row =
    params.note !== undefined
      ? (env.db
          .prepare(
            `INSERT INTO performer_aliases (normalized_name, raw_alias, tag_id, policy, note, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(normalized_name, tag_id) DO UPDATE SET
               raw_alias = excluded.raw_alias,
               policy = excluded.policy,
               note = excluded.note,
               updated_at = excluded.updated_at
             RETURNING id`,
          )
          .get(
            params.normalizedName,
            params.rawAlias,
            params.tagId,
            params.policy,
            params.note,
            env.now,
            env.now,
          ) as { id: number })
      : (env.db
          .prepare(
            `INSERT INTO performer_aliases (normalized_name, raw_alias, tag_id, policy, note, created_at, updated_at)
             VALUES (?, ?, ?, ?, '', ?, ?)
             ON CONFLICT(normalized_name, tag_id) DO UPDATE SET
               raw_alias = excluded.raw_alias,
               policy = excluded.policy,
               updated_at = excluded.updated_at
             RETURNING id`,
          )
          .get(
            params.normalizedName,
            params.rawAlias,
            params.tagId,
            params.policy,
            env.now,
            env.now,
          ) as { id: number })

  return Number(row.id)
}
