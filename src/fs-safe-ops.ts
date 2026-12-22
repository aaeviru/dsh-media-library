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

/**
 * Build a `.trash` filename capped to `maxBytes` UTF-8 bytes (default 240, safely under
 * ext4/btrfs/NTFS 255-byte/char limits) without splitting multi-byte characters or losing extension.
 */
export function buildSafeTrashFilename(
  leafFilename: string,
  stamp: string,
  randHex: string,
  maxBytes = 240,
): string {
  const rawExt = path.posix.extname(leafFilename);
  const ext = Buffer.byteLength(rawExt, 'utf8') <= 64 ? rawExt : '';
  const stem = leafFilename.slice(0, leafFilename.length - ext.length);
  const suffix = `.${stamp}-${randHex}${ext}`;
  const maxStemBytes = Math.max(1, maxBytes - Buffer.byteLength(suffix, 'utf8'));

  let usedBytes = 0;
  let truncated = '';
  for (const ch of stem) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (usedBytes + chBytes > maxStemBytes) break;
    truncated += ch;
    usedBytes += chBytes;
  }
  const safeStem = truncated.replace(/[ .]+$/g, '') || 'file';
  return `${safeStem}${suffix}`;
}

export const defaultIngestionFileOps: IngestionFileOps = {
  exists: async p => {
    try { await fsp.stat(path.toNamespacedPath(p)); return true; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  },
  statSize: async p => (await fsp.stat(path.toNamespacedPath(p))).size,
  sha256: async p => {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(path.toNamespacedPath(p))) hash.update(chunk);
    return hash.digest('hex');
  },
  readRange: async (p, offset, length) => {
    const handle = await fsp.open(path.toNamespacedPath(p), 'r');
    try {
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    } finally { await handle.close(); }
  },
  ensureDir: async d => { await fsp.mkdir(path.toNamespacedPath(d), { recursive: true }); },
  rename: (src, dest) => fsp.rename(path.toNamespacedPath(src), path.toNamespacedPath(dest)),
  copyFile: (src, dest) => fsp.copyFile(path.toNamespacedPath(src), path.toNamespacedPath(dest), fs.constants.COPYFILE_EXCL),
  removeFile: p => fsp.rm(path.toNamespacedPath(p), { force: true }),
};

export async function verifyLocalFilesystemContainment(
  baseDir: string,
  targetPath: string,
  expectFile: boolean,
): Promise<
  | { readonly ok: true; readonly fileSize?: number }
  | {
      readonly ok: false;
      readonly code: 'FILE_NOT_FOUND' | 'PATH_TRAVERSAL_REJECTED';
      readonly message: string;
      readonly rootUnavailable?: boolean;
    }
> {
  let baseReal: string;
  try {
    const baseStat = await fsp.lstat(path.toNamespacedPath(baseDir));
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: 'Base directory must be a real directory, not a symlink.',
        rootUnavailable: true,
      };
    }
    baseReal = await fsp.realpath(path.toNamespacedPath(baseDir));
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException)?.code;
    if (errno === 'ENOENT') {
      return {
        ok: false,
        code: 'FILE_NOT_FOUND',
        message: `Base directory not found: ${baseDir} (${errno})`,
        rootUnavailable: true,
      };
    }
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Unable to validate base directory (${errno || 'ERROR'}): ${err instanceof Error ? err.message : String(err)}`,
      rootUnavailable: true,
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
      st = await fsp.lstat(path.toNamespacedPath(cursor));
    } catch (err) {
      const errno = (err as NodeJS.ErrnoException)?.code;
      if (errno === 'ENOENT') {
        return { ok: false, code: 'FILE_NOT_FOUND', message: `Target file not found: ${targetPath} (${errno})` };
      }
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `Cannot inspect path segment (${errno || 'ERROR'}): ${err instanceof Error ? err.message : String(err)}`,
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
  const normTargetReal = normalizePath(await fsp.realpath(path.toNamespacedPath(targetPath)));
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
    const baseStat = await fsp.lstat(path.toNamespacedPath(baseDir));
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: 'Base directory must be a real directory, not a symlink.',
      };
    }
    await fsp.realpath(path.toNamespacedPath(baseDir));
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException)?.code;
    if (errno === 'ENOENT') {
      return { ok: false, code: 'FILE_NOT_FOUND', message: `Base directory not found: ${baseDir} (${errno})` };
    }
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Unable to validate base directory (${errno || 'ERROR'}): ${err instanceof Error ? err.message : String(err)}`,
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
      st = await fsp.lstat(path.toNamespacedPath(cursor));
    } catch (err) {
      const errno = (err as NodeJS.ErrnoException)?.code;
      if (errno !== 'ENOENT') {
        return {
          ok: false,
          code: 'PATH_TRAVERSAL_REJECTED',
          message: `Cannot inspect path segment (${errno || 'ERROR'}): ${err instanceof Error ? err.message : String(err)}`,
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
      await fsp.mkdir(path.toNamespacedPath(cursor));
    } catch (mkdirErr) {
      if ((mkdirErr as NodeJS.ErrnoException).code === 'EEXIST') {
        const raced = await fsp.lstat(path.toNamespacedPath(cursor));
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
 * falling back to `lstat(ENOENT)` + `rename` on any other error returned by SMB/Windows filesystems.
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

  const osSrc = path.toNamespacedPath(srcPath);
  const osDest = path.toNamespacedPath(destPath);
  try {
    await fsp.link(osSrc, osDest);
    try {
      await fsp.unlink(osSrc);
      return { ok: true };
    } catch (unlinkErr) {
      await fsp.unlink(osDest).catch(() => undefined);
      return { ok: false, collision: false, error: unlinkErr };
    }
  } catch (linkErr) {
    const code = (linkErr as NodeJS.ErrnoException)?.code ?? '';
    if (code === 'EEXIST') {
      return { ok: false, collision: true, error: linkErr };
    }
    try {
      await fsp.lstat(osDest);
      return { ok: false, collision: true, error: new Error(`Destination already exists: ${destPath}`) };
    } catch (lstatErr) {
      if ((lstatErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return { ok: false, collision: false, error: lstatErr };
      }
    }
    try {
      await fsp.rename(osSrc, osDest);
      return { ok: true };
    } catch (renameErr) {
      return { ok: false, collision: false, error: renameErr };
    }
  }
}
