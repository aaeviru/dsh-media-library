/**
 * Pure string normalization and media-ID parsing helpers shared across Host and Client.
 * Contains zero `node:*` imports.
 */

/**
 * Deterministic normalization for normal tag names/aliases (`Issue #71`).
 * Intentionally non-NFKC (trim, collapse whitespace, lowercase) so stored tag keys stay stable.
 */
export function normalizeTagName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Deterministic normalization for performer names (`Issue #8 B1`):
 * - NFKC (normalizes fullwidth/halfwidth Latin, halfwidth Katakana, composed/decomposed Unicode)
 * - Strips control characters, collapses all whitespace (including fullwidth U+3000), trims, and case-folds.
 */
export function normalizePerformerName(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\s\u3000]+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Parse a string media identifier into a positive safe integer, or `null` if invalid.
 */
export function parsePositiveMediaId(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const numeric = Number(trimmed);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}
