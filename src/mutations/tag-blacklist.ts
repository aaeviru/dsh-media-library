import type { DatabaseSync } from 'node:sqlite'
import { hasTable } from '../db/introspect.ts'
import {
  buildMetadataTagRules,
  MAX_TAG_RULE_ENTRY_LENGTH,
  normalizeTagRuleKey,
  parseTagListConfig,
  type MetadataTagRules,
  type RawMetadataTagRulesConfig,
} from '../domain/metadata-tag-rules.ts'
import type {
  AddTagBlacklistResult,
  ArchiveAndBlacklistTagInput,
  ArchiveAndBlacklistTagResult,
  ClearTagBlacklistResult,
  MutationErrorCode,
  RemoveTagBlacklistInput,
  RemoveTagBlacklistResult,
  TagBlacklistEntry,
} from '../types.ts'
import {
  assertNotArchived,
  assertTagRevision,
  bumpTagRevision,
  requireTag,
  runMutation,
  unpinTopTagGroupIfPresent,
  type RunMutationOptions,
} from './transaction.ts'

function toBlacklistErrorCode(
  code: MutationErrorCode,
): 'INVALID_INPUT' | 'READ_ONLY_DEGRADED' | 'INTERNAL_ERROR' {
  if (code === 'INVALID_INPUT' || code === 'READ_ONLY_DEGRADED') return code
  return 'INTERNAL_ERROR'
}

export const LEGACY_BLACKLIST_META_KEY = 'legacy_blacklist_imported_value'

interface BlacklistRow {
  readonly id: number
  readonly raw_name: string
  readonly normalized_name: string
  readonly created_at: string
}

function toEntry(row: BlacklistRow): TagBlacklistEntry {
  return {
    id: Number(row.id),
    rawName: String(row.raw_name),
    normalizedName: String(row.normalized_name),
    createdAt: String(row.created_at),
  }
}

export function listTagBlacklist(db: DatabaseSync): TagBlacklistEntry[] {
  const rows = db
    .prepare(
      'SELECT id, raw_name, normalized_name, created_at FROM metadata_tag_blacklist ORDER BY created_at DESC, id DESC',
    )
    .all() as unknown as BlacklistRow[]
  return rows.map(toEntry)
}

function hasBlacklistTables(db: DatabaseSync): boolean {
  return hasTable(db, 'metadata_tag_blacklist') && hasTable(db, 'app_meta')
}

function readUnsyncedLegacyBlacklistEntries(db: DatabaseSync, legacyRaw: string | undefined): string[] {
  const parsed = parseTagListConfig(legacyRaw)
  if (parsed.length === 0) return []
  const canonicalKeys = [...new Set(parsed.map((name) => normalizeTagRuleKey(name)).filter(Boolean))].sort()
  if (canonicalKeys.length === 0) return []
  const fingerprint = canonicalKeys.join('\n')
  try {
    const existing = db
      .prepare('SELECT value FROM app_meta WHERE key = ?')
      .get(LEGACY_BLACKLIST_META_KEY) as { value: string } | undefined
    if (existing && existing.value === fingerprint) {
      return []
    }
  } catch {
    return parsed
  }
  return parsed
}

/**
 * Pure read-only blacklist listing for degraded or pre-v10 databases: merges committed SQLite
 * rows (when present) with any unsynced legacy config entries using negative synthetic IDs.
 */
export function readDegradedTagBlacklist(
  db: DatabaseSync,
  legacyRaw: string | undefined,
): TagBlacklistEntry[] {
  if (!hasBlacklistTables(db)) {
    const legacy = parseTagListConfig(legacyRaw)
    return legacy.map((rawName, idx) => ({
      id: -(idx + 1),
      rawName,
      normalizedName: normalizeTagRuleKey(rawName),
      createdAt: '',
    }))
  }
  const entries = listTagBlacklist(db)
  const existingKeys = new Set(entries.map((entry) => entry.normalizedName))
  const unsynced = readUnsyncedLegacyBlacklistEntries(db, legacyRaw)
  const extras: TagBlacklistEntry[] = []
  for (const rawName of unsynced) {
    const norm = normalizeTagRuleKey(rawName)
    if (!norm || existingKeys.has(norm)) continue
    existingKeys.add(norm)
    extras.push({ id: -(extras.length + 1), rawName, normalizedName: norm, createdAt: '' })
  }
  return [...entries, ...extras]
}

/**
 * Resolve effective `MetadataTagRules` from SQLite `metadata_tag_blacklist` plus default tag config.
 * When `readOnly` is false, syncs any changed legacy `metadataTagBlacklist` config into SQLite first;
 * when `readOnly` is true, merges unsynced legacy entries in memory without writing.
 */
export function resolveEffectiveMetadataTagRules(
  db: DatabaseSync,
  rawConfig: RawMetadataTagRulesConfig,
  options?: { readonly readOnly?: boolean | undefined; readonly now?: (() => Date) | undefined },
): MetadataTagRules {
  if (!hasBlacklistTables(db)) {
    return buildMetadataTagRules(rawConfig)
  }
  const readOnly = Boolean(options?.readOnly)
  if (!readOnly) {
    syncLegacyConfigBlacklist(db, rawConfig.metadataTagBlacklist, { now: options?.now })
  }
  const dbNames = listTagBlacklist(db).map((entry) => entry.rawName)
  const unsyncedLegacy = readOnly
    ? readUnsyncedLegacyBlacklistEntries(db, rawConfig.metadataTagBlacklist)
    : []
  return buildMetadataTagRules({
    fc2DefaultTags: rawConfig.fc2DefaultTags,
    avWikiDefaultTags: rawConfig.avWikiDefaultTags,
    metadataTagBlacklist: [...dbNames, ...unsyncedLegacy].join('\n'),
  })
}

export function addTagBlacklistEntries(
  db: DatabaseSync,
  rawNames: readonly string[],
  options?: RunMutationOptions,
): AddTagBlacklistResult {
  if (!Array.isArray(rawNames)) {
    return { ok: false, code: 'INVALID_INPUT', message: 'names must be an array of strings.' }
  }

  const parsed: Array<{ rawName: string; normalizedName: string }> = []
  const seenKeys = new Set<string>()
  for (const raw of rawNames) {
    if (typeof raw !== 'string') continue
    for (const cleaned of parseTagListConfig(raw)) {
      if (cleaned.length > MAX_TAG_RULE_ENTRY_LENGTH) {
        return {
          ok: false,
          code: 'INVALID_INPUT',
          message: `Blacklist tag entry exceeds maximum length (${MAX_TAG_RULE_ENTRY_LENGTH}).`,
        }
      }
      const key = normalizeTagRuleKey(cleaned)
      if (!key || seenKeys.has(key)) continue
      seenKeys.add(key)
      parsed.push({ rawName: cleaned, normalizedName: key })
    }
  }

  if (parsed.length === 0) {
    return { ok: false, code: 'INVALID_INPUT', message: 'Please provide at least one non-empty tag name.' }
  }

  const outcome = runMutation(
    db,
    'metadata_blacklist.add',
    ({ db: txDb, now }) => {
      const insertStmt = txDb.prepare(
        'INSERT OR IGNORE INTO metadata_tag_blacklist (raw_name, normalized_name, created_at) VALUES (?, ?, ?)',
      )
      const selectStmt = txDb.prepare(
        'SELECT id, raw_name, normalized_name, created_at FROM metadata_tag_blacklist WHERE normalized_name = ?',
      )
      const added: TagBlacklistEntry[] = []
      let alreadyPresentCount = 0

      for (const item of parsed) {
        const res = insertStmt.run(item.rawName, item.normalizedName, now)
        if (Number(res.changes) > 0) {
          const row = selectStmt.get(item.normalizedName) as unknown as BlacklistRow | undefined
          if (row) added.push(toEntry(row))
        } else {
          alreadyPresentCount += 1
        }
      }

      return {
        payload: {
          addedNames: added.map((e) => e.rawName),
          alreadyPresentCount,
        },
        result: {
          added,
          addedCount: added.length,
          alreadyPresentCount,
          entries: listTagBlacklist(txDb),
        },
      }
    },
    options,
  )

  if (!outcome.ok) {
    return { ok: false, code: toBlacklistErrorCode(outcome.code), message: outcome.message }
  }
  return {
    ok: true,
    added: outcome.added,
    addedCount: outcome.addedCount,
    alreadyPresentCount: outcome.alreadyPresentCount,
    entries: outcome.entries,
  }
}

export function removeTagBlacklistEntry(
  db: DatabaseSync,
  input: RemoveTagBlacklistInput,
  options?: RunMutationOptions,
): RemoveTagBlacklistResult {
  const hasId = typeof input?.id === 'number' && Number.isSafeInteger(input.id) && input.id > 0
  const rawName = typeof input?.rawName === 'string' ? input.rawName.trim() : ''
  const normKey = rawName ? normalizeTagRuleKey(rawName) : ''

  if (!hasId && !normKey) {
    return { ok: false, code: 'INVALID_INPUT', message: 'Either a valid id or rawName is required.' }
  }

  const outcome = runMutation(
    db,
    'metadata_blacklist.remove',
    ({ db: txDb }) => {
      let removedCount = 0
      if (hasId) {
        const res = txDb.prepare('DELETE FROM metadata_tag_blacklist WHERE id = ?').run(input.id!)
        removedCount = Number(res.changes)
      } else {
        const res = txDb
          .prepare('DELETE FROM metadata_tag_blacklist WHERE normalized_name = ?')
          .run(normKey)
        removedCount = Number(res.changes)
      }
      return {
        payload: hasId ? { id: input.id, removedCount } : { rawName, normalizedName: normKey, removedCount },
        result: {
          removedCount,
          entries: listTagBlacklist(txDb),
        },
      }
    },
    options,
  )

  if (!outcome.ok) {
    return { ok: false, code: toBlacklistErrorCode(outcome.code), message: outcome.message }
  }
  return {
    ok: true,
    removedCount: outcome.removedCount,
    entries: outcome.entries,
  }
}

export function clearTagBlacklist(
  db: DatabaseSync,
  options?: RunMutationOptions,
): ClearTagBlacklistResult {
  const outcome = runMutation(
    db,
    'metadata_blacklist.clear',
    ({ db: txDb }) => {
      const res = txDb.prepare('DELETE FROM metadata_tag_blacklist').run()
      const removedCount = Number(res.changes)
      return {
        payload: { removedCount },
        result: {
          removedCount,
          entries: [] as TagBlacklistEntry[],
        },
      }
    },
    options,
  )

  if (!outcome.ok) {
    return {
      ok: false,
      code: outcome.code === 'READ_ONLY_DEGRADED' ? 'READ_ONLY_DEGRADED' : 'INTERNAL_ERROR',
      message: outcome.message,
    }
  }
  return {
    ok: true,
    removedCount: outcome.removedCount,
    entries: outcome.entries,
  }
}

/**
 * One-time / change-keyed import of legacy `metadataTagBlacklist` plugin config into SQLite.
 * Stores the canonical sorted normalized key list in `app_meta` so removing an entry from
 * SQLite never resurrects it on subsequent reads while legacy config stays unchanged.
 */
export function syncLegacyConfigBlacklist(
  db: DatabaseSync,
  legacyRawConfig: string | null | undefined,
  options?: RunMutationOptions,
): { readonly importedCount: number } {
  const parsed = parseTagListConfig(legacyRawConfig)
  if (parsed.length === 0) {
    return { importedCount: 0 }
  }
  const canonicalKeys = [...new Set(parsed.map((name) => normalizeTagRuleKey(name)).filter(Boolean))].sort()
  if (canonicalKeys.length === 0) {
    return { importedCount: 0 }
  }
  const fingerprint = canonicalKeys.join('\n')

  const existing = db
    .prepare('SELECT value FROM app_meta WHERE key = ?')
    .get(LEGACY_BLACKLIST_META_KEY) as { value: string } | undefined
  if (existing && existing.value === fingerprint) {
    return { importedCount: 0 }
  }

  const outcome = runMutation(
    db,
    'metadata_blacklist.import_legacy',
    ({ db: txDb, now }) => {
      const insertStmt = txDb.prepare(
        'INSERT OR IGNORE INTO metadata_tag_blacklist (raw_name, normalized_name, created_at) VALUES (?, ?, ?)',
      )
      let importedCount = 0
      for (const rawName of parsed) {
        const key = normalizeTagRuleKey(rawName)
        if (!key) continue
        const res = insertStmt.run(rawName, key, now)
        if (Number(res.changes) > 0) importedCount += 1
      }
      txDb
        .prepare(
          `INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(LEGACY_BLACKLIST_META_KEY, fingerprint, now)

      return {
        payload: { importedCount, legacyCount: parsed.length },
        result: { importedCount },
      }
    },
    options,
  )

  return outcome.ok ? { importedCount: outcome.importedCount } : { importedCount: 0 }
}

export function archiveAndBlacklistTag(
  db: DatabaseSync,
  input: ArchiveAndBlacklistTagInput,
  options?: RunMutationOptions,
): ArchiveAndBlacklistTagResult {
  return runMutation(
    db,
    'tag.archive_and_blacklist',
    (env) => {
      const tag = requireTag(env.db, input?.tagId)
      assertTagRevision(tag, input?.expectedRevision)
      assertNotArchived(tag)

      let detachedMediaCount = 0
      if (input?.detachFromMedia === true) {
        const mediaRows = env.db
          .prepare('SELECT media_id FROM media_tags WHERE tag_id = ?')
          .all(tag.id) as Array<{ media_id: number }>
        if (mediaRows.length > 0) {
          env.db.prepare('DELETE FROM media_tags WHERE tag_id = ?').run(tag.id)
          const bumpMediaStmt = env.db.prepare('UPDATE media_files SET revision = revision + 1 WHERE id = ?')
          for (const row of mediaRows) {
            bumpMediaStmt.run(row.media_id)
          }
          detachedMediaCount = mediaRows.length
        }
      }

      env.db.prepare('UPDATE tags SET archived_at = ? WHERE id = ?').run(env.now, tag.id)
      unpinTopTagGroupIfPresent(env.db, tag.id)
      const revision = bumpTagRevision(env, tag.id)

      let addedToBlacklist = false
      const norm = normalizeTagRuleKey(tag.name)
      if (norm) {
        const res = env.db
          .prepare(
            'INSERT OR IGNORE INTO metadata_tag_blacklist (raw_name, normalized_name, created_at) VALUES (?, ?, ?)',
          )
          .run(tag.name, norm, env.now)
        addedToBlacklist = Number(res.changes) > 0
      }

      return {
        payload: {
          tagId: tag.id,
          tagName: tag.name,
          revision,
          detachFromMedia: Boolean(input?.detachFromMedia),
          detachedMediaCount,
          addedToBlacklist,
        },
        result: {
          tagId: tag.id,
          revision,
          detachedMediaCount,
          addedToBlacklist,
          entries: listTagBlacklist(env.db),
        },
      }
    },
    options,
  )
}
