import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { normalizePath } from './domain/paths.ts';

export interface FileFingerprint {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly mtimeIso: string;
  readonly sha256: string;
  readonly hasWalFile: boolean;
  readonly hasShmFile: boolean;
}

/**
 * Compute SHA-256, size, mtime, and companion WAL/SHM presence for a database file.
 */
export function snapshotFileFingerprint(filePath: string): FileFingerprint {
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Expected regular file at ${resolved}`);
  }
  const buffer = fs.readFileSync(resolved);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return {
    path: resolved,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    mtimeIso: stat.mtime.toISOString(),
    sha256,
    hasWalFile: fs.existsSync(`${resolved}-wal`),
    hasShmFile: fs.existsSync(`${resolved}-shm`),
  };
}

/** Async production I/O; synchronous fixture adapters remain supported. */
export interface IngestionFileOps {
  exists(filePath: string): boolean | Promise<boolean>;
  statSize(filePath: string): number | Promise<number>;
  sha256(filePath: string): string | Promise<string>;
  readRange(filePath: string, offset: number, length: number): Buffer | Promise<Buffer>;
  ensureDir(dirPath: string): void | Promise<void>;
  rename(srcPath: string, destPath: string): void | Promise<void>;
  copyFile(srcPath: string, destPath: string): void | Promise<void>;
  removeFile(filePath: string): void | Promise<void>;
}

export const defaultIngestionFileOps: IngestionFileOps = {
  exists: async p => {
    try { await fsp.stat(p); return true; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  },
  statSize: async p => (await fsp.stat(p)).size,
  sha256: async p => {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(p)) hash.update(chunk);
    return hash.digest('hex');
  },
  readRange: async (p, offset, length) => {
    const handle = await fsp.open(p, 'r');
    try {
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    } finally { await handle.close(); }
  },
  ensureDir: async d => { await fsp.mkdir(d, { recursive: true }); },
  rename: (src, dest) => fsp.rename(src, dest),
  copyFile: (src, dest) => fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL),
  removeFile: p => fsp.rm(p, { force: true }),
};

export async function verifyLocalFilesystemContainment(
  baseDir: string,
  targetPath: string,
  expectFile: boolean,
): Promise<
  | { readonly ok: true; readonly fileSize?: number }
  | { readonly ok: false; readonly code: 'FILE_NOT_FOUND' | 'PATH_TRAVERSAL_REJECTED'; readonly message: string }
> {
  let baseReal: string;
  try {
    const baseStat = await fsp.lstat(baseDir);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: 'Base directory must be a real directory, not a symlink.',
      };
    }
    baseReal = await fsp.realpath(baseDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, code: 'FILE_NOT_FOUND', message: `Base directory not found: ${baseDir}` };
    }
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Unable to validate base directory: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const normBase = normalizePath(path.resolve(baseDir));
  const normTarget = normalizePath(path.resolve(targetPath));
  if (!normBase.ok || !normTarget.ok) {
    return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: `Target escaped base directory: ${targetPath}` };
  }
  const basePrefix = normBase.path.endsWith('/') ? normBase.path : `${normBase.path}/`;
  if (!normTarget.path.startsWith(basePrefix)) {
    return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: `Target escaped base directory: ${targetPath}` };
  }
  const rel = normTarget.path.slice(basePrefix.length);
  if (!rel) {
    return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: `Target escaped base directory: ${targetPath}` };
  }

  // Walk every segment from baseDir to targetPath with lstat to reject symlinks/junctions.
  const segments = rel.split('/').filter(Boolean);
  let cursor = normBase.path;
  let leafSize: number | undefined;
  for (let i = 0; i < segments.length; i++) {
    const nextCursor = normalizePath(cursor, segments[i]!);
    if (!nextCursor.ok) {
      return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: nextCursor.message };
    }
    cursor = nextCursor.path;
    let st: fs.Stats;
    try {
      st = await fsp.lstat(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, code: 'FILE_NOT_FOUND', message: `Target file not found: ${targetPath}` };
      }
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `Cannot inspect path segment: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `Symlink/reparse point rejected inside base directory: ${segments[i]}`,
      };
    }
    const isLast = i === segments.length - 1;
    if (isLast && expectFile) {
      if (!st.isFile()) {
        return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: `Target must be a regular file: ${targetPath}` };
      }
      leafSize = st.size;
    }
    if ((!isLast || !expectFile) && !st.isDirectory()) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `Expected directory segment inside base directory: ${segments[i]}`,
      };
    }
  }

  const normBaseReal = normalizePath(baseReal);
  const normTargetReal = normalizePath(await fsp.realpath(targetPath));
  if (!normBaseReal.ok || !normTargetReal.ok) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Resolved realpath escaped base directory: ${targetPath}`,
    };
  }
  const realPrefix = normBaseReal.path.endsWith('/') ? normBaseReal.path : `${normBaseReal.path}/`;
  if (!normTargetReal.path.startsWith(realPrefix)) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Resolved realpath escaped base directory: ${targetPath}`,
    };
  }
  return leafSize !== undefined ? { ok: true, fileSize: leafSize } : { ok: true };
}

/**
 * Validate every existing ancestor segment from `baseDir` to `targetDir` before creating
 * missing subdirectories one by one, preventing `mkdir` from following a symlink/junction out of `baseDir`.
 */
export async function ensureContainedDirectory(
  baseDir: string,
  targetDir: string,
  fileOps: IngestionFileOps,
): Promise<
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'FILE_NOT_FOUND' | 'PATH_TRAVERSAL_REJECTED'; readonly message: string }
> {
  if (fileOps !== defaultIngestionFileOps) {
    await fileOps.ensureDir(targetDir);
    return { ok: true };
  }

  try {
    const baseStat = await fsp.lstat(baseDir);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: 'Base directory must be a real directory, not a symlink.',
      };
    }
    await fsp.realpath(baseDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, code: 'FILE_NOT_FOUND', message: `Base directory not found: ${baseDir}` };
    }
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Unable to validate base directory: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const normBase = normalizePath(path.resolve(baseDir));
  const normTarget = normalizePath(path.resolve(targetDir));
  if (!normBase.ok || !normTarget.ok) {
    return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: `Target escaped base directory: ${targetDir}` };
  }
  const basePrefix = normBase.path.endsWith('/') ? normBase.path : `${normBase.path}/`;
  if (!normTarget.path.startsWith(basePrefix)) {
    return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: `Target escaped base directory: ${targetDir}` };
  }
  const rel = normTarget.path.slice(basePrefix.length);
  if (!rel) {
    return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: `Target escaped base directory: ${targetDir}` };
  }

  const segments = rel.split('/').filter(Boolean);
  let cursor = normBase.path;
  for (const seg of segments) {
    const nextCursor = normalizePath(cursor, seg);
    if (!nextCursor.ok) {
      return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: nextCursor.message };
    }
    cursor = nextCursor.path;
    let st: fs.Stats | null = null;
    try {
      st = await fsp.lstat(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return {
          ok: false,
          code: 'PATH_TRAVERSAL_REJECTED',
          message: `Cannot inspect path segment: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    if (st) {
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          code: 'PATH_TRAVERSAL_REJECTED',
          message: `Symlink/reparse point rejected inside base directory: ${seg}`,
        };
      }
      if (!st.isDirectory()) {
        return {
          ok: false,
          code: 'PATH_TRAVERSAL_REJECTED',
          message: `Expected directory segment inside base directory: ${seg}`,
        };
      }
      continue;
    }

    try {
      await fsp.mkdir(cursor);
    } catch (mkdirErr) {
      if ((mkdirErr as NodeJS.ErrnoException).code === 'EEXIST') {
        const raced = await fsp.lstat(cursor);
        if (raced.isSymbolicLink() || !raced.isDirectory()) {
          return {
            ok: false,
            code: 'PATH_TRAVERSAL_REJECTED',
            message: `Symlink/reparse point or non-directory raced into base directory: ${seg}`,
          };
        }
        continue;
      }
      throw mkdirErr;
    }
  }

  const verified = await verifyLocalFilesystemContainment(baseDir, targetDir, false);
  return verified.ok ? { ok: true } : verified;
}

/**
 * Move `srcPath` to `destPath` without overwriting any existing entry (including dangling symlinks).
 * On real filesystems, prefers atomic `link` + `unlink` (which fails with EEXIST on any collision),
 * falling back to `lstat(ENOENT)` + `rename` only when the filesystem does not support hardlinks.
 */
export async function moveFileNoOverwrite(
  srcPath: string,
  destPath: string,
  fileOps: IngestionFileOps,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly collision: boolean; readonly error: unknown }> {
  if (fileOps !== defaultIngestionFileOps) {
    if (await fileOps.exists(destPath)) {
      return { ok: false, collision: true, error: new Error(`Destination already exists: ${destPath}`) };
    }
    try {
      await fileOps.rename(srcPath, destPath);
      return { ok: true };
    } catch (error) {
      return { ok: false, collision: false, error };
    }
  }

  try {
    await fsp.link(srcPath, destPath);
    try {
      await fsp.unlink(srcPath);
      return { ok: true };
    } catch (unlinkErr) {
      await fsp.unlink(destPath).catch(() => undefined);
      return { ok: false, collision: false, error: unlinkErr };
    }
  } catch (linkErr) {
    const code = (linkErr as NodeJS.ErrnoException)?.code ?? '';
    if (code === 'EEXIST') {
      return { ok: false, collision: true, error: linkErr };
    }
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EXDEV') {
      return { ok: false, collision: false, error: linkErr };
    }
    try {
      await fsp.lstat(destPath);
      return { ok: false, collision: true, error: new Error(`Destination already exists: ${destPath}`) };
    } catch (lstatErr) {
      if ((lstatErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return { ok: false, collision: false, error: lstatErr };
      }
    }
    try {
      await fsp.rename(srcPath, destPath);
      return { ok: true };
    } catch (renameErr) {
      return { ok: false, collision: false, error: renameErr };
    }
  }
}
