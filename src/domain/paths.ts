export type PathErrorCode = 'INVALID_PATH' | 'PATH_TRAVERSAL_REJECTED';

export type NormalizePathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly code: PathErrorCode; readonly message: string };

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;

function appendSegments(
  rawPart: string,
  body: string,
  segments: string[],
  emptyMsg: string,
): { readonly ok: true } | { readonly ok: false; readonly code: PathErrorCode; readonly message: string } {
  for (const seg of body.split('/')) {
    if (seg.length === 0) {
      return { ok: false, code: 'INVALID_PATH', message: `${emptyMsg}: ${rawPart}` };
    }
    if (seg === '.' || seg === '..') {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `Path must not contain '.' or '..' segments: ${rawPart}`,
      };
    }
    if (seg.trim().length === 0) {
      return {
        ok: false,
        code: 'INVALID_PATH',
        message: `Path must not contain whitespace-only segments: ${rawPart}`,
      };
    }
    segments.push(seg);
  }
  return { ok: true };
}

/**
 * Single pure path normalizer, validator, and joiner for `dsh-media-library`.
 * Accepts Windows (`\`) and POSIX (`/`) separators on input, always outputs `/`,
 * preserves original case and raw non-blank segment spaces, and enforces strict
 * containment of every subsequent `parts[i]` (`i >= 1`) beneath `parts[0]`.
 */
export function normalizePath(...parts: readonly string[]): NormalizePathResult {
  if (parts.length === 0) {
    return { ok: false, code: 'INVALID_PATH', message: 'At least one path part is required.' };
  }

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (typeof part !== 'string') {
      return { ok: false, code: 'INVALID_PATH', message: `Path part at index ${i} must be a string.` };
    }
    if (part.includes('\0')) {
      return { ok: false, code: 'INVALID_PATH', message: 'Path must not contain NUL bytes.' };
    }
  }

  const raw0 = parts[0]!;
  const p0 = raw0.replace(/\\/g, '/');
  let prefix = '';
  const segments: string[] = [];

  if (p0.startsWith('//')) {
    prefix = '//';
    const lower0 = p0.toLowerCase();
    if (lower0 === '//?/unc') {
      return { ok: false, code: 'INVALID_PATH', message: `UNC path must include both server and share name: ${raw0}` };
    }
    if ((lower0.startsWith('//?/') && !lower0.startsWith('//?/unc/')) || lower0.startsWith('//./') || lower0 === '//?' || lower0 === '//.') {
      return { ok: false, code: 'INVALID_PATH', message: `Device or extended non-UNC path is not a valid UNC root: ${raw0}` };
    }
    let body = lower0.startsWith('//?/unc/') ? p0.slice('//?/unc/'.length) : p0.slice(2);
    if (body.startsWith('/')) {
      return { ok: false, code: 'INVALID_PATH', message: `Invalid extra leading slash in UNC path: ${raw0}` };
    }
    if (body.endsWith('/')) body = body.slice(0, -1);
    if (body.length === 0) {
      return { ok: false, code: 'INVALID_PATH', message: `UNC path must include both server and share name: ${raw0}` };
    }
    const appended = appendSegments(raw0, body, segments, 'UNC path must not contain empty segments');
    if (!appended.ok) return appended;
    if (segments.length < 2) {
      return { ok: false, code: 'INVALID_PATH', message: `UNC path must include both server and share name: ${raw0}` };
    }
    if (segments[0]!.includes(':') || segments[1]!.includes(':')) {
      return { ok: false, code: 'INVALID_PATH', message: `UNC server and share names must not contain colons: ${raw0}` };
    }
  } else if (WINDOWS_DRIVE_PREFIX_RE.test(p0)) {
    if (p0[2] !== '/') {
      return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: `Drive-relative paths are not allowed: ${raw0}` };
    }
    prefix = `${p0[0]}:/`;
    let body = p0.slice(3);
    if (body.startsWith('/')) {
      return { ok: false, code: 'INVALID_PATH', message: `Path must not contain empty segments: ${raw0}` };
    }
    if (body.endsWith('/')) body = body.slice(0, -1);
    if (body.length > 0) {
      const appended = appendSegments(raw0, body, segments, 'Path must not contain empty segments');
      if (!appended.ok) return appended;
    }
  } else if (p0.startsWith('/')) {
    prefix = '/';
    let body = p0.slice(1);
    if (body.endsWith('/')) body = body.slice(0, -1);
    if (body.length > 0) {
      const appended = appendSegments(raw0, body, segments, 'Path must not contain empty segments');
      if (!appended.ok) return appended;
    }
  } else if (p0.length > 0) {
    if (p0.trim().length === 0) {
      return { ok: false, code: 'INVALID_PATH', message: 'Relative path must not be whitespace-only.' };
    }
    const appended = appendSegments(raw0, p0, segments, 'Relative path must not contain empty segments or trailing slashes');
    if (!appended.ok) return appended;
  }

  for (let i = 1; i < parts.length; i++) {
    const raw = parts[i]!;
    if (raw === '') {
      return {
        ok: false,
        code: 'INVALID_PATH',
        message: 'Relative path part must not be empty.',
      };
    }
    if (raw.trim().length === 0) {
      return { ok: false, code: 'INVALID_PATH', message: 'Path segment must not be whitespace-only.' };
    }
    const p = raw.replace(/\\/g, '/');
    if (p.startsWith('/') || WINDOWS_DRIVE_PREFIX_RE.test(p)) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `Relative path part must not start with a root slash, UNC prefix, or drive letter: ${raw}`,
      };
    }
    const appended = appendSegments(raw, p, segments, 'Relative path part must not contain empty segments or trailing slashes');
    if (!appended.ok) return appended;
  }

  return { ok: true, path: `${prefix}${segments.join('/')}` };
}
