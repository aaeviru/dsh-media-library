import fs from 'node:fs';
import path from 'node:path';
import {
  openNativeAssociatedPath,
  revealNativePath,
} from '@deepseek-ai/dsh-native-command';
import { openMediaLibraryDatabase } from '../db/schema.ts';
import { parsePositiveMediaId } from '../domain/normalize.ts';
import { normalizePath } from '../domain/paths.ts';
import type {
  MediaActionErrorCode,
  MediaActionResult,
  MediaRootConfig,
  OpenStagingFileInput,
} from '../types.ts';
import type { DatabaseLifecycle } from './database-lifecycle.ts';
import type { MediaPathsConfig } from './media-paths-config.ts';

export interface NativeOpener {
  openPath(targetPath: string): Promise<void>;
  revealPath(targetPath: string): Promise<void>;
}

export interface FileProbeResult {
  readonly ok: boolean;
  readonly code?: 'FILE_NOT_FOUND' | 'NAS_OFFLINE_OR_TIMEOUT' | 'PERMISSION_DENIED';
  readonly message?: string;
}

export type FileProbeFn = (
  resolvedUncPath: string,
  timeoutMs: number,
) => Promise<FileProbeResult>;

export const defaultNativeOpener: NativeOpener = {
  async openPath(targetPath: string): Promise<void> {
    await openNativeAssociatedPath(targetPath, AbortSignal.timeout(10_000));
  },
  async revealPath(targetPath: string): Promise<void> {
    await revealNativePath(targetPath, AbortSignal.timeout(10_000));
  },
};

export async function defaultUncFileProbe(
  resolvedUncPath: string,
  timeoutMs: number,
): Promise<FileProbeResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const statPromise = fs.promises.stat(path.toNamespacedPath(resolvedUncPath));
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const timeoutErr = new Error(
          `Timed out after ${timeoutMs}ms while probing NAS path: ${resolvedUncPath}`,
        ) as NodeJS.ErrnoException;
        timeoutErr.code = 'ETIMEDOUT';
        reject(timeoutErr);
      }, timeoutMs);
    });
    const stats = await Promise.race([statPromise, timeoutPromise]);
    if (!stats.isFile()) {
      return {
        ok: false,
        code: 'FILE_NOT_FOUND',
        message: `Target UNC path is not a regular file: ${resolvedUncPath}`,
      };
    }
    return { ok: true };
  } catch (error) {
    return classifyFsError(error, resolvedUncPath);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function classifyFsError(
  error: unknown,
  resolvedUncPath: string,
): {
  ok: false;
  code: 'FILE_NOT_FOUND' | 'NAS_OFFLINE_OR_TIMEOUT' | 'PERMISSION_DENIED';
  message: string;
} {
  const errno = (error as NodeJS.ErrnoException | undefined)?.code ?? '';
  const rawMessage = error instanceof Error ? error.message : String(error);

  if (errno === 'EACCES' || errno === 'EPERM') {
    return {
      ok: false,
      code: 'PERMISSION_DENIED',
      message: `Access denied on SMB share for path '${resolvedUncPath}': ${rawMessage}`,
    };
  }

  if (
    errno === 'ETIMEDOUT' ||
    errno === 'EHOSTUNREACH' ||
    errno === 'ENETUNREACH' ||
    errno === 'ECONNREFUSED' ||
    errno === 'ECONNRESET' ||
    errno === 'EBUSY' ||
    errno === 'EIO'
  ) {
    return {
      ok: false,
      code: 'NAS_OFFLINE_OR_TIMEOUT',
      message: `NAS share is unreachable or timed out for '${resolvedUncPath}' (${errno}): ${rawMessage}`,
    };
  }

  if (errno === 'ENOENT' || errno === 'ENOTDIR') {
    return {
      ok: false,
      code: 'FILE_NOT_FOUND',
      message: `File not found at '${resolvedUncPath}': ${rawMessage}`,
    };
  }

  if (errno === 'UNKNOWN' && /network|unc|share|host/i.test(rawMessage)) {
    return {
      ok: false,
      code: 'NAS_OFFLINE_OR_TIMEOUT',
      message: `Windows SMB network path unreachable for '${resolvedUncPath}': ${rawMessage}`,
    };
  }

  return {
    ok: false,
    code: 'FILE_NOT_FOUND',
    message: `Unable to access target file '${resolvedUncPath}' (${errno || 'ERROR'}): ${rawMessage}`,
  };
}

const STAGING_VIDEO_EXTENSIONS = new Set(['.avi', '.mkv', '.mp4', '.mov', '.wmv', '.m4v', '.ts']);

export interface NativeMediaActionsOptions {
  readonly config: MediaPathsConfig;
  readonly lifecycle: DatabaseLifecycle;
  readonly opener?: NativeOpener | undefined;
  readonly fileProbe?: FileProbeFn | undefined;
}

export class NativeMediaActions {
  private readonly config: MediaPathsConfig;
  private readonly lifecycle: DatabaseLifecycle;
  private readonly opener: NativeOpener;
  private readonly fileProbe: FileProbeFn;

  constructor(options: NativeMediaActionsOptions) {
    this.config = options.config;
    this.lifecycle = options.lifecycle;
    this.opener = options.opener ?? defaultNativeOpener;
    this.fileProbe = options.fileProbe ?? defaultUncFileProbe;
  }

  async openMedia(mediaId: string): Promise<MediaActionResult> {
    return this.executeMediaAction('open', mediaId);
  }

  async revealMedia(mediaId: string): Promise<MediaActionResult> {
    return this.executeMediaAction('reveal', mediaId);
  }

  async probeMedia(mediaId: string): Promise<MediaActionResult> {
    return this.executeMediaAction('probe', mediaId);
  }

  async openStagingFile(input: OpenStagingFileInput): Promise<MediaActionResult> {
    const startMs = Date.now();
    const rawRel = typeof input?.relativePath === 'string' ? input.relativePath : '';
    const mediaId = `staging:${rawRel.trim()}`;

    const staging = this.config.resolveStagingDir();
    if (!staging.ok) {
      return {
        ok: false,
        mediaId,
        action: 'open',
        code: 'INVALID_UNC_ROOT',
        message: 'Staging temp directory is not configured.',
        elapsedMs: Date.now() - startMs,
      };
    }

    const stagingPrefix = staging.stagingDir.endsWith('/')
      ? staging.stagingDir
      : `${staging.stagingDir}/`;
    const joined = rawRel.trim().length > 0 ? normalizePath(staging.stagingDir, rawRel) : null;
    const ext = joined?.ok ? path.posix.extname(joined.path).toLowerCase() : '';
    if (
      !joined ||
      !joined.ok ||
      !joined.path.startsWith(stagingPrefix) ||
      joined.path.length <= stagingPrefix.length ||
      !STAGING_VIDEO_EXTENSIONS.has(ext)
    ) {
      return {
        ok: false,
        mediaId,
        action: 'open',
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `Rejected staging path '${rawRel}': must be a relative video file inside stagingDir.`,
        elapsedMs: Date.now() - startMs,
      };
    }

    const resolvedPath = joined.path;
    const probe = await this.fileProbe(resolvedPath, this.config.getProbeTimeoutMs());
    if (!probe.ok) {
      return {
        ok: false,
        mediaId,
        action: 'open',
        code: probe.code ?? 'FILE_NOT_FOUND',
        message: probe.message ?? `Staging file not accessible: ${resolvedPath}`,
        resolvedUncPath: resolvedPath,
        elapsedMs: Date.now() - startMs,
      };
    }

    try {
      await this.opener.openPath(resolvedPath);
      return {
        ok: true,
        mediaId,
        action: 'open',
        resolvedUncPath: resolvedPath,
        elapsedMs: Date.now() - startMs,
      };
    } catch (err) {
      return {
        ok: false,
        mediaId,
        action: 'open',
        code: 'OPENER_FAILED',
        message: err instanceof Error ? err.message : String(err),
        resolvedUncPath: resolvedPath,
        elapsedMs: Date.now() - startMs,
      };
    }
  }

  private resolveTargetFromDatabaseOrSpike(trimmedId: string): {
    readonly found: boolean;
    readonly numericDbId: number | null;
    readonly mediaId: string;
    readonly rootId: string;
    readonly relativePath: string;
    readonly roots: readonly MediaRootConfig[];
  } {
    const { roots: defaultRoots, items } = this.config.getEffectiveRootsAndItems();

    const numericId = parsePositiveMediaId(trimmedId);
    if (numericId !== null && fs.existsSync(this.lifecycle.localDatabasePath)) {
      const { db } = openMediaLibraryDatabase({ dbPath: this.lifecycle.localDatabasePath });
      try {
        const tableExists = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'media_files'")
          .get();
        if (tableExists) {
          const row = db
            .prepare(
              `SELECT
                 mf.id,
                 mf.root_id,
                 mf.relative_path,
                 mr.name AS root_label,
                 mr.canonical_unc_root AS db_unc_root,
                 mr.enabled AS root_enabled
               FROM media_files mf
               LEFT JOIN media_roots mr ON mr.id = mf.root_id
               WHERE mf.id = ?`,
            )
            .get(numericId) as
            | {
                id: number;
                root_id: string;
                relative_path: string;
                root_label: string | null;
                db_unc_root: string | null;
                root_enabled: number | null;
              }
            | undefined;

          if (row) {
            return {
              found: true,
              numericDbId: numericId,
              mediaId: String(numericId),
              rootId: String(row.root_id),
              relativePath: String(row.relative_path),
              roots: this.config.resolveEffectiveRootsForDbMediaRow(row),
            };
          }
        }
      } finally {
        db.close();
      }
    }

    const spikeItem = items.find((entry) => entry.mediaId === trimmedId);
    if (spikeItem) {
      return {
        found: true,
        numericDbId: null,
        mediaId: spikeItem.mediaId,
        rootId: spikeItem.rootId,
        relativePath: spikeItem.relativePath,
        roots: defaultRoots,
      };
    }

    return {
      found: false,
      numericDbId: null,
      mediaId: trimmedId,
      rootId: '',
      relativePath: '',
      roots: defaultRoots,
    };
  }

  private async executeMediaAction(
    action: 'open' | 'reveal' | 'probe',
    mediaId: string,
  ): Promise<MediaActionResult> {
    const startMs = Date.now();
    const trimmedId = typeof mediaId === 'string' ? mediaId.trim() : '';

    if (
      !trimmedId ||
      trimmedId.includes('\\') ||
      trimmedId.includes('/') ||
      trimmedId.includes('..') ||
      trimmedId.includes(':')
    ) {
      return {
        ok: false,
        mediaId: trimmedId,
        action,
        code: 'UNKNOWN_MEDIA_ID',
        message: `Unknown mediaId '${trimmedId}'. Client may only request registered mediaIds.`,
        elapsedMs: Date.now() - startMs,
      };
    }

    if (parsePositiveMediaId(trimmedId) !== null && fs.existsSync(this.lifecycle.localDatabasePath)) {
      await this.lifecycle.initialize();
    }
    const target = this.resolveTargetFromDatabaseOrSpike(trimmedId);
    if (!target.found) {
      return {
        ok: false,
        mediaId: trimmedId,
        action,
        code: 'UNKNOWN_MEDIA_ID',
        message: `Unknown mediaId '${trimmedId}'. Client may only request registered mediaIds.`,
        elapsedMs: Date.now() - startMs,
      };
    }

    const rootConfig = target.roots.find((r) => r.rootId === target.rootId);
    let resolveErr: { code: MediaActionErrorCode; message: string } | null = null;
    let resolvedUncPath = '';
    if (!rootConfig) {
      resolveErr = { code: 'UNMAPPED_ROOT', message: `Unknown media root ID: ${target.rootId}` };
    } else if (!rootConfig.enabled) {
      resolveErr = {
        code: 'DISABLED_ROOT',
        message: `Media root '${target.rootId}' (${rootConfig.label}) is currently disabled.`,
      };
    } else {
      const normRoot = normalizePath(rootConfig.canonicalUncRoot.trim());
      if (!normRoot.ok || !normRoot.path.startsWith('//')) {
        resolveErr = {
          code: 'INVALID_UNC_ROOT',
          message: normRoot.ok
            ? `Root path must start with a UNC prefix: ${rootConfig.canonicalUncRoot}`
            : normRoot.message,
        };
      } else if (!target.relativePath || target.relativePath.trim().length === 0) {
        resolveErr = {
          code: 'INVALID_RELATIVE_PATH',
          message: 'Relative media path must be non-empty and must not contain NUL bytes.',
        };
      } else {
        const joined = normalizePath(normRoot.path, target.relativePath);
        if (!joined.ok) {
          resolveErr = {
            code:
              joined.code === 'PATH_TRAVERSAL_REJECTED'
                ? 'PATH_TRAVERSAL_REJECTED'
                : 'INVALID_RELATIVE_PATH',
            message: joined.message,
          };
        } else {
          resolvedUncPath = joined.path;
        }
      }
    }

    if (resolveErr) {
      if (['UNMAPPED_ROOT', 'DISABLED_ROOT', 'INVALID_UNC_ROOT'].includes(resolveErr.code)) {
        this.lifecycle.persistMediaStatusIfInDb(target.numericDbId, 'unmapped');
      }
      return {
        ok: false,
        mediaId: target.mediaId,
        action,
        code: resolveErr.code,
        message: resolveErr.message,
        elapsedMs: Date.now() - startMs,
      };
    }

    const probe = await this.fileProbe(resolvedUncPath, this.config.getProbeTimeoutMs());
    if (!probe.ok) {
      const code: MediaActionErrorCode = probe.code ?? 'FILE_NOT_FOUND';
      if (code === 'FILE_NOT_FOUND') {
        this.lifecycle.persistMediaStatusIfInDb(target.numericDbId, 'missing');
      } else if (code === 'NAS_OFFLINE_OR_TIMEOUT') {
        this.lifecycle.persistMediaStatusIfInDb(target.numericDbId, 'offline');
      } else if (code === 'PERMISSION_DENIED') {
        this.lifecycle.persistMediaStatusIfInDb(target.numericDbId, 'permission_denied');
      }
      return {
        ok: false,
        mediaId: target.mediaId,
        action,
        code,
        message: probe.message ?? `Target file probe failed: ${resolvedUncPath}`,
        resolvedUncPath,
        elapsedMs: Date.now() - startMs,
      };
    }

    this.lifecycle.persistMediaStatusIfInDb(target.numericDbId, 'indexed');

    if (action === 'probe') {
      return {
        ok: true,
        mediaId: target.mediaId,
        action: 'probe',
        resolvedUncPath,
        elapsedMs: Date.now() - startMs,
      };
    }

    try {
      if (action === 'open') {
        await this.opener.openPath(resolvedUncPath);
      } else {
        await this.opener.revealPath(resolvedUncPath);
      }
      return {
        ok: true,
        mediaId: target.mediaId,
        action,
        resolvedUncPath,
        elapsedMs: Date.now() - startMs,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        mediaId: target.mediaId,
        action,
        code: 'OPENER_FAILED',
        message: `Native ${action} command failed for '${resolvedUncPath}': ${message}`,
        resolvedUncPath,
        elapsedMs: Date.now() - startMs,
      };
    }
  }
}
