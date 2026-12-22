import type { MediaRootConfig } from '../types.ts';

export type PathErrorCode = 'INVALID_PATH' | 'PATH_TRAVERSAL_REJECTED';

export type NormalizePathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly code: PathErrorCode; readonly message: string };

export type MediaRootPathErrorCode =
  | 'UNMAPPED_ROOT'
  | 'DISABLED_ROOT'
  | 'INVALID_UNC_ROOT'
  | 'INVALID_RELATIVE_PATH'
  | 'PATH_TRAVERSAL_REJECTED';

export type ResolveMediaRootPathResult =
  | {
      readonly ok: true;
      readonly root: MediaRootConfig;
      readonly canonicalRoot: string;
      readonly path: string;
      readonly normalizedRelativePath: string;
    }
  | {
      readonly ok: false;
      readonly code: MediaRootPathErrorCode;
      readonly message: string;
    };

export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  '.avi',
  '.mkv',
  '.mp4',
  '.mov',
  '.wmv',
  '.m4v',
  '.ts',
]);

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;

function isAbsoluteNormalizedPath(normalizedPath: string): boolean {
  return normalizedPath.startsWith('/') || WINDOWS_DRIVE_PREFIX_RE.test(normalizedPath);
}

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
 * Internal pure path normalizer, validator, and joiner for `dsh-media-library`.
 * Not exported: external callers must pick an explicit kind-specific entry point
 * (`normalizeUncRoot`, `normalizeAbsolutePath`, `normalizeRelativePath`,
 * `joinRelativePath`, `joinContainedPath`, or `resolveMediaRootPath`).
 */
function normalizePath(...parts: readonly string[]): NormalizePathResult {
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

/**
 * Check whether a raw path string carries a UNC/network-share prefix (`\\...` or `//...`),
 * including malformed network-prefixed strings so local-only guards (such as SQLite DB paths) fail closed.
 */
export function isNetworkSharePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  return trimmed.startsWith('\\\\') || trimmed.startsWith('//');
}

/**
 * Normalize and validate a UNC root or UNC subpath (`//server/share[/...]`, `\\server\share`, `\\?\UNC\...`).
 * Rejects Windows drive roots, POSIX paths, and relative paths.
 */
export function normalizeUncRoot(raw: string): NormalizePathResult {
  const res = normalizePath(raw);
  if (!res.ok) return res;
  if (!res.path.startsWith('//')) {
    return {
      ok: false,
      code: 'INVALID_PATH',
      message: `Root path must start with a UNC prefix: ${raw}`,
    };
  }
  return res;
}

/**
 * Normalize and validate an absolute filesystem path (UNC `//...`, Windows drive `C:/...`, or POSIX `/...`).
 * Rejects relative paths and empty strings.
 */
export function normalizeAbsolutePath(raw: string): NormalizePathResult {
  const res = normalizePath(raw);
  if (!res.ok) return res;
  if (!isAbsoluteNormalizedPath(res.path)) {
    return {
      ok: false,
      code: 'INVALID_PATH',
      message: `Path must be an absolute path (UNC, Windows drive, or POSIX root): ${raw}`,
    };
  }
  return res;
}

/**
 * Normalize and validate a relative path (rejecting leading `/`, UNC prefixes, and Windows drive prefixes).
 * Callers passing user-configured directory strings must `.trim()` the outer input first per CODING_STANDARDS §3.
 */
export function normalizeRelativePath(
  raw: string,
  options?: { readonly allowEmpty?: boolean; readonly label?: string },
): NormalizePathResult {
  const label = options?.label ?? 'Relative path';
  const res = normalizePath(raw);
  if (!res.ok) return res;
  if (res.path.length === 0) {
    if (options?.allowEmpty) return res;
    return { ok: false, code: 'INVALID_PATH', message: `${label} must be non-empty.` };
  }
  if (isAbsoluteNormalizedPath(res.path)) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `${label} must be a relative path without leading slash or drive letter: ${raw}`,
    };
  }
  return res;
}

/**
 * Join relative path segments (the first segment may be `''` for an optional empty subdirectory).
 * Rejects absolute paths, UNC prefixes, drive letters, and `.` / `..` traversal in every segment.
 */
export function joinRelativePath(...parts: readonly string[]): NormalizePathResult {
  if (parts.length === 0) {
    return { ok: false, code: 'INVALID_PATH', message: 'At least one relative path part is required.' };
  }
  const res = normalizePath(...parts);
  if (!res.ok) return res;
  if (isAbsoluteNormalizedPath(res.path)) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Relative path must not start with a root slash, UNC prefix, or drive letter: ${parts[0]}`,
    };
  }
  return res;
}

/**
 * Join one or more non-empty relative path segments strictly beneath an absolute base path
 * (UNC `//...`, Windows drive `C:/...`, or POSIX `/...`).
 */
export function joinContainedPath(base: string, ...relativeParts: readonly string[]): NormalizePathResult {
  if (relativeParts.length === 0) {
    return { ok: false, code: 'INVALID_PATH', message: 'At least one relative path part is required.' };
  }
  const baseRes = normalizeAbsolutePath(base);
  if (!baseRes.ok) return baseRes;
  return normalizePath(baseRes.path, ...relativeParts);
}

/**
 * Resolve an allowlisted MediaRoot + relative media path into a normalized UNC path.
 * Trims outer spaces on configured `canonicalUncRoot` and preserves raw `relativePath` segments verbatim.
 */
export function resolveMediaRootPath(params: {
  readonly roots: readonly MediaRootConfig[];
  readonly rootId: string;
  readonly relativePath: string;
  readonly dbRootEnabled?: number | null | undefined;
  readonly emptyRelativeMessage?: string | undefined;
}): ResolveMediaRootPathResult {
  const root = params.roots.find((r) => r.rootId === params.rootId);
  if (!root) {
    return { ok: false, code: 'UNMAPPED_ROOT', message: `Unknown media root ID: ${params.rootId}` };
  }
  const enabled =
    params.dbRootEnabled === undefined || params.dbRootEnabled === null
      ? root.enabled
      : root.enabled && params.dbRootEnabled === 1;
  if (!enabled) {
    return {
      ok: false,
      code: 'DISABLED_ROOT',
      message: `Media root '${params.rootId}' (${root.label}) is currently disabled.`,
    };
  }

  const normRoot = normalizeUncRoot(root.canonicalUncRoot.trim());
  if (!normRoot.ok) {
    return {
      ok: false,
      code: 'INVALID_UNC_ROOT',
      message: normRoot.message,
    };
  }
  const canonicalRoot = normRoot.path;

  if (!params.relativePath || params.relativePath.trim().length === 0) {
    return {
      ok: false,
      code: 'INVALID_RELATIVE_PATH',
      message: params.emptyRelativeMessage ?? 'Relative media path must be non-empty.',
    };
  }

  const joined = joinContainedPath(canonicalRoot, params.relativePath);
  if (!joined.ok) {
    return {
      ok: false,
      code: joined.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_RELATIVE_PATH',
      message: joined.message,
    };
  }

  const rootPrefix = canonicalRoot.endsWith('/') ? canonicalRoot : `${canonicalRoot}/`;
  return {
    ok: true,
    root,
    canonicalRoot,
    path: joined.path,
    normalizedRelativePath: joined.path.slice(rootPrefix.length),
  };
}
