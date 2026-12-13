const SAFE_HTTP_URL_RE = /^https?:\/\//i;

/**
 * Validate that a candidate URL uses an explicit `http://` or `https://` scheme
 * and parses as a valid WHATWG URL, blocking `javascript:`, `file:`, `data:`,
 * scheme-relative, and malformed URLs before rendering external links.
 */
export function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!SAFE_HTTP_URL_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
