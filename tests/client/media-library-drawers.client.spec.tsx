// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiagnosticsImportDrawer } from '../../src/client/DiagnosticsImportDrawer.tsx';
import { MediaFileDialogs } from '../../src/client/MediaFileDialogs.tsx';
import { MediaLibraryPanel } from '../../src/client/MediaLibraryPanel.tsx';
import { OpsDrawer } from '../../src/client/OpsDrawer.tsx';
import { en, type MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type { MediaSearchItem, OpsStatus, SpikeStatus } from '../../src/types.ts';

const t = (key: MediaLibraryKey): string => en[key];

const BASE_OPS_STATUS: OpsStatus = {
  localDataDir: '/tmp/dsh-ops',
  localDatabasePath: '/tmp/dsh-ops/library.sqlite3',
  backupDir: '/tmp/dsh-ops/backups',
  nasBackupDir: null,
  dailyRetentionCount: 14,
  preMigrateRetentionCount: 5,
  autoDailyBackup: true,
  lastAutoBackupAt: null,
  lastBackupSha256: null,
  degradedState: {
    degraded: false,
    reason: null,
    schemaVersion: 7,
    supportedMaxVersion: 7,
    healthOk: true,
    checkedAt: '2026-12-01T00:00:00.000Z',
  },
  backups: [],
};

const BASE_SPIKE_STATUS: SpikeStatus = {
  platform: 'win32',
  nodeVersion: 'v22.0.0',
  nodeSqliteAvailable: true,
  localDataDir: '/tmp/dsh-diag',
  localDatabasePath: '/tmp/dsh-diag/library.sqlite3',
  spikeOverridePath: '/tmp/dsh-diag/m1-spike.json',
  activeUncRoot: '\\\\NAS\\Share',
  roots: [{ rootId: 'nas-main', label: 'NAS Main', canonicalUncRoot: '\\\\NAS\\Share', enabled: true }],
  items: [
    {
      mediaId: 'm1-missing-file',
      label: 'Missing NAS sample',
      rootId: 'nas-main',
      relativePath: 'missing.mp4',
      scenario: 'missing_file',
    },
  ],
};

const SAMPLE_MEDIA: MediaSearchItem = {
  mediaId: '77',
  id: 77,
  rootId: 'nas-main',
  relativePath: '2026/10/sample.mp4',
  filename: 'sample.mp4',
  extension: '.mp4',
  title: 'Sample',
  catalogNumber: 'ABP-077',
  mediaDate: '2026-10-01',
  addedAt: '2026-10-01T00:00:00.000Z',
  status: 'indexed',
  revision: 2,
  tags: [{ id: 1, name: 'TagA', shorthand: null }],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('OpsDrawer', () => {
  it('creates manual backup, refreshes ops status, exports JSON/CSV, and preserves hidden state', async () => {
    const updatedOps: OpsStatus = {
      ...BASE_OPS_STATUS,
      backups: [
        {
          filename: 'library-20261201.sqlite3',
          path: '/tmp/dsh-ops/backups/library-20261201.sqlite3',
          kind: 'daily',
          size: 4096,
          mtimeIso: '2026-12-01T00:00:00.000Z',
        },
      ],
    };

    const createBackup = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true,
        backupPath: '/tmp/dsh-ops/backups/library-20261201.sqlite3',
        sha256: 'abcdef0123456789',
        prunedCount: 0,
      },
    }));
    const getOpsStatus = vi.fn(async () => ({ ok: true as const, value: updatedOps }));
    const exportMappingReport = vi.fn(async (input: { format: 'json' | 'csv' }) => ({
      ok: true as const,
      value: {
        ok: true,
        filename: `mapping.${input.format}`,
        mimeType: input.format === 'json' ? 'application/json' : 'text/csv',
        content: input.format === 'json' ? '[]' : 'id,path\n',
        rowCount: 3,
        sha256: '1234567890abcdef',
      },
    }));

    const onOpsStatusChange = vi.fn();
    const createObjectURL = vi.fn(() => 'blob:mock-report');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const ns = {
      createBackup,
      getOpsStatus,
      exportMappingReport,
    } as unknown as MediaLibraryNamespace;

    const { rerender } = render(
      <OpsDrawer
        t={t}
        mediaLibrary={ns}
        opsStatus={BASE_OPS_STATUS}
        hidden={false}
        onOpsStatusChange={onOpsStatusChange}
      />,
    );

    fireEvent.click(screen.getByTestId('create-backup-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('backup-result-banner').textContent).toContain('Backup OK:');
    });
    expect(createBackup).toHaveBeenCalledWith({ reason: 'manual' });
    expect(onOpsStatusChange).toHaveBeenCalledWith(updatedOps);

    rerender(
      <OpsDrawer
        t={t}
        mediaLibrary={ns}
        opsStatus={updatedOps}
        hidden={false}
        onOpsStatusChange={onOpsStatusChange}
      />,
    );
    expect(screen.getByTestId('ops-backup-list').textContent).toContain('library-20261201.sqlite3');

    fireEvent.click(screen.getByTestId('export-json-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('export-result-banner').textContent).toContain('mapping.json');
    });
    fireEvent.click(screen.getByTestId('export-csv-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('export-result-banner').textContent).toContain('mapping.csv');
    });
    expect(clickSpy).toHaveBeenCalledTimes(2);
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);

    // Hiding the drawer preserves its banner state via hidden attribute
    rerender(
      <OpsDrawer
        t={t}
        mediaLibrary={ns}
        opsStatus={updatedOps}
        hidden={true}
        onOpsStatusChange={onOpsStatusChange}
      />,
    );
    expect(screen.getByTestId('ops-panel').hasAttribute('hidden')).toBe(true);
    expect(screen.getByTestId('backup-result-banner').textContent).toContain('Backup OK:');
  });
});

describe('DiagnosticsImportDrawer', () => {
  it('hydrates default paths, submits copy-import, reports errors, and triggers M1 actions', async () => {
    const importTagStudioCopy = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: { ok: true, message: 'Imported 6 items cleanly' },
      })
      .mockResolvedValueOnce({
        ok: false as const,
        error: { message: 'Import RPC error' },
      });
    const onAction = vi.fn();
    const onImportSuccess = vi.fn(async () => {});
    const onError = vi.fn();

    const ns = { importTagStudioCopy } as unknown as MediaLibraryNamespace;

    const { rerender } = render(
      <DiagnosticsImportDrawer
        t={t}
        mediaLibrary={ns}
        hidden={false}
        status={BASE_SPIKE_STATUS}
        defaultSourcePath=""
        defaultUncRoot=""
        pendingMediaId={null}
        onAction={onAction}
        onImportSuccess={onImportSuccess}
        onError={onError}
      />,
    );

    expect((screen.getByTestId('import-submit-btn') as HTMLButtonElement).disabled).toBe(true);

    // Hydrates once overview defaults arrive
    rerender(
      <DiagnosticsImportDrawer
        t={t}
        mediaLibrary={ns}
        hidden={false}
        status={BASE_SPIKE_STATUS}
        defaultSourcePath="/tmp/ts_library.sqlite"
        defaultUncRoot={'\\\\NAS\\Share'}
        pendingMediaId={null}
        onAction={onAction}
        onImportSuccess={onImportSuccess}
        onError={onError}
      />,
    );

    expect((screen.getByTestId('import-source-input') as HTMLInputElement).value).toBe('/tmp/ts_library.sqlite');
    expect((screen.getByTestId('import-unc-input') as HTMLInputElement).value).toBe('\\\\NAS\\Share');

    fireEvent.click(screen.getByTestId('import-submit-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('import-result-banner').textContent).toBe('Imported 6 items cleanly');
    });
    expect(importTagStudioCopy).toHaveBeenCalledWith({
      sourceDbPath: '/tmp/ts_library.sqlite',
      uncRoot: '\\\\NAS\\Share',
    });
    expect(onImportSuccess).toHaveBeenCalledTimes(1);

    // Second submit returns RPC error -> forwarded to onError
    fireEvent.click(screen.getByTestId('import-submit-btn'));
    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith('Import RPC error');
    });

    // Trigger M1 open & reveal action buttons
    fireEvent.click(screen.getByRole('button', { name: en.openBtn }));
    fireEvent.click(screen.getByRole('button', { name: en.revealBtn }));
    expect(onAction).toHaveBeenNthCalledWith(1, 'open', 'm1-missing-file');
    expect(onAction).toHaveBeenNthCalledWith(2, 'reveal', 'm1-missing-file');
  });
});

describe('MediaFileDialogs', () => {
  it('supports Enter submit on move dialog, toggles busy state, and forwards delete success', async () => {
    const moveMedia = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true,
        message: 'Moved',
        mediaId: '77',
        rootId: 'nas-main',
        previousRelativePath: '2026/10/sample.mp4',
        relativePath: '2026/12/sample.mp4',
        revision: 3,
        mutationId: 1,
      },
    }));
    const deleteMedia = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true,
        message: 'Deleted',
        mediaId: '77',
        deletedTagCount: 1,
        trashRelativePath: '.trash/sample.mp4',
        fileSize: 100,
        mutationId: 2,
      },
    }));
    const onBusyChange = vi.fn();
    const onMoveSuccess = vi.fn(async () => {});
    const onDeleteSuccess = vi.fn(async () => {});
    const onCloseMove = vi.fn();
    const onCloseDelete = vi.fn();
    const ns = { moveMedia, deleteMedia } as unknown as MediaLibraryNamespace;

    const { rerender } = render(
      <MediaFileDialogs
        t={t}
        mediaLibrary={ns}
        moveTarget={SAMPLE_MEDIA}
        deleteTarget={null}
        isDegraded={false}
        onCloseMove={onCloseMove}
        onCloseDelete={onCloseDelete}
        onBusyChange={onBusyChange}
        onRevisionConflict={vi.fn()}
        onMoveSuccess={onMoveSuccess}
        onDeleteSuccess={onDeleteSuccess}
      />,
    );

    const input = screen.getByTestId('media-move-subdir-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '2026/12' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(onMoveSuccess).toHaveBeenCalledWith('2026/12/sample.mp4');
    });
    expect(onBusyChange).toHaveBeenNthCalledWith(1, true);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);

    rerender(
      <MediaFileDialogs
        t={t}
        mediaLibrary={ns}
        moveTarget={null}
        deleteTarget={SAMPLE_MEDIA}
        isDegraded={false}
        onCloseMove={onCloseMove}
        onCloseDelete={onCloseDelete}
        onBusyChange={onBusyChange}
        onRevisionConflict={vi.fn()}
        onMoveSuccess={onMoveSuccess}
        onDeleteSuccess={onDeleteSuccess}
      />,
    );

    fireEvent.click(screen.getByTestId('media-delete-confirm-btn'));
    await waitFor(() => {
      expect(onDeleteSuccess).toHaveBeenCalledWith('77', '.trash/sample.mp4', false);
    });

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseDelete).toHaveBeenCalledTimes(1);
  });
});

describe('MediaLibraryPanel inline onboarding import state preservation', () => {
  it('keeps DiagnosticsImportDrawer mounted and retains inline import edits across tab switches before Diagnostics is ever opened', async () => {
    const mediaLibrary = {
      spikeStatus: vi.fn(async () => ({ ok: true as const, value: BASE_SPIKE_STATUS })),
      getLibraryOverview: vi.fn(async () => ({
        ok: true as const,
        value: {
          databasePath: '/tmp/dsh-ops/library.sqlite3',
          databaseExists: true,
          schemaVersion: 8,
          activeUncRoot: '//NAS/Share',
          defaultTagStudioSourcePath: '/data/ts_library.sqlite',
          counts: {
            mediaFiles: 0,
            tags: 0,
            tagAliases: 0,
            mediaTags: 0,
            importRuns: 0,
          },
          latestImportRun: null,
        },
      })),
      getOpsStatus: vi.fn(async () => ({ ok: true as const, value: BASE_OPS_STATUS })),
      listTags: vi.fn(async () => ({ ok: true as const, value: { tags: [], ambiguousAliases: [] } })),
      searchMedia: vi.fn(async () => ({
        ok: true as const,
        value: {
          items: [],
          total: 0,
          limit: 50,
          offset: 0,
          hasMore: false,
          elapsedMs: 1,
          appliedTagIds: [],
          ambiguousAliases: [],
        },
      })),
    } as unknown as MediaLibraryNamespace;

    render(<MediaLibraryPanel t={t} mediaLibrary={mediaLibrary} />);

    const sourceInput = (await screen.findByTestId('import-source-input')) as HTMLInputElement;
    const uncInput = screen.getByTestId('import-unc-input') as HTMLInputElement;

    fireEvent.change(sourceInput, { target: { value: '/custom/edited/ts.sqlite' } });
    fireEvent.change(uncInput, { target: { value: '//CustomNAS/Videos' } });
    expect(sourceInput.value).toBe('/custom/edited/ts.sqlite');
    expect(uncInput.value).toBe('//CustomNAS/Videos');

    // Switch away to Ops tab without ever clicking Diagnostics
    fireEvent.click(screen.getByTestId('toggle-ops-panel-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('ops-panel').hidden).toBe(false);
    });

    // Return to Library tab and verify the inline import form retained edits
    fireEvent.click(screen.getByTestId('tab-library-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('diagnostics-drawer').hidden).toBe(false);
    });
    expect((screen.getByTestId('import-source-input') as HTMLInputElement).value).toBe('/custom/edited/ts.sqlite');
    expect((screen.getByTestId('import-unc-input') as HTMLInputElement).value).toBe('//CustomNAS/Videos');
  });
});
