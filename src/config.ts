import type { Volatile } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';

export interface Config {
  uncRoot: Volatile<string>;
  tagstudioCopyPath: Volatile<string>;
  dataDir: string;
  probeTimeoutMs: Volatile<number>;
  nasBackupDir: Volatile<string>;
  backupRetentionCount: Volatile<number>;
  preMigrateRetentionCount: Volatile<number>;
  autoDailyBackup: Volatile<boolean>;
  stagingDir: Volatile<string>;
  allowCrossDeviceCopy: Volatile<boolean>;
  ingestionTargetSubdir: Volatile<string>;
  ingestionAutoDateSubdir: Volatile<boolean>;
  cmadbBaseUrl: Volatile<string>;
  ppvdbBaseUrl: Volatile<string>;
  avWikiBaseUrl: Volatile<string>;
  cmadbCookie: Volatile<string>;
  ppvdbCookie: Volatile<string>;
  fc2DefaultTags: Volatile<string>;
  avWikiDefaultTags: Volatile<string>;
  metadataTagBlacklist: Volatile<string>;
}

export const Config = Schema.object({
  uncRoot: Schema.string()
    .default('//NAS/MediaTest')
    .description('Canonical UNC root path for NAS media share (e.g. //SynologyNAS/Media/Library; backslashes are normalized to /).')
    .volatile(),
  tagstudioCopyPath: Schema.string()
    .default('')
    .description('Optional local path to a read-only TagStudio ts_library.sqlite copy for one-click import.')
    .volatile(),
  dataDir: Schema.string()
    .default('media-library')
    .description('Subdirectory under the local DSH data directory (%DSH_HOME%/media-library) used for local SQLite storage.'),
  probeTimeoutMs: Schema.number()
    .min(100)
    .default(5000)
    .description('Maximum milliseconds to wait when probing NAS file reachability before launching native opener.')
    .volatile(),
  nasBackupDir: Schema.string()
    .default('')
    .description('Optional NAS/archive directory where verified local SQLite backups are copied for cold retention.')
    .volatile(),
  backupRetentionCount: Schema.number()
    .min(1)
    .max(100)
    .default(14)
    .description('Number of recent daily/manual library-backup-*.sqlite3 files to retain.')
    .volatile(),
  preMigrateRetentionCount: Schema.number()
    .min(1)
    .max(50)
    .default(5)
    .description('Number of recent pre-migrate-*.sqlite3 backups to retain.')
    .volatile(),
  autoDailyBackup: Schema.boolean()
    .default(true)
    .description('Automatically create at most one verified backup per 24h when new writes/imports occurred.')
    .volatile(),
  stagingDir: Schema.string()
    .default('')
    .description('Staging temp folder holding video files awaiting metadata lookup, review, and ingestion.')
    .volatile(),
  allowCrossDeviceCopy: Schema.boolean()
    .default(false)
    .description('Allow media copy only when rename fails with EXDEV; verified before source cleanup. Disabled by default.')
    .volatile(),
  ingestionTargetSubdir: Schema.string()
    .default('ingested')
    .description('Fixed target subdirectory under uncRoot where reviewed files are moved (keeping original filename).')
    .volatile(),
  ingestionAutoDateSubdir: Schema.boolean()
    .default(true)
    .description('Automatically archive ingested files into YYYY/MM subdirectories based on media_date (falls back to current year/month when missing or invalid).')
    .volatile(),
  cmadbBaseUrl: Schema.string()
    .default('https://fc2cmadb.com')
    .description('Primary metadata provider base URL.')
    .volatile(),
  ppvdbBaseUrl: Schema.string()
    .default('https://fc2ppvdb.com')
    .description('Fallback metadata provider base URL.')
    .volatile(),
  avWikiBaseUrl: Schema.string()
    .default('https://av-wiki.net')
    .description('Metadata provider base URL for standard maker product codes (av-wiki.net).')
    .volatile(),
  cmadbCookie: Schema.string()
    .default('')
    .description('Optional Cookie header for primary metadata provider.')
    .volatile(),
  ppvdbCookie: Schema.string()
    .default('')
    .description('Optional Cookie header for fallback metadata provider.')
    .volatile(),
  fc2DefaultTags: Schema.string()
    .default('')
    .description('Optional comma- or newline-separated default tags automatically added when fetching FC2 metadata.')
    .volatile(),
  avWikiDefaultTags: Schema.string()
    .default('')
    .description('Optional comma- or newline-separated default tags automatically added when fetching AV-Wiki metadata.')
    .volatile(),
  metadataTagBlacklist: Schema.string()
    .default('')
    .description('Optional comma- or newline-separated global blacklist of scraped remote tags to filter out during ingestion and backfill.')
    .volatile(),
});
