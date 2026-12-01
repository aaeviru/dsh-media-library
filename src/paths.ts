export type PathErrorCode = 'INVALID_PATH' | 'PATH_TRAVERSAL_REJECTED';

export type NormalizePathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly code: PathErrorCode; readonly message: string };

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;

/**
 * Single pure path normalizer, validator, and joiner for `dsh-media-library`.
 * Accepts Windows (`\`) and POSIX (`/`) separators on input, always outputs `/`,
 * preserves original case and raw non-blank segment spaces, and enforces strict
 * containment of every subsequent `parts[i]` (`i >= 1`) beneath `parts[0]`.
 */
export function normalizePath(...parts: readonly string[]): NormalizePathResult {
  if (parts.length === 0) {
    return {
      ok: false,
      code: 'INVALID_PATH',
      message: 'At least one path part is required.',
    };
  }

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (typeof part !== 'string') {
      return {
        ok: false,
        code: 'INVALID_PATH',
        message: `Path part at index ${i} must be a string.`,
      };
    }
    if (part.includes('\0')) {
      return {
        ok: false,
        code: 'INVALID_PATH',
        message: 'Path must not contain NUL bytes.',
      };
    }
  }

  const raw0 = parts[0]!;
  const p0 = raw0.replace(/\\/g, '/');
  let prefix = '';
  const segments: string[] = [];

  if (p0.startsWith('//')) {
    prefix = '//';
    let body: string;
    const lower0 = p0.toLowerCase();
    if (lower0 === '//?/unc') {
      return {
        ok: false,
        code: 'INVALID_PATH',
        message: `UNC path must include both server and share name: ${raw0}`,
      };
    }
    if (lower0.startsWith('//?/unc/')) {
      body = p0.slice('//?/unc/'.length);
    } else {
      body = p0.slice(2);
    }

    if (body.startsWith('/')) {
      return {
        ok: false,
        code: 'INVALID_PATH',
        message: `Invalid extra leading slash in UNC path: ${raw0}`,
      };
    }
    if (body.endsWith('/')) {
      body = body.slice(0, -1);
    }
    if (body.length === 0) {
      return {
        ok: false,
        code: 'INVALID_PATH',
        message: `UNC path must include both server and share name: ${raw0}`,
      };
    }

    for (const seg of body.split('/')) {
      if (seg.length === 0) {
        return {
          ok: false,
          code: 'INVALID_PATH',
          message: `UNC path must not contain empty segments: ${raw0}`,
        };
      }
      if (seg === '.' || seg === '..') {
        return {
          ok: false,
          code: 'PATH_TRAVERSAL_REJECTED',
          message: `Path must not contain '.' or '..' segments: ${raw0}`,
        };
      }
      if (seg.trim().length === 0) {
        return {
          ok: false,
          code: 'INVALID_PATH',
          message: `Path must not contain whitespace-only segments: ${raw0}`,
        };
      }
      segments.push(seg);
    }

    if (segments.length < 2) {
      return {
        ok: false,
        code: 'INVALID_PATH',
        message: `UNC path must include both server and share name: ${raw0}`,
      };
    }
  } else if (WINDOWS_DRIVE_PREFIX_RE.test(p0)) {
    if (p0[2] !== '/') {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `Drive-relative paths are not allowed: ${raw0}`,
      };
    }
    prefix = `${p0[0]}:/`;
    let body = p0.slice(3);
    if (body.startsWith('/')) {
      return {
        ok: false,
        code: 'INVALID_PATH',
        message: `Path must not contain empty segments: ${raw0}`,
      };
    }
    if (body.endsWith('/')) {
      body = body.slice(0, -1);
    }
    if (body.length > 0) {
      for (const seg of body.split('/')) {
        if (seg.length === 0) {
          return {
            ok: false,
            code: 'INVALID_PATH',
            message: `Path must not contain empty segments: ${raw0}`,
          };
        }
        if (seg === '.' || seg === '..') {
          return {
            ok: false,
            code: 'PATH_TRAVERSAL_REJECTED',
            message: `Path must not contain '.' or '..' segments: ${raw0}`,
          };
        }
        if (seg.trim().length === 0) {
          return {
            ok: false,
            code: 'INVALID_PATH',
            message: `Path must not contain whitespace-only segments: ${raw0}`,
          };
        }
        segments.push(seg);
      }
    }
  } else if (p0.startsWith('/')) {
    prefix = '/';
    let body = p0.slice(1);
    if (body.endsWith('/')) {
      body = body.slice(0, -1);
    }
    if (body.length > 0) {
      for (const seg of body.split('/')) {
        if (seg.length === 0) {
          return {
            ok: false,
            code: 'INVALID_PATH',
            message: `Path must not contain empty segments: ${raw0}`,
          };
        }
        if (seg === '.' || seg === '..') {
          return {
            ok: false,
            code: 'PATH_TRAVERSAL_REJECTED',
            message: `Path must not contain '.' or '..' segments: ${raw0}`,
          };
        }
        if (seg.trim().length === 0) {
          return {
            ok: false,
            code: 'INVALID_PATH',
            message: `Path must not contain whitespace-only segments: ${raw0}`,
          };
        }
        segments.push(seg);
      }
    }
  } else if (p0.length > 0) {
    if (p0.trim().length === 0) {
      return {
        ok: false,
        code: 'INVALID_PATH',
        message: 'Relative path must not be whitespace-only.',
      };
    }
    for (const seg of p0.split('/')) {
      if (seg.length === 0) {
        return {
          ok: false,
          code: 'INVALID_PATH',
          message: `Relative path must not contain empty segments or trailing slashes: ${raw0}`,
        };
      }
      if (seg === '.' || seg === '..') {
        return {
          ok: false,
          code: 'PATH_TRAVERSAL_REJECTED',
          message: `Path must not contain '.' or '..' segments: ${raw0}`,
        };
      }
      if (seg.trim().length === 0) {
        return {
          ok: false,
          code: 'INVALID_PATH',
          message: `Path must not contain whitespace-only segments: ${raw0}`,
        };
      }
      segments.push(seg);
    }
  }

  for (let i = 1; i < parts.length; i++) {
    const raw = parts[i]!;
    if (raw === '') {
      continue;
    }
    if (raw.trim().length === 0) {
      return {
        ok: false,
        code: 'INVALID_PATH',
        message: 'Path segment must not be whitespace-only.',
      };
    }
    const p = raw.replace(/\\/g, '/');
    if (p.startsWith('/') || WINDOWS_DRIVE_PREFIX_RE.test(p)) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `Relative path part must not start with a root slash, UNC prefix, or drive letter: ${raw}`,
      };
    }
    for (const seg of p.split('/')) {
      if (seg.length === 0) {
        return {
          ok: false,
          code: 'INVALID_PATH',
          message: `Relative path part must not contain empty segments or trailing slashes: ${raw}`,
        };
      }
      if (seg === '.' || seg === '..') {
        return {
          ok: false,
          code: 'PATH_TRAVERSAL_REJECTED',
          message: `Path must not contain '.' or '..' segments: ${raw}`,
        };
      }
      if (seg.trim().length === 0) {
        return {
          ok: false,
          code: 'INVALID_PATH',
          message: `Path must not contain whitespace-only segments: ${raw}`,
        };
      }
      segments.push(seg);
    }
  }

  return {
    ok: true,
    path: `${prefix}${segments.join('/')}`,
  };
}
