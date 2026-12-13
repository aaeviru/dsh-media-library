import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectDatabaseTableCounts } from '../db/backup.ts';
import {
  createOperationalBackup,
  exportPortableMappingReport,
  listManagedBackups,
  maybeRunDailyAutoBackup,
  readAutoBackupState,
} from '../db/ops.ts';
import {
  CURRENT_SCHEMA_VERSION,
  getCurrentSchemaVersion,
  migrateDatabase,
  openMediaLibraryDatabase,
  resolveLocalDatabasePath,
  runDatabaseHealthChecks,
} from '../db/schema.ts';
import {
  importTagStudioDatabase,
  type TagStudioImportReport,
} from '../import/tagstudio-importer.ts';
import { markInterruptedIngestionTasks } from '../ingestion/index.ts';
import type {
  CreateBackupInput,
  CreateBackupResult,
  DegradedModeState,
  ExportMappingReportInput,
  ExportMappingReportResult,
  ImportTagStudioInput,
  ImportTagStudioResult,
  LibraryOverview,
  MediaFileStatus,
  MutationError,
  OpsStatus,
} from '../types.ts';
import { APP_VERSION } from '../version.ts';
import { DEFAULT_M1_ROOT_ID } from './media-paths-config.ts';

const DAILY_BACKUP_IN_FLIGHT_KEY = Symbol.for('dsh-media-library.daily-backup-in-flight');
const hostRuntime = globalThis as typeof globalThis & {
  [DAILY_BACKUP_IN_FLIGHT_KEY]?: Map<string, Promise<void>>;
};
const dailyBackupInFlightByDb = (hostRuntime[DAILY_BACKUP_IN_FLIGHT_KEY] ??= new Map<
  string,
  Promise<void>
>());

export function resolveLocalDataDir(baseDir?: string, dataDirName = 'media-library'): string {
  const effectiveBase =
    baseDir?.trim() ||
    process.env.DSH_HOME?.trim() ||
    path.join(os.homedir(), '.dsh');
  return path.resolve(effectiveBase, dataDirName);
}

export function probeNodeSqliteBuiltIn(): boolean {
  try {
    const getBuiltin = (
      process as NodeJS.Process & {
        getBuiltinModule?: (id: string) => unknown;
      }
    ).getBuiltinModule;
    if (typeof getBuiltin !== 'function') {
      return false;
    }
    const mod = getBuiltin('node:sqlite') as { DatabaseSync?: unknown } | undefined;
    return Boolean(mod && typeof mod.DatabaseSync === 'function');
  } catch {
    return false;
  }
}

export interface RuntimeStoragePaths {
  readonly localDataDir: string;
  readonly localDatabasePath: string;
  readonly backupDir: string;
  readonly spikeOverridePath: string;
}

export function resolveRuntimePaths(options: {
  readonly baseDir?: string | undefined;
  readonly dataDirName?: string | undefined;
  readonly dbPath?: string | undefined;
}): RuntimeStoragePaths {
  const localDataDir = resolveLocalDataDir(options.baseDir, options.dataDirName ?? 'media-library');
  const localDatabasePath = options.dbPath
    ? path.resolve(options.dbPath)
    : path.join(localDataDir, 'library.sqlite3');
  return {
    localDataDir,
    localDatabasePath,
    backupDir: path.join(path.dirname(localDatabasePath), 'backups'),
    spikeOverridePath: path.join(localDataDir, 'm1-spike.json'),
  };
}

export interface DatabaseBackupSettings {
  getAutoDailyBackup(): boolean;
  getNasBackupDir(): string;
  getBackupRetentionCount(): number;
  getPreMigrateRetentionCount(): number;
}

export interface DatabaseLifecycleOptions {
  readonly baseDir?: string | undefined;
  readonly dataDirName?: string | undefined;
  readonly dbPath?: string | undefined;
  readonly supportedMaxVersion?: number | undefined;
  readonly now: () => Date;
  readonly backupSettings: DatabaseBackupSettings;
  readonly getLiveTaskIds: () => number[];
}

export interface GuardedWriteOptions<T> {
  readonly onDegraded: (reason: string) => T | Promise<T>;
  readonly shouldBackup?: (result: T) => boolean;
}

export class DatabaseLifecycle {
  readonly localDataDir: string;
  readonly localDatabasePath: string;
  readonly backupDir: string;
  readonly spikeOverridePath: string;

  private readonly supportedMaxVersion: number;
  private readonly now: () => Date;
  private readonly backupSettings: DatabaseBackupSettings;
  private readonly getLiveTaskIds: () => number[];
  private initialization: Promise<void> | undefined;
  private degradedState: DegradedModeState = {
    degraded: false,
    reason: null,
    schemaVersion: 0,
    supportedMaxVersion: CURRENT_SCHEMA_VERSION,
    healthOk: true,
    checkedAt: new Date(0).toISOString(),
  };

  constructor(options: DatabaseLifecycleOptions) {
    const paths = resolveRuntimePaths(options);
    this.localDataDir = paths.localDataDir;
    this.localDatabasePath = paths.localDatabasePath;
    this.backupDir = paths.backupDir;
    this.spikeOverridePath = paths.spikeOverridePath;
    this.supportedMaxVersion = options.supportedMaxVersion ?? CURRENT_SCHEMA_VERSION;
    this.now = options.now;
    this.backupSettings = options.backupSettings;
    this.getLiveTaskIds = options.getLiveTaskIds;
  }

  getDegradedState(): DegradedModeState {
    return this.degradedState;
  }

  isDegraded(): boolean {
    return this.degradedState.degraded;
  }

  degradedReason(): string {
    return this.degradedState.reason ?? 'Database is in read-only degraded mode.';
  }

  makeDegradedMutationError(): MutationError {
    return {
      ok: false,
      code: 'READ_ONLY_DEGRADED',
      message: this.degradedReason(),
      failures: [],
    };
  }

  initialize(): Promise<void> {
    // Share startup work across concurrent RPCs without holding a live connection.
    this.initialization ??= (async () => {
      const checkedAt = this.now().toISOString();
      const { db, dbPath } = openMediaLibraryDatabase({ dbPath: this.localDatabasePath });
      try {
        const existingVersion = getCurrentSchemaVersion(db);
        if (existingVersion > this.supportedMaxVersion) {
          this.degradedState = {
            degraded: true,
            reason: `Database schema v${existingVersion} is newer than supported v${this.supportedMaxVersion}. Entering read-only degraded mode; restore a matching backup or upgrade the plugin.`,
            schemaVersion: existingVersion,
            supportedMaxVersion: this.supportedMaxVersion,
            healthOk: true,
            checkedAt,
          };
          return;
        }

        const mig = await migrateDatabase(db, {
          dbPath,
          backupDir: this.backupDir,
          appVersion: APP_VERSION,
          now: this.now,
        });
        if (!mig.health.ok) {
          this.degradedState = {
            degraded: true,
            reason: `Database integrity check failed (${JSON.stringify(mig.health.integrityCheck)}). Entering read-only degraded mode.`,
            schemaVersion: mig.currentVersion,
            supportedMaxVersion: this.supportedMaxVersion,
            healthOk: false,
            checkedAt,
          };
          return;
        }

        this.degradedState = {
          degraded: false,
          reason: null,
          schemaVersion: mig.currentVersion,
          supportedMaxVersion: this.supportedMaxVersion,
          healthOk: true,
          checkedAt,
        };

        markInterruptedIngestionTasks(db, this.now, this.getLiveTaskIds());
      } catch (err) {
        let schemaVersion = 0;
        let healthOk = false;
        try {
          schemaVersion = getCurrentSchemaVersion(db);
          healthOk = runDatabaseHealthChecks(db).ok;
        } catch {
          // Ignore follow-up probe failure.
        }
        this.degradedState = {
          degraded: true,
          reason: `Migration or startup check failed (${err instanceof Error ? err.message : String(err)}). Entering read-only degraded mode.`,
          schemaVersion,
          supportedMaxVersion: this.supportedMaxVersion,
          healthOk,
          checkedAt,
        };
      } finally {
        db.close();
      }
      await this.maybeTriggerDailyAutoBackup();
    })();
    return this.initialization;
  }

  async maybeTriggerDailyAutoBackup(): Promise<void> {
    if (!this.backupSettings.getAutoDailyBackup() || this.degradedState.degraded) return;
    const existing = dailyBackupInFlightByDb.get(this.localDatabasePath);
    if (existing) {
      await existing;
      return;
    }
    const run = (async () => {
      let db: DatabaseSync | null = null;
      try {
        const opened = openMediaLibraryDatabase({ dbPath: this.localDatabasePath });
        db = opened.db;
        await maybeRunDailyAutoBackup({
          db,
          dbPath: opened.dbPath,
          backupDir: this.backupDir,
          nasBackupDir: this.backupSettings.getNasBackupDir(),
          dailyRetention: this.backupSettings.getBackupRetentionCount(),
          preMigrateRetention: this.backupSettings.getPreMigrateRetentionCount(),
          now: this.now,
        });
      } catch {
        // Daily auto-backup is best-effort operational maintenance and must not fail committed writes.
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore close errors during best-effort daily auto-backup cleanup.
        }
      }
    })();
    dailyBackupInFlightByDb.set(this.localDatabasePath, run);
    try {
      await run;
    } finally {
      if (dailyBackupInFlightByDb.get(this.localDatabasePath) === run) {
        dailyBackupInFlightByDb.delete(this.localDatabasePath);
      }
    }
  }

  async withReadDb<T>(fn: (db: DatabaseSync) => T | Promise<T>): Promise<T> {
    await this.initialize();
    const { db } = openMediaLibraryDatabase({ dbPath: this.localDatabasePath });
    try {
      return await fn(db);
    } finally {
      db.close();
    }
  }

  /**
   * Pure read-only DB access: never calls initialize(), never creates files or directories,
   * returns onMissing() only for :memory: or confirmed ENOENT, and propagates other I/O errors.
   */
  withReadOnlyDb<T>(fn: (db: DatabaseSync) => T, onMissing: () => T): T {
    const dbPath = resolveLocalDatabasePath({ dbPath: this.localDatabasePath });
    if (dbPath === ':memory:') {
      return onMissing();
    }
    try {
      fs.statSync(dbPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return onMissing();
      }
      throw err;
    }
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      return fn(db);
    } finally {
      db.close();
    }
  }

  withDegradedReadOnlyDb<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.localDatabasePath, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  async withWriteDb<T>(fn: (db: DatabaseSync) => T | Promise<T>): Promise<T | MutationError> {
    await this.initialize();
    if (this.degradedState.degraded) {
      return this.makeDegradedMutationError();
    }
    const { db } = openMediaLibraryDatabase({ dbPath: this.localDatabasePath });
    let result: T;
    try {
      result = await fn(db);
    } finally {
      db.close();
    }
    await this.maybeTriggerDailyAutoBackup();
    return result;
  }

  async withGuardedWrite<T>(
    options: GuardedWriteOptions<T>,
    fn: (db: DatabaseSync) => T | Promise<T>,
  ): Promise<T> {
    await this.initialize();
    if (this.degradedState.degraded) {
      return await options.onDegraded(this.degradedReason());
    }
    const { db } = openMediaLibraryDatabase({ dbPath: this.localDatabasePath });
    let result: T;
    try {
      result = await fn(db);
    } finally {
      db.close();
    }
    if (!options.shouldBackup || options.shouldBackup(result)) {
      await this.maybeTriggerDailyAutoBackup();
    }
    return result;
  }

  persistMediaStatusIfInDb(numericDbId: number | null, status: MediaFileStatus): void {
    if (
      numericDbId === null ||
      this.degradedState.degraded ||
      !fs.existsSync(this.localDatabasePath)
    ) {
      return;
    }
    try {
      const { db } = openMediaLibraryDatabase({ dbPath: this.localDatabasePath });
      try {
        db.prepare('UPDATE media_files SET status = ? WHERE id = ?').run(status, numericDbId);
      } finally {
        db.close();
      }
    } catch {
      // Best-effort status update
    }
  }

  async getOpsStatus(): Promise<OpsStatus> {
    await this.initialize();
    const state = readAutoBackupState(this.backupDir);
    const nasBackupDir = this.backupSettings.getNasBackupDir().trim() || null;
    return {
      localDataDir: this.localDataDir,
      localDatabasePath: this.localDatabasePath,
      backupDir: this.backupDir,
      nasBackupDir,
      dailyRetentionCount: this.backupSettings.getBackupRetentionCount(),
      preMigrateRetentionCount: this.backupSettings.getPreMigrateRetentionCount(),
      autoDailyBackup: this.backupSettings.getAutoDailyBackup(),
      lastAutoBackupAt: state?.lastBackupAt ?? null,
      lastBackupSha256: state?.lastSha256 ?? null,
      degradedState: this.degradedState,
      backups: listManagedBackups(this.backupDir),
    };
  }

  async createBackup(_input?: CreateBackupInput): Promise<CreateBackupResult> {
    await this.initialize();
    return createOperationalBackup({
      dbPath: this.localDatabasePath,
      backupDir: this.backupDir,
      nasBackupDir: this.backupSettings.getNasBackupDir(),
      dailyRetention: this.backupSettings.getBackupRetentionCount(),
      preMigrateRetention: this.backupSettings.getPreMigrateRetentionCount(),
      now: this.now,
    });
  }

  async exportMappingReport(input: ExportMappingReportInput): Promise<ExportMappingReportResult> {
    try {
      return await this.withReadDb((db) =>
        exportPortableMappingReport(db, {
          format: input.format,
          appVersion: APP_VERSION,
          now: this.now,
        }),
      );
    } catch (err) {
      return {
        ok: false,
        format: input.format,
        filename: '',
        mimeType: 'text/plain',
        rowCount: 0,
        sha256: '',
        content: '',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getLibraryOverview(
    activeUncRoot: string,
    defaultTagStudioSourcePath: string,
  ): Promise<LibraryOverview> {
    const databaseExists = fs.existsSync(this.localDatabasePath);

    return this.withReadDb((db) => {
      const schemaVersion = getCurrentSchemaVersion(db);
      const counts = collectDatabaseTableCounts(db);

      const lastRunRow = db
        .prepare(
          `SELECT finished_at, status, source_fingerprint, report_json
           FROM import_runs
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get() as
        | {
            finished_at: string;
            status: string;
            source_fingerprint: string;
            report_json: string;
          }
        | undefined;

      let lastImport: LibraryOverview['lastImport'] = null;
      if (lastRunRow) {
        try {
          const parsed = JSON.parse(lastRunRow.report_json) as TagStudioImportReport;
          lastImport = {
            finishedAt: String(lastRunRow.finished_at),
            status: String(lastRunRow.status),
            sourceFingerprint: String(lastRunRow.source_fingerprint),
            importedEntries: parsed.reconciliation.entries.importedEntries,
            skippedSidecarEntries: parsed.reconciliation.entries.skippedSidecarEntries,
            importedTags: parsed.reconciliation.tags.importedTags,
          };
        } catch {
          lastImport = {
            finishedAt: String(lastRunRow.finished_at),
            status: String(lastRunRow.status),
            sourceFingerprint: String(lastRunRow.source_fingerprint),
            importedEntries: counts.mediaFiles,
            skippedSidecarEntries: 0,
            importedTags: counts.tags,
          };
        }
      }

      return {
        databasePath: this.localDatabasePath,
        databaseExists,
        schemaVersion,
        activeUncRoot,
        defaultTagStudioSourcePath,
        counts: {
          mediaFiles: counts.mediaFiles,
          tags: counts.tags,
          tagAliases: counts.tagAliases,
          mediaTags: counts.mediaTags,
          importRuns: counts.importRuns,
        },
        lastImport,
      };
    });
  }

  async importTagStudioCopy(
    input: ImportTagStudioInput | undefined,
    activeUncRoot: string,
    defaultTagStudioSourcePath: string,
  ): Promise<ImportTagStudioResult> {
    const sourceDbPath = input?.sourceDbPath?.trim() || defaultTagStudioSourcePath;
    if (!sourceDbPath) {
      return {
        ok: false,
        status: 'failed',
        message: 'TagStudio read-only source path is required.',
        importedEntries: 0,
        skippedSidecarEntries: 0,
        importedTags: 0,
        importedMediaTags: 0,
        sourceSha256: '',
      };
    }

    const uncRoot = input?.uncRoot?.trim() || activeUncRoot;
    try {
      await this.initialize();
      if (this.degradedState.degraded) {
        return {
          ok: false,
          status: 'failed',
          message: `READ_ONLY_DEGRADED: ${this.degradedReason()}`,
          importedEntries: 0,
          skippedSidecarEntries: 0,
          importedTags: 0,
          importedMediaTags: 0,
          sourceSha256: '',
        };
      }
      const report = await importTagStudioDatabase({
        sourceDbPath,
        targetDbPath: this.localDatabasePath,
        mode: 'import',
        rootId: DEFAULT_M1_ROOT_ID,
        canonicalUncRoot: uncRoot,
        force: input?.force ?? false,
      });

      if (report.status === 'succeeded') {
        await this.maybeTriggerDailyAutoBackup();
      }

      return {
        ok: true,
        status: report.status,
        message:
          report.status === 'already_imported'
            ? `Already imported (SHA-256: ${report.source.sha256Before.slice(0, 12)}...).`
            : `Imported ${report.reconciliation.entries.importedEntries} media files and ${report.reconciliation.tags.importedTags} tags (skipped ${report.reconciliation.entries.skippedSidecarEntries} sidecar files).`,
        importedEntries: report.reconciliation.entries.importedEntries,
        skippedSidecarEntries: report.reconciliation.entries.skippedSidecarEntries,
        importedTags: report.reconciliation.tags.importedTags,
        importedMediaTags: report.reconciliation.tagEntries.importedMediaTags,
        sourceSha256: report.source.sha256After,
      };
    } catch (error) {
      return {
        ok: false,
        status: 'failed',
        message: error instanceof Error ? error.message : String(error),
        importedEntries: 0,
        skippedSidecarEntries: 0,
        importedTags: 0,
        importedMediaTags: 0,
        sourceSha256: '',
      };
    }
  }
}
