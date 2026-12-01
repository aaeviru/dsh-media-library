import path from 'node:path';
import {
  parseCanonicalUncRoot,
  type MediaActionErrorCode,
  type MediaRootConfig,
} from './types.ts';

export type UncResolutionResult =
  | {
      ok: true;
      canonicalRoot: string;
      normalizedRelativePath: string;
      resolvedUncPath: string;
    }
  | {
      ok: false;
      code: MediaActionErrorCode;
      message: string;
    };

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;

/**
 * Validates and normalizes a canonical Windows UNC root path (`\\server\share` or `\\server\share\subpath`).
 * Delegates directly to the pure shared `parseCanonicalUncRoot` helper in `src/types.ts`.
 */
export function normalizeCanonicalUncRoot(rawRoot: string): {
  ok: true;
  canonicalRoot: string;
} | {
  ok: false;
  code: 'INVALID_UNC_ROOT';
  message: string;
} {
  return parseCanonicalUncRoot(rawRoot);
}

/**
 * Resolves a `(rootId, relativePath)` tuple against an allowlist of `MediaRootConfig` entries,
 * enforcing strict containment inside the root's `canonicalUncRoot`.
 */
export function resolveAllowlistedUncPath(
  roots: readonly MediaRootConfig[],
  rootId: string,
  relativePath: string,
): UncResolutionResult {
  const rootConfig = roots.find((r) => r.rootId === rootId);
  if (!rootConfig) {
    return {
      ok: false,
      code: 'UNMAPPED_ROOT',
      message: `Unknown media root ID: ${rootId}`,
    };
  }

  if (!rootConfig.enabled) {
    return {
      ok: false,
      code: 'DISABLED_ROOT',
      message: `Media root '${rootId}' (${rootConfig.label}) is currently disabled.`,
    };
  }

  const rootCheck = normalizeCanonicalUncRoot(rootConfig.canonicalUncRoot);
  if (!rootCheck.ok) {
    return rootCheck;
  }
  const canonicalRoot = rootCheck.canonicalRoot;

  if (!relativePath || relativePath.trim().length === 0 || relativePath.includes('\0')) {
    return {
      ok: false,
      code: 'INVALID_RELATIVE_PATH',
      message: 'Relative media path must be non-empty and must not contain NUL bytes.',
    };
  }

  if (
    relativePath.startsWith('/') ||
    relativePath.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX_RE.test(relativePath)
  ) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Relative path must not start with a root slash, UNC prefix, or drive letter: ${relativePath}`,
    };
  }

  const slashNormalizedRel = relativePath.replace(/\//g, '\\');
  const rawSegments = slashNormalizedRel.split('\\');
  for (const segment of rawSegments) {
    if (segment === '..' || segment === '.') {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `Relative path must not contain '.' or '..' segments: ${relativePath}`,
      };
    }
    if (segment.length === 0) {
      return {
        ok: false,
        code: 'INVALID_RELATIVE_PATH',
        message: `Relative path must not contain empty path segments: ${relativePath}`,
      };
    }
  }

  const resolvedUncPath = path.win32.resolve(canonicalRoot, slashNormalizedRel);
  const relFromRoot = path.win32.relative(canonicalRoot, resolvedUncPath);

  if (
    !relFromRoot ||
    relFromRoot === '.' ||
    relFromRoot.startsWith('..') ||
    path.win32.isAbsolute(relFromRoot)
  ) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Resolved path escapes allowlisted UNC root '${canonicalRoot}': ${relativePath}`,
    };
  }

  const requiredPrefix = `${canonicalRoot.toLowerCase()}\\`;
  if (!resolvedUncPath.toLowerCase().startsWith(requiredPrefix)) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Resolved path failed strict UNC root prefix containment check: ${resolvedUncPath}`,
    };
  }

  return {
    ok: true,
    canonicalRoot,
    normalizedRelativePath: relFromRoot,
    resolvedUncPath,
  };
}
