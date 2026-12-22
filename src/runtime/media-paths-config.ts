import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_DAILY_BACKUP_RETENTION,
  DEFAULT_PRE_MIGRATE_BACKUP_RETENTION,
} from '../db/ops.ts';
import { buildMetadataTagRules, type MetadataTagRules, type RawMetadataTagRulesConfig } from '../domain/metadata-tag-rules.ts';
import { parsePositiveMediaId } from '../domain/normalize.ts';
import { MetadataFetcher } from '../ingestion/index.ts';
import {
  joinContainedPath,
  normalizeAbsolutePath,
  normalizeRelativePath,
  normalizeUncRoot,
} from '../domain/paths.ts';
import type { M1TestMediaItem, MediaRootConfig, SpikeStatus } from '../types.ts';

export const DEFAULT_M1_ROOT_ID = 'nas-main';
export const PLACEHOLDER_UNC_ROOT = '//NAS/MediaTest';

const LONG_SUBDIR_A =
  'Archive_Segment_Alpha_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789_ABCDEFGHIJ';
const LONG_SUBDIR_B =
  'Archive_Segment_Beta_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789_ABCDEFGHIJK';
const LONG_SUBDIR_C =
  'Archive_Segment_Gamma_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789_ABCDEFGHIJ';

export const DEFAULT_M1_TEST_ITEMS: readonly M1TestMediaItem[] = [
  {
    mediaId: 'm1-basic-mkv',
    rootId: DEFAULT_M1_ROOT_ID,
    relativePath: 'movies/sample-basic.mkv',
    label: 'Basic ASCII path (.mkv)',
    scenario: 'basic',
  },
  {
    mediaId: 'm1-spaces-mp4',
    rootId: DEFAULT_M1_ROOT_ID,
    relativePath: 'movies/Folder With Spaces/Sample Video With Spaces.mp4',
    label: 'Path containing spaces (.mp4)',
    scenario: 'spaces',
  },
  {
    mediaId: 'm1-cjk-mkv',
    rootId: DEFAULT_M1_ROOT_ID,
    relativePath: '动画归档/测试目录/中文文件名测试_01.mkv',
    label: 'Chinese / CJK directory and filename (.mkv)',
    scenario: 'cjk',
  },
  {
    mediaId: 'm1-comma-mkv',
    rootId: DEFAULT_M1_ROOT_ID,
    relativePath: 'movies/director, cut/part 1, scene 2 [1080p].mkv',
    label: 'Path containing commas (explorer.exe /select, hazards)',
    scenario: 'comma',
  },
  {
    mediaId: 'm1-long-path-mkv',
    rootId: DEFAULT_M1_ROOT_ID,
    relativePath: `${LONG_SUBDIR_A}/${LONG_SUBDIR_B}/${LONG_SUBDIR_C}/deeply_nested_long_unc_path_sample_video_exceeding_260_characters.mkv`,
    label: 'Long UNC path (> 260 characters)',
    scenario: 'long_path',
  },
  {
    mediaId: 'm1-missing-file',
    rootId: DEFAULT_M1_ROOT_ID,
    relativePath: 'movies/__non_existent_m1_spike_target__.mkv',
    label: 'Missing target file (structured error check)',
    scenario: 'missing_file',
  },
];

export interface SpikeOverrideFileSchema {
  readonly uncRoot?: string;
  readonly tagstudioCopyPath?: string;
  readonly roots?: readonly MediaRootConfig[];
  readonly items?: readonly M1TestMediaItem[];
}

export interface EffectiveRootsSnapshot {
  readonly activeUncRoot: string;
  readonly hasRootAllowlistOverride: boolean;
  readonly defaultTagStudioSourcePath: string;
  readonly roots: readonly MediaRootConfig[];
  readonly items: readonly M1TestMediaItem[];
}

export interface StagingDirResolution {
  readonly ok: boolean;
  readonly stagingDir: string;
  readonly displayStagingDir: string;
  readonly isPlaceholderUnc: boolean;
  readonly roots: readonly MediaRootConfig[];
}

export interface DbMediaRootRow {
  readonly root_id: string;
  readonly root_label: string | null;
  readonly db_unc_root: string | null;
  readonly root_enabled: number | null;
}

export interface MediaPathsConfigOptions {
  readonly spikeOverridePath: string;
  readonly configuredUncRoot?: string | (() => string) | undefined;
  readonly configuredTagStudioCopyPath?: string | (() => string) | undefined;
  readonly configuredNasBackupDir?: string | (() => string) | undefined;
  readonly configuredStagingDir?: string | (() => string) | undefined;
  readonly configuredTargetSubdir?: string | (() => string) | undefined;
  readonly configuredAutoDateSubdir?: boolean | (() => boolean) | undefined;
  readonly cmadbBaseUrl?: string | (() => string) | undefined;
  readonly ppvdbBaseUrl?: string | (() => string) | undefined;
  readonly configuredAvWikiBaseUrl?: string | (() => string) | undefined;
  readonly configuredCmadbCookie?: string | (() => string) | undefined;
  readonly configuredPpvdbCookie?: string | (() => string) | undefined;
  readonly configuredFc2DefaultTags?: string | (() => string) | undefined;
  readonly configuredAvWikiDefaultTags?: string | (() => string) | undefined;
  readonly configuredMetadataTagBlacklist?: string | (() => string) | undefined;
  readonly metadataFetcher?: MetadataFetcher | undefined;
  readonly allowCrossDeviceCopy?: boolean | (() => boolean) | undefined;
  readonly backupRetentionCount?: number | (() => number) | undefined;
  readonly preMigrateRetentionCount?: number | (() => number) | undefined;
  readonly autoDailyBackup?: boolean | (() => boolean) | undefined;
  readonly probeTimeoutMs?: number | (() => number) | undefined;
  readonly roots?: readonly MediaRootConfig[] | undefined;
  readonly items?: readonly M1TestMediaItem[] | undefined;
}

function readStringSetting(value: string | (() => string)): string {
  return typeof value === 'function' ? value() : value;
}

function readBooleanSetting(value: boolean | (() => boolean)): boolean {
  return Boolean(typeof value === 'function' ? value() : value);
}

function readNumberSetting(
  value: number | (() => number),
  fallback: number,
  min: number,
): number {
  const raw = typeof value === 'function' ? value() : value;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(min, Math.trunc(raw));
}

export class MediaPathsConfig {
  private readonly spikeOverridePath: string;
  private readonly configuredUncRoot: string | (() => string);
  private readonly configuredTagStudioCopyPath: string | (() => string);
  private readonly configuredNasBackupDir: string | (() => string);
  private readonly configuredStagingDir: string | (() => string);
  private readonly configuredTargetSubdir: string | (() => string);
  private readonly configuredAutoDateSubdir: boolean | (() => boolean);
  private readonly cmadbBaseUrl: string | (() => string);
  private readonly ppvdbBaseUrl: string | (() => string);
  private readonly configuredAvWikiBaseUrl: string | (() => string);
  private readonly configuredCmadbCookie: string | (() => string);
  private readonly configuredPpvdbCookie: string | (() => string);
  private readonly configuredFc2DefaultTags: string | (() => string);
  private readonly configuredAvWikiDefaultTags: string | (() => string);
  private readonly configuredMetadataTagBlacklist: string | (() => string);
  private readonly explicitFetcher: MetadataFetcher | undefined;
  private readonly allowCrossDeviceCopy: boolean | (() => boolean);
  private readonly backupRetentionCount: number | (() => number);
  private readonly preMigrateRetentionCount: number | (() => number);
  private readonly autoDailyBackup: boolean | (() => boolean);
  private readonly probeTimeoutMs: number | (() => number);
  private readonly explicitRoots: readonly MediaRootConfig[] | undefined;
  private readonly explicitItems: readonly M1TestMediaItem[] | undefined;

  constructor(options: MediaPathsConfigOptions) {
    this.spikeOverridePath = options.spikeOverridePath;
    this.configuredUncRoot = options.configuredUncRoot ?? PLACEHOLDER_UNC_ROOT;
    this.configuredTagStudioCopyPath = options.configuredTagStudioCopyPath ?? '';
    this.configuredNasBackupDir = options.configuredNasBackupDir ?? '';
    this.configuredStagingDir = options.configuredStagingDir ?? '';
    this.configuredTargetSubdir = options.configuredTargetSubdir ?? 'ingested';
    this.configuredAutoDateSubdir = options.configuredAutoDateSubdir ?? true;
    this.cmadbBaseUrl = options.cmadbBaseUrl ?? 'https://fc2cmadb.com';
    this.ppvdbBaseUrl = options.ppvdbBaseUrl ?? 'https://fc2ppvdb.com';
    this.configuredAvWikiBaseUrl = options.configuredAvWikiBaseUrl ?? 'https://av-wiki.net';
    this.configuredCmadbCookie = options.configuredCmadbCookie ?? '';
    this.configuredPpvdbCookie = options.configuredPpvdbCookie ?? '';
    this.configuredFc2DefaultTags = options.configuredFc2DefaultTags ?? '';
    this.configuredAvWikiDefaultTags = options.configuredAvWikiDefaultTags ?? '';
    this.configuredMetadataTagBlacklist = options.configuredMetadataTagBlacklist ?? '';
    this.explicitFetcher = options.metadataFetcher;
    this.allowCrossDeviceCopy = options.allowCrossDeviceCopy ?? false;
    this.backupRetentionCount = options.backupRetentionCount ?? DEFAULT_DAILY_BACKUP_RETENTION;
    this.preMigrateRetentionCount =
      options.preMigrateRetentionCount ?? DEFAULT_PRE_MIGRATE_BACKUP_RETENTION;
    this.autoDailyBackup = options.autoDailyBackup ?? true;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 5000;
    this.explicitRoots = options.roots;
    this.explicitItems = options.items;
  }

  private readLocalOverrideFile(): SpikeOverrideFileSchema | null {
    try {
      if (!fs.existsSync(this.spikeOverridePath)) {
        return null;
      }
      const raw = fs.readFileSync(this.spikeOverridePath, 'utf8');
      const parsed = JSON.parse(raw) as SpikeOverrideFileSchema;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  getNasBackupDir(): string {
    return readStringSetting(this.configuredNasBackupDir);
  }

  getBackupRetentionCount(): number {
    return readNumberSetting(this.backupRetentionCount, DEFAULT_DAILY_BACKUP_RETENTION, 1);
  }

  getPreMigrateRetentionCount(): number {
    return readNumberSetting(
      this.preMigrateRetentionCount,
      DEFAULT_PRE_MIGRATE_BACKUP_RETENTION,
      1,
    );
  }

  getAutoDailyBackup(): boolean {
    return readBooleanSetting(this.autoDailyBackup);
  }

  getProbeTimeoutMs(): number {
    return readNumberSetting(this.probeTimeoutMs, 5000, 100);
  }

  getAutoDateSubdir(): boolean {
    return readBooleanSetting(this.configuredAutoDateSubdir);
  }

  getAllowCrossDeviceCopy(): boolean {
    return readBooleanSetting(this.allowCrossDeviceCopy);
  }

  getRawIngestionTargetSubdir(): string {
    return readStringSetting(this.configuredTargetSubdir).trim();
  }

  getIngestionTargetSubdir(): string {
    const rawSubdir = this.getRawIngestionTargetSubdir();
    const normSubdir = normalizeRelativePath(rawSubdir, { allowEmpty: true });
    return normSubdir.ok ? normSubdir.path : rawSubdir;
  }

  createMetadataFetcher(): MetadataFetcher {
    if (this.explicitFetcher) return this.explicitFetcher;
    const cmadbBaseUrl = readStringSetting(this.cmadbBaseUrl).trim() || 'https://fc2cmadb.com';
    const ppvdbBaseUrl = readStringSetting(this.ppvdbBaseUrl).trim() || 'https://fc2ppvdb.com';
    return new MetadataFetcher({
      cmadbBaseUrl,
      ppvdbBaseUrl,
      avWikiBaseUrl: () => readStringSetting(this.configuredAvWikiBaseUrl),
      cmadbCookie: readStringSetting(this.configuredCmadbCookie),
      ppvdbCookie: readStringSetting(this.configuredPpvdbCookie),
    });
  }

  getRawMetadataTagRulesConfig(): RawMetadataTagRulesConfig {
    return {
      fc2DefaultTags: readStringSetting(this.configuredFc2DefaultTags),
      avWikiDefaultTags: readStringSetting(this.configuredAvWikiDefaultTags),
      metadataTagBlacklist: readStringSetting(this.configuredMetadataTagBlacklist),
    };
  }

  getMetadataTagRules(): MetadataTagRules {
    return buildMetadataTagRules(this.getRawMetadataTagRulesConfig());
  }

  getEffectiveRootsAndItems(): EffectiveRootsSnapshot {
    const override = this.readLocalOverrideFile();
    const rawUncRoot =
      override?.uncRoot?.trim() ||
      readStringSetting(this.configuredUncRoot).trim() ||
      PLACEHOLDER_UNC_ROOT;
    const normalizedRoot = normalizeUncRoot(rawUncRoot);
    const activeUncRoot = normalizedRoot.ok ? normalizedRoot.path : rawUncRoot;

    const rawTagStudioSourcePath =
      override?.tagstudioCopyPath?.trim() ||
      readStringSetting(this.configuredTagStudioCopyPath).trim() ||
      '';
    const normTagStudioPath = rawTagStudioSourcePath
      ? normalizeAbsolutePath(rawTagStudioSourcePath)
      : null;
    const defaultTagStudioSourcePath =
      normTagStudioPath && normTagStudioPath.ok ? normTagStudioPath.path : rawTagStudioSourcePath;

    const roots: readonly MediaRootConfig[] =
      this.explicitRoots ??
      override?.roots ?? [
        {
          rootId: DEFAULT_M1_ROOT_ID,
          label: 'Primary Synology NAS Media Share',
          canonicalUncRoot: activeUncRoot,
          enabled: true,
        },
      ];

    const items: readonly M1TestMediaItem[] =
      this.explicitItems ?? override?.items ?? [...DEFAULT_M1_TEST_ITEMS];

    return {
      activeUncRoot,
      hasRootAllowlistOverride: this.explicitRoots !== undefined || override?.roots !== undefined,
      defaultTagStudioSourcePath,
      roots,
      items,
    };
  }

  resolveStagingDir(): StagingDirResolution {
    const { roots } = this.getEffectiveRootsAndItems();
    const configuredStaging = readStringSetting(this.configuredStagingDir).trim();
    const defaultRoot = roots.find((r) => r.rootId === DEFAULT_M1_ROOT_ID && r.enabled);
    const normDefaultRoot = defaultRoot ? normalizeAbsolutePath(defaultRoot.canonicalUncRoot.trim()) : null;
    const isPlaceholderUnc =
      !configuredStaging &&
      normDefaultRoot !== null &&
      normDefaultRoot.ok &&
      normDefaultRoot.path === PLACEHOLDER_UNC_ROOT;
    const stagingRes = configuredStaging
      ? normalizeAbsolutePath(configuredStaging)
      : normDefaultRoot?.ok
        ? joinContainedPath(normDefaultRoot.path, 'temp')
        : null;
    const stagingDir = stagingRes?.ok ? stagingRes.path : '';
    const displayStagingDir = stagingRes?.ok ? stagingRes.path : configuredStaging;
    return {
      ok: Boolean(stagingDir) && !isPlaceholderUnc,
      stagingDir,
      displayStagingDir,
      isPlaceholderUnc,
      roots,
    };
  }

  requireStagingResolution(): StagingDirResolution {
    const resolved = this.resolveStagingDir();
    if (!resolved.ok) {
      throw new Error('Staging directory is not configured.');
    }
    return resolved;
  }

  requireStagingDir(): string {
    return this.requireStagingResolution().stagingDir;
  }

  resolveStagingDirForMove(effectiveRoots: readonly MediaRootConfig[]): string {
    const { activeUncRoot, roots: configuredRoots } = this.getEffectiveRootsAndItems();
    const configuredStaging = readStringSetting(this.configuredStagingDir).trim();
    const defaultRoot =
      effectiveRoots.find((r) => r.rootId === DEFAULT_M1_ROOT_ID && r.enabled) ??
      configuredRoots.find((r) => r.rootId === DEFAULT_M1_ROOT_ID && r.enabled);
    const mediaRoot = effectiveRoots[0] ?? configuredRoots[0];
    const fallbackBase =
      defaultRoot?.canonicalUncRoot ?? mediaRoot?.canonicalUncRoot ?? activeUncRoot;
    const stagingRes = configuredStaging
      ? normalizeAbsolutePath(configuredStaging)
      : joinContainedPath(fallbackBase.trim(), 'temp');
    return stagingRes.ok ? stagingRes.path : `${activeUncRoot}/temp`;
  }

  resolveEffectiveRootsForDbMediaRow(row: DbMediaRootRow): readonly MediaRootConfig[] {
    const {
      activeUncRoot,
      hasRootAllowlistOverride,
      roots: defaultRoots,
    } = this.getEffectiveRootsAndItems();
    let effectiveRoots = defaultRoots;
    if (!hasRootAllowlistOverride && row.db_unc_root !== null) {
      const useConfiguredRoot =
        row.root_id === DEFAULT_M1_ROOT_ID &&
        activeUncRoot !== PLACEHOLDER_UNC_ROOT &&
        activeUncRoot !== '//NAS/Media';
      effectiveRoots = [
        {
          rootId: String(row.root_id),
          label: row.root_label ? String(row.root_label) : 'Synology NAS Media',
          canonicalUncRoot: useConfiguredRoot ? activeUncRoot : String(row.db_unc_root),
          enabled: row.root_enabled !== null ? Boolean(row.root_enabled) : true,
        },
      ];
    }
    return effectiveRoots.map((root) =>
      root.rootId === row.root_id
        ? { ...root, enabled: root.enabled && row.root_enabled === 1 }
        : root,
    );
  }

  resolveEffectiveRootsForMediaId(db: DatabaseSync, mediaId: string): readonly MediaRootConfig[] {
    const { roots: defaultRoots } = this.getEffectiveRootsAndItems();
    const numericId = parsePositiveMediaId(mediaId);
    if (numericId === null) return defaultRoots;
    const row = db
      .prepare(
        `SELECT
           mf.root_id,
           mr.name AS root_label,
           mr.canonical_unc_root AS db_unc_root,
           mr.enabled AS root_enabled
         FROM media_files mf
         LEFT JOIN media_roots mr ON mr.id = mf.root_id
         WHERE mf.id = ?`,
      )
      .get(numericId) as DbMediaRootRow | undefined;
    return row ? this.resolveEffectiveRootsForDbMediaRow(row) : defaultRoots;
  }

  getSpikeStatus(
    paths: {
      readonly localDataDir: string;
      readonly localDatabasePath: string;
      readonly spikeOverridePath: string;
    },
    nodeSqliteAvailable: boolean,
  ): SpikeStatus {
    const { activeUncRoot, roots, items } = this.getEffectiveRootsAndItems();
    return {
      platform: process.platform,
      nodeVersion: process.version,
      nodeSqliteAvailable,
      localDataDir: paths.localDataDir,
      localDatabasePath: paths.localDatabasePath,
      spikeOverridePath: paths.spikeOverridePath,
      activeUncRoot,
      ingestionTargetSubdir: this.getIngestionTargetSubdir(),
      ingestionAutoDateSubdir: this.getAutoDateSubdir(),
      roots,
      items,
    };
  }
}
