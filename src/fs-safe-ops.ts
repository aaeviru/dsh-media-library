import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { joinContainedPath, normalizeAbsolutePath } from './domain/paths.ts';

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
  const osResolved = path.toNamespacedPath(resolved);
  const stat = fs.statSync(osResolved);
  if (!stat.isFile()) {
    throw new Error(`Expected regular file at ${resolved}`);
  }
  const buffer = fs.readFileSync(osResolved);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return {
    path: resolved,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    mtimeIso: stat.mtime.toISOString(),
    sha256,
    hasWalFile: fs.existsSync(path.toNamespacedPath(`${resolved}-wal`)),
    hasShmFile: fs.existsSync(path.toNamespacedPath(`${resolved}-shm`)),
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

type BaseDirValidationResult =
  | {
      readonly ok: true;
      readonly baseReal: string;
      readonly normBasePath: string;
      readonly rel: string;
    }
  | {
      readonly ok: false;
      readonly code: 'FILE_NOT_FOUND' | 'PATH_TRAVERSAL_REJECTED';
      readonly message: string;
      readonly rootUnavailable?: boolean;
    };

async function validateBaseDirAndTarget(
  baseDir: string,
  targetPath: string,
  options?: { readonly allowEqual?: boolean },
): Promise<BaseDirValidationResult> {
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

  const normBase = normalizeAbsolutePath(path.resolve(baseDir));
  const normTarget = normalizeAbsolutePath(path.resolve(targetPath));
  if (!normBase.ok || !normTarget.ok) {
    return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: `Target escaped base directory: ${targetPath}` };
  }
  if (options?.allowEqual && normTarget.path === normBase.path) {
    return { ok: true, baseReal, normBasePath: normBase.path, rel: '' };
  }
  const basePrefix = normBase.path.endsWith('/') ? normBase.path : `${normBase.path}/`;
  if (!normTarget.path.startsWith(basePrefix)) {
    return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: `Target escaped base directory: ${targetPath}` };
  }
  const rel = normTarget.path.slice(basePrefix.length);
  if (!rel) {
    return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: `Target escaped base directory: ${targetPath}` };
  }
  return { ok: true, baseReal, normBasePath: normBase.path, rel };
}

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
  const pre = await validateBaseDirAndTarget(baseDir, targetPath);
  if (!pre.ok) return pre;

  // Walk every segment from baseDir to targetPath with lstat to reject symlinks/junctions.
  const segments = pre.rel.split('/').filter(Boolean);
  let cursor = pre.normBasePath;
  let leafSize: number | undefined;
  for (let i = 0; i < segments.length; i++) {
    const nextCursor = joinContainedPath(cursor, segments[i]!);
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

  const normBaseReal = normalizeAbsolutePath(pre.baseReal);
  const normTargetReal = normalizeAbsolutePath(await fsp.realpath(path.toNamespacedPath(targetPath)));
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
 * Supports `targetDir === baseDir` (validating that `baseDir` itself is a real, non-symlink directory).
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

  const pre = await validateBaseDirAndTarget(baseDir, targetDir, { allowEqual: true });
  if (!pre.ok) return { ok: false, code: pre.code, message: pre.message };
  if (pre.rel === '') {
    return { ok: true };
  }

  const segments = pre.rel.split('/').filter(Boolean);
  let cursor = pre.normBasePath;
  for (const seg of segments) {
    const nextCursor = joinContainedPath(cursor, seg);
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
  return verified.ok ? { ok: true } : { ok: false, code: verified.code, message: verified.message };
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

/**
 * Bounded 3-point (beginning, middle, end — at most 3 MiB total) sample comparison
 * between `source` and an existing same-size `destination`.
 */
export async function checkExistingTarget(
  fileOps: IngestionFileOps,
  source: string,
  destination: string,
  size: number,
): Promise<void> {
  try {
    if ((await fileOps.statSize(source)) !== size) throw new Error('Source size changed');
    const length = Math.min(1024 * 1024, size);
    const starts = [0, Math.floor((size - length) / 2), size - length];
    const ranges: Array<{ start: number; end: number }> = [];
    for (const start of starts) {
      const last = ranges.at(-1);
      if (last && start <= last.end) last.end = Math.max(last.end, start + length);
      else ranges.push({ start, end: start + length });
    }
    for (const { start, end } of ranges) {
      if (end === start) continue;
      const a = await fileOps.readRange(source, start, end - start);
      const b = await fileOps.readRange(destination, start, end - start);
      if (a.length !== end - start || b.length !== end - start || !a.equals(b)) {
        throw new Error('Sample mismatch or short read');
      }
    }
  } catch {
    throw new Error(
      'EXISTING_TARGET_INCOMPLETE: quick check failed; source retained. Check the destination and recopy manually if needed.',
    );
  }
}

export type InspectContainedFileResult =
  | { readonly ok: true; readonly present: true; readonly fileSize: number }
  | { readonly ok: true; readonly present: false }
  | {
      readonly ok: false;
      readonly code: 'FILE_NOT_FOUND' | 'PATH_TRAVERSAL_REJECTED';
      readonly message: string;
      readonly rootUnavailable?: boolean;
    };

/**
 * Inspect whether `targetPath` is a contained regular file inside `baseDir` or genuinely absent.
 * Unlike `stat`-based `exists()`, distinguishes real absence (`lstat` ENOENT under a valid baseDir)
 * from symlinks, dangling symlinks, non-files, or an unavailable base directory (all rejected).
 */
export async function inspectContainedFile(
  baseDir: string,
  targetPath: string,
  fileOps: IngestionFileOps,
  includeFileSize = true,
): Promise<InspectContainedFileResult> {
  if (fileOps === defaultIngestionFileOps) {
    const check = await verifyLocalFilesystemContainment(baseDir, targetPath, true);
    if (check.ok) {
      return {
        ok: true,
        present: true,
        fileSize: includeFileSize ? (check.fileSize ?? (await fileOps.statSize(targetPath))) : 0,
      };
    }
    if (check.code === 'FILE_NOT_FOUND' && !check.rootUnavailable) {
      return { ok: true, present: false };
    }
    return {
      ok: false,
      code: check.code,
      message: check.message,
      ...(check.rootUnavailable ? { rootUnavailable: true } : {}),
    };
  }
  if (!(await fileOps.exists(targetPath))) {
    return { ok: true, present: false };
  }
  return {
    ok: true,
    present: true,
    fileSize: includeFileSize ? await fileOps.statSize(targetPath) : 0,
  };
}

export type VerifySourceFileResult =
  | { readonly ok: true; readonly fileSize: number }
  | {
      readonly ok: false;
      readonly code: 'FILE_NOT_FOUND' | 'PATH_TRAVERSAL_REJECTED';
      readonly message: string;
      readonly rootUnavailable?: boolean;
    };

/**
 * Verify that `sourcePath` exists as a contained regular file inside `baseDir` (for real FS)
 * or exists via `fileOps` (for injected test adapters), optionally returning its size.
 */
export async function verifySourceFile(
  baseDir: string,
  sourcePath: string,
  missingLabel: string,
  fileOps: IngestionFileOps,
  includeFileSize: boolean,
): Promise<VerifySourceFileResult> {
  const inspected = await inspectContainedFile(baseDir, sourcePath, fileOps, includeFileSize);
  if (!inspected.ok) return inspected;
  if (!inspected.present) {
    return { ok: false, code: 'FILE_NOT_FOUND', message: missingLabel };
  }
  return { ok: true, fileSize: inspected.fileSize };
}

export type MoveToSafeTrashResult =
  | {
      readonly ok: true;
      readonly trashPath: string;
      readonly trashRelativePath: string;
      readonly fileSize: number;
      readonly leafFilename: string;
    }
  | {
      readonly ok: false;
      readonly code: 'FILE_NOT_FOUND' | 'PATH_TRAVERSAL_REJECTED' | 'FILE_CHANGED' | 'TRASH_MOVE_FAILED';
      readonly message: string;
    };

/**
 * Move a contained regular file into `<baseDir>/.trash` using a TOCTOU-minimized sequence:
 * 1. Prepare and verify `<baseDir>/.trash` first.
 * 2. Immediately verify source containment + exact file size (when required).
 * 3. Retry up to 5 collision-safe, byte-capped `.trash` filenames via `moveFileNoOverwrite`.
 */
export async function moveToSafeTrash(params: {
  readonly baseDir: string;
  readonly sourcePath: string;
  readonly missingSourceMessage: string;
  readonly moveFailedPrefix: string;
  readonly fileOps: IngestionFileOps;
  readonly now: () => Date;
  readonly expectedFileSize?: number | undefined;
  readonly onFileChangedMessage?: ((expected: number, actual: number) => string) | undefined;
}): Promise<MoveToSafeTrashResult> {
  const trashDirRes = joinContainedPath(params.baseDir, '.trash');
  if (!trashDirRes.ok) {
    return { ok: false, code: 'TRASH_MOVE_FAILED', message: trashDirRes.message };
  }
  const trashDir = trashDirRes.path;
  try {
    const trashCheck = await ensureContainedDirectory(params.baseDir, trashDir, params.fileOps);
    if (!trashCheck.ok) {
      return { ok: false, code: trashCheck.code, message: trashCheck.message };
    }
  } catch (err) {
    return {
      ok: false,
      code: 'TRASH_MOVE_FAILED',
      message: `Failed to prepare .trash directory: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const srcCheck = await verifySourceFile(
    params.baseDir,
    params.sourcePath,
    params.missingSourceMessage,
    params.fileOps,
    true,
  );
  if (!srcCheck.ok) {
    return { ok: false, code: srcCheck.code, message: srcCheck.message };
  }
  const actualSize = srcCheck.fileSize;

  if (params.expectedFileSize !== undefined && actualSize !== params.expectedFileSize) {
    return {
      ok: false,
      code: 'FILE_CHANGED',
      message: params.onFileChangedMessage
        ? params.onFileChangedMessage(params.expectedFileSize, actualSize)
        : `File size changed since confirmation (expected ${params.expectedFileSize} bytes, found ${actualSize} bytes).`,
    };
  }

  const leafFilename = path.posix.basename(params.sourcePath);
  const stamp = params.now().toISOString().replace(/[:.]/g, '-');
  let trashPath = '';
  let trashRelativePath = '';
  let moved = false;
  let lastMoveError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const trashName = buildSafeTrashFilename(leafFilename, stamp, crypto.randomBytes(4).toString('hex'));
    const trashPathRes = joinContainedPath(trashDir, trashName);
    if (!trashPathRes.ok) {
      lastMoveError = new Error(trashPathRes.message);
      break;
    }
    trashPath = trashPathRes.path;
    trashRelativePath = `.trash/${trashName}`;
    const moveRes = await moveFileNoOverwrite(params.sourcePath, trashPath, params.fileOps);
    if (moveRes.ok) {
      moved = true;
      break;
    }
    lastMoveError = moveRes.error;
    if (!moveRes.collision) break;
  }

  if (!moved) {
    return {
      ok: false,
      code: 'TRASH_MOVE_FAILED',
      message: `${params.moveFailedPrefix}: ${lastMoveError instanceof Error ? lastMoveError.message : String(lastMoveError)}`,
    };
  }

  return {
    ok: true,
    trashPath,
    trashRelativePath,
    fileSize: actualSize,
    leafFilename,
  };
}
