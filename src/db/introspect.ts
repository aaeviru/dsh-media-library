import type { DatabaseSync } from 'node:sqlite'

const SAFE_SQLITE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Validate a SQLite table or column identifier before interpolating into PRAGMA / DDL / COUNT queries
 * where SQLite does not support bound parameters.
 */
export function assertSqliteIdentifier(name: string): string {
  if (!SAFE_SQLITE_IDENT_RE.test(name)) {
    throw new Error(`Invalid SQLite identifier: "${name}"`)
  }
  return name
}

/**
 * Check whether a user or schema table exists in `sqlite_master`.
 */
export function hasTable(db: DatabaseSync, tableName: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  )
}

/**
 * Return all non-internal SQLite tables (`name NOT GLOB 'sqlite_*'`) sorted alphabetically.
 */
export function listUserTables(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name ASC")
    .all() as Array<{ name: string }>
  return rows.map(row => String(row.name))
}

/**
 * Return the set of column names declared on `tableName` (empty set if table does not exist).
 */
export function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const safeName = assertSqliteIdentifier(tableName)
  const rows = db.prepare(`PRAGMA table_info("${safeName}")`).all() as Array<{ name: string }>
  return new Set(rows.map(row => String(row.name)))
}

/**
 * Check whether `columnName` exists on `tableName`.
 */
export function hasColumn(db: DatabaseSync, tableName: string, columnName: string): boolean {
  return getTableColumns(db, tableName).has(columnName)
}
