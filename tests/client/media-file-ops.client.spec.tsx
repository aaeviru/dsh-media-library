// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaLibraryPanel } from '../../src/client/MediaLibraryPanel.tsx';
import { en, type MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type {
  DeleteMediaResult,
  LibraryOverview,
  ListTagsResult,
  MediaSearchItem,
  MoveMediaResult,
  OpsStatus,
  SearchMediaResult,
  SpikeStatus,
} from '../../src/types.ts';

const t = (key: MediaLibraryKey): string => en[key];

const SAMPLE_ITEMS: MediaSearchItem[] = [
  {
    mediaId: '101',
    id: 101,
    rootId: 'nas-main',
    relativePath: '2026/11/clip-101.mp4',
    filename: 'clip-101.mp4',
    extension: '.mp4',
    title: 'Sample Clip 101',
    catalogNumber: 'FC2-PPV-101',
    mediaDate: '2026-11-15',
    addedAt: '2026-11-15T10:00:00.000Z',
    status: 'indexed',
    revision: 3,
    tags: [
      { id: 1, name: 'Alpha', shorthand: null },
      { id: 2, name: 'Beta', shorthand: null },
    ],
  },
  {
    mediaId: '102',
    id: 102,
    rootId: 'nas-main',
    relativePath: 'root-only.mkv',
    filename: 'root-only.mkv',
    extension: '.mkv',
    title: null,
    catalogNumber: null,
    mediaDate: null,
    addedAt: '2026-11-16T10:00:00.000Z',
    status: 'indexed',
    revision: 1,
    tags: [],
  },
];

function createMockNamespace(options?: {
  readonly items?: readonly MediaSearchItem[];
  readonly degraded?: boolean;
  readonly moveMedia?: (input: { mediaId: string; targetSubdir: string; expectedRevision: number }) => Promise<{ ok: true; value: MoveMediaResult }>;
  readonly deleteMedia?: (input: { mediaId: string; expectedRevision: number; purgeMissing?: boolean | undefined }) => Promise<{ ok: true; value: DeleteMediaResult }>;
}) {
  const currentItems = [...(options?.items ?? SAMPLE_ITEMS)];

  const spikeStatusValue: SpikeStatus = {
    platform: 'win32',
    nodeVersion: 'v22.0.0',
    nodeSqliteAvailable: true,
    localDataDir: '/tmp/dsh-test',
    localDatabasePath: '/tmp/dsh-test/library.sqlite3',
    spikeOverridePath: '/tmp/dsh-test/m1-spike.json',
    activeUncRoot: '\\\\NAS\\RealShare',
    roots: [{ rootId: 'nas-main', label: 'NAS Main', canonicalUncRoot: '\\\\NAS\\RealShare', enabled: true }],
    items: [],
  };

  const overviewValue: LibraryOverview = {
    databasePath: '/tmp/dsh-test/library.sqlite3',
    databaseExists: true,
    schemaVersion: 7,
    activeUncRoot: '\\\\NAS\\RealShare',
    defaultTagStudioSourcePath: '',
    counts: { mediaFiles: currentItems.length, tags: 2, tagAliases: 0, mediaTags: 2, importRuns: 0 },
    lastImport: null,
  };

  const opsValue: OpsStatus = {
    localDataDir: '/tmp/dsh-test',
    localDatabasePath: '/tmp/dsh-test/library.sqlite3',
    backupDir: '/tmp/dsh-test/backups',
    nasBackupDir: null,
    dailyRetentionCount: 14,
    preMigrateRetentionCount: 5,
    autoDailyBackup: true,
    lastAutoBackupAt: null,
    lastBackupSha256: null,
    degradedState: {
      degraded: options?.degraded ?? false,
      reason: options?.degraded ? 'Schema mismatch' : null,
      schemaVersion: 7,
      supportedMaxVersion: 7,
      healthOk: !options?.degraded,
      checkedAt: '2026-12-01T00:00:00.000Z',
    },
    backups: [],
  };

  const listTagsValue: ListTagsResult = {
    tags: [
      { id: 1, name: 'Alpha', normalizedName: 'alpha', shorthand: null, aliases: [], mediaCount: 1, revision: 1, archived: false, mergedIntoId: null },
      { id: 2, name: 'Beta', normalizedName: 'beta', shorthand: null, aliases: [], mediaCount: 1, revision: 1, archived: false, mergedIntoId: null },
    ],
    ambiguousAliases: [],
  };

  const searchMedia = vi.fn(async (): Promise<{ ok: true; value: SearchMediaResult }> => ({
    ok: true,
    value: {
      items: currentItems,
      nextCursor: null,
      totalMatching: currentItems.length,
      elapsedMs: 1.5,
      resolvedTagIds: [],
      unresolvedTagQueries: [],
      ambiguousAliases: [],
    },
  }));

  const getLibraryOverview = vi.fn(async () => ({ ok: true as const, value: overviewValue }));
  const listTags = vi.fn(async () => ({ ok: true as const, value: listTagsValue }));
  const moveMedia = vi.fn(
    options?.moveMedia ??
      (async (input) => ({
        ok: true as const,
        value: {
          ok: true,
          message: 'Moved',
          mediaId: input.mediaId,
          rootId: 'nas-main',
          previousRelativePath: '2026/11/clip-101.mp4',
          relativePath: `${input.targetSubdir}/clip-101.mp4`,
          revision: input.expectedRevision + 1,
          mutationId: 50,
        },
      })),
  );
  const deleteMedia = vi.fn(
    options?.deleteMedia ??
      (async (input) => ({
        ok: true as const,
        value: {
          ok: true,
          message: 'Deleted',
          mediaId: input.mediaId,
          deletedTagCount: 2,
          trashRelativePath: '.trash/clip-101.2026-12-01T00-00-00-000Z-deadbeef.mp4',
          fileSize: 2048,
          mutationId: 51,
        },
      })),
  );

  const ns = {
    spikeStatus: vi.fn(async () => ({ ok: true as const, value: spikeStatusValue })),
    getLibraryOverview,
    getOpsStatus: vi.fn(async () => ({ ok: true as const, value: opsValue })),
    listTags,
    searchMedia,
    moveMedia,
    deleteMedia,
    openMedia: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, mediaId: '101', action: 'open' as const, resolvedUncPath: '\\\\NAS\\RealShare\\2026\\11\\clip-101.mp4', elapsedMs: 1 } })),
    revealMedia: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, mediaId: '101', action: 'reveal' as const, resolvedUncPath: '\\\\NAS\\RealShare\\2026\\11\\clip-101.mp4', elapsedMs: 1 } })),
  } as unknown as MediaLibraryNamespace;

  return { ns, searchMedia, getLibraryOverview, listTags, moveMedia, deleteMedia };
}

afterEach(() => {
  cleanup();
});

describe('MediaLibraryPanel Move & Soft-Delete Dialogs (Issue #83)', () => {
  it('validates move subdir live, blocks traversal/same-target, submits moveMedia, and refreshes', async () => {
    const { ns, searchMedia, getLibraryOverview, moveMedia } = createMockNamespace();
    render(<MediaLibraryPanel t={t} mediaLibrary={ns} />);

    const moveBtn = await screen.findByTestId('move-media-btn-101');
    fireEvent.click(moveBtn);

    const dialog = screen.getByTestId('media-move-dialog');
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');

    const input = screen.getByTestId('media-move-subdir-input') as HTMLInputElement;
    const confirmBtn = screen.getByTestId('media-move-confirm-btn') as HTMLButtonElement;

    // Pre-filled with current parent subdir -> same-target error disables confirm
    expect(input.value).toBe('2026/11');
    expect(confirmBtn.disabled).toBe(true);
    expect(screen.getByTestId('media-move-validation-error').textContent).toBe(en.moveMediaErrSameTarget);

    // Traversal and .trash rejected live
    fireEvent.change(input, { target: { value: '../secret' } });
    expect(confirmBtn.disabled).toBe(true);
    expect(screen.getByTestId('media-move-validation-error').textContent).toBe(en.moveMediaErrTraversal);

    fireEvent.change(input, { target: { value: '.trash' } });
    expect(confirmBtn.disabled).toBe(true);
    expect(screen.getByTestId('media-move-validation-error').textContent).toBe(en.moveMediaErrTraversal);

    // Empty rejected live
    fireEvent.change(input, { target: { value: '   ' } });
    expect(confirmBtn.disabled).toBe(true);
    expect(screen.getByTestId('media-move-validation-error').textContent).toBe(en.moveMediaErrInvalidSubdir);

    // Valid target enables confirm and shows live preview
    fireEvent.change(input, { target: { value: '2026\\12' } });
    expect(confirmBtn.disabled).toBe(false);
    expect(screen.queryByTestId('media-move-validation-error')).toBeNull();
    expect(screen.getByTestId('media-move-target-preview').textContent).toContain('2026/12/clip-101.mp4');

    const searchCountBefore = searchMedia.mock.calls.length;
    const overviewCountBefore = getLibraryOverview.mock.calls.length;
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(screen.queryByTestId('media-move-dialog')).toBeNull();
    });
    expect(moveMedia).toHaveBeenCalledTimes(1);
    expect(moveMedia).toHaveBeenCalledWith({
      mediaId: '101',
      targetSubdir: '2026/12',
      expectedRevision: 3,
    });
    expect(screen.getByTestId('media-op-status-banner').textContent).toContain('2026/12/clip-101.mp4');
    expect(searchMedia.mock.calls.length).toBeGreaterThan(searchCountBefore);
    expect(getLibraryOverview.mock.calls.length).toBeGreaterThan(overviewCountBefore);
  });

  it('keeps move dialog open on error and refreshes search on REVISION_CONFLICT', async () => {
    const { ns, searchMedia } = createMockNamespace({
      moveMedia: async () => ({
        ok: true,
        value: {
          ok: false,
          code: 'REVISION_CONFLICT',
          message: 'Revision mismatch',
        },
      }),
    });
    render(<MediaLibraryPanel t={t} mediaLibrary={ns} />);

    fireEvent.click(await screen.findByTestId('move-media-btn-101'));
    fireEvent.change(screen.getByTestId('media-move-subdir-input'), { target: { value: '2026/12' } });
    const searchBefore = searchMedia.mock.calls.length;
    fireEvent.click(screen.getByTestId('media-move-confirm-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('media-move-error').textContent).toBe(en.errRevisionConflict);
    });
    expect(screen.getByTestId('media-move-dialog')).toBeTruthy();
    await waitFor(() => {
      expect(searchMedia.mock.calls.length).toBeGreaterThan(searchBefore);
    });

    // Escape closes dialog when not submitting
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('media-move-dialog')).toBeNull();
  });

  it('requires delete confirmation dialog, cancels cleanly, and refreshes search/overview/tags on confirm', async () => {
    const { ns, searchMedia, getLibraryOverview, listTags, deleteMedia } = createMockNamespace();
    render(<MediaLibraryPanel t={t} mediaLibrary={ns} />);

    // Select row 101 first to verify selection is cleared after deletion
    const checkbox = (await screen.findByTestId('select-media-checkbox-101')) as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);

    // Open delete dialog and cancel -> no RPC call
    fireEvent.click(screen.getByTestId('delete-media-btn-101'));
    const dialog = screen.getByTestId('media-delete-dialog');
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.textContent).toContain('.trash');
    fireEvent.click(screen.getByTestId('media-delete-cancel-btn'));
    expect(screen.queryByTestId('media-delete-dialog')).toBeNull();
    expect(deleteMedia).not.toHaveBeenCalled();

    // Open again and confirm
    fireEvent.click(screen.getByTestId('delete-media-btn-101'));
    const searchBefore = searchMedia.mock.calls.length;
    const overviewBefore = getLibraryOverview.mock.calls.length;
    const tagsBefore = listTags.mock.calls.length;

    fireEvent.click(screen.getByTestId('media-delete-confirm-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('media-delete-dialog')).toBeNull();
    });

    expect(deleteMedia).toHaveBeenCalledTimes(1);
    expect(deleteMedia).toHaveBeenCalledWith({ mediaId: '101', expectedRevision: 3 });
    expect(screen.getByTestId('media-op-status-banner').textContent).toContain('.trash/clip-101.');
    expect(searchMedia.mock.calls.length).toBeGreaterThan(searchBefore);
    expect(getLibraryOverview.mock.calls.length).toBeGreaterThan(overviewBefore);
    expect(listTags.mock.calls.length).toBeGreaterThan(tagsBefore);
    expect((screen.getByTestId('select-media-checkbox-101') as HTMLInputElement).checked).toBe(false);
  });

  it('keeps delete dialog open on error and supports context menu triggers + degraded mode disable', async () => {
    const { ns } = createMockNamespace({
      deleteMedia: async () => ({
        ok: true,
        value: {
          ok: false,
          code: 'FILE_NOT_FOUND',
          message: 'Source file missing on disk',
        },
      }),
    });
    const { unmount } = render(<MediaLibraryPanel t={t} mediaLibrary={ns} />);

    const row = await screen.findByTestId('media-row-102');

    // Context menu -> Move dialog (root-only file pre-fills empty subdir)
    fireEvent.contextMenu(row, { clientX: 50, clientY: 50 });
    expect(screen.getByTestId('media-row-context-menu')).toBeTruthy();
    fireEvent.click(screen.getByTestId('ctx-move-media'));
    expect((screen.getByTestId('media-move-subdir-input') as HTMLInputElement).value).toBe('');
    fireEvent.click(screen.getByTestId('media-move-cancel-btn'));

    // Context menu -> Delete dialog -> error stays open
    fireEvent.contextMenu(row, { clientX: 50, clientY: 50 });
    fireEvent.click(screen.getByTestId('ctx-delete-media'));
    fireEvent.click(screen.getByTestId('media-delete-confirm-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('media-delete-error').textContent).toContain('Source file missing on disk');
    });
    expect(screen.getByTestId('media-delete-dialog')).toBeTruthy();
    unmount();

    // Degraded mode disables row and context-menu move/delete buttons
    const degradedMock = createMockNamespace({ degraded: true });
    render(<MediaLibraryPanel t={t} mediaLibrary={degradedMock.ns} />);
    const degradedMoveBtn = (await screen.findByTestId('move-media-btn-101')) as HTMLButtonElement;
    const degradedDeleteBtn = screen.getByTestId('delete-media-btn-101') as HTMLButtonElement;
    expect(degradedMoveBtn.disabled).toBe(true);
    expect(degradedDeleteBtn.disabled).toBe(true);

    fireEvent.contextMenu(screen.getByTestId('media-row-101'), { clientX: 40, clientY: 40 });
    expect((screen.getByTestId('ctx-move-media') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('ctx-delete-media') as HTMLButtonElement).disabled).toBe(true);
  });

  it('supports missing-record purge mode, non-launching recheck recovery, and FILE_NOT_FOUND fallback (#139)', async () => {
    const { ns, deleteMedia } = createMockNamespace({
      deleteMedia: async (input) => {
        if (input.purgeMissing) {
          return {
            ok: true as const,
            value: {
              ok: true,
              message: 'Removed missing catalog record',
              mediaId: input.mediaId,
              deletedTagCount: 1,
              purgedMissing: true,
              mutationId: 9,
            },
          };
        }
        return {
          ok: true as const,
          value: {
            ok: false,
            code: 'FILE_NOT_FOUND',
            message: 'Source file not found',
          },
        };
      },
    });
    const probeMedia = vi.fn(async (mediaId: string) => ({
      ok: true as const,
      value: {
        ok: true as const,
        mediaId,
        action: 'probe' as const,
        resolvedUncPath: '\\\\NAS\\RealShare\\2026\\11\\clip-101.mp4',
        elapsedMs: 1,
      },
    }));
    (ns as unknown as { probeMedia: typeof probeMedia }).probeMedia = probeMedia;

    render(<MediaLibraryPanel t={t} mediaLibrary={ns} />);

    // Open delete dialog on row 101 -> normal delete returns FILE_NOT_FOUND -> switch to purge mode
    fireEvent.click(await screen.findByTestId('delete-media-btn-101'));
    fireEvent.click(screen.getByTestId('media-delete-confirm-btn'));
    const switchPurgeBtn = await screen.findByTestId('media-delete-switch-purge-btn');
    fireEvent.click(switchPurgeBtn);

    // Recheck button recovers status to indexed and switches back out of purge mode
    fireEvent.click(await screen.findByTestId('media-delete-recheck-btn'));
    await waitFor(() => {
      expect(probeMedia).toHaveBeenCalledWith('101');
      expect(screen.getByTestId('media-delete-probe-note').textContent).toBe(en.probeMediaRecoveredMsg);
      expect(screen.getByTestId('media-delete-confirm-btn').textContent).toBe(en.deleteMediaConfirmBtn);
    });

    // Trigger FILE_NOT_FOUND -> switch to purge -> confirm purgeMissing: true
    fireEvent.click(screen.getByTestId('media-delete-confirm-btn'));
    fireEvent.click(await screen.findByTestId('media-delete-switch-purge-btn'));
    expect(screen.getByTestId('media-delete-confirm-btn').textContent).toBe(en.deleteMediaPurgeBtn);
    fireEvent.click(screen.getByTestId('media-delete-confirm-btn'));

    await waitFor(() => {
      expect(deleteMedia).toHaveBeenLastCalledWith({
        mediaId: '101',
        expectedRevision: 3,
        purgeMissing: true,
      });
      expect(screen.queryByTestId('media-delete-dialog')).toBeNull();
      expect(screen.getByTestId('media-op-status-banner').textContent).toBe(en.deleteMediaPurgedSuccess);
    });
  });

  it('persists probeMedia before exiting purge mode on FILE_EXISTS_ON_DISK (#139)', async () => {
    const { ns } = createMockNamespace({
      deleteMedia: async () => ({
        ok: true as const,
        value: {
          ok: false,
          code: 'FILE_EXISTS_ON_DISK',
          message: 'File exists on disk',
        },
      }),
    });
    const probeMedia = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          ok: false as const,
          code: 'NAS_OFFLINE_OR_TIMEOUT',
          message: 'NAS offline',
        },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          ok: true as const,
          mediaId: '101',
          action: 'probe' as const,
          resolvedUncPath: '\\\\NAS\\RealShare\\2026\\11\\clip-101.mp4',
          elapsedMs: 1,
        },
      });
    (ns as unknown as { probeMedia: typeof probeMedia }).probeMedia = probeMedia;

    render(<MediaLibraryPanel t={t} mediaLibrary={ns} />);

    // Enter purge mode via FILE_NOT_FOUND? Mock returns FILE_EXISTS_ON_DISK directly once in purge mode,
    // so override the first deleteMedia response to FILE_NOT_FOUND to reach purge mode cleanly.
    const deleteMediaMock = ns.deleteMedia as ReturnType<typeof vi.fn>;
    deleteMediaMock.mockResolvedValueOnce({
      ok: true as const,
      value: {
        ok: false,
        code: 'FILE_NOT_FOUND',
        message: 'Source file not found',
      },
    });

    fireEvent.click(await screen.findByTestId('delete-media-btn-101'));
    fireEvent.click(screen.getByTestId('media-delete-confirm-btn'));
    fireEvent.click(await screen.findByTestId('media-delete-switch-purge-btn'));
    expect(screen.getByTestId('media-delete-confirm-btn').textContent).toBe(en.deleteMediaPurgeBtn);

    // 1. First FILE_EXISTS_ON_DISK with failed probeMedia -> keeps purge mode & recheck button
    fireEvent.click(screen.getByTestId('media-delete-confirm-btn'));
    await waitFor(() => {
      expect(probeMedia).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('media-delete-error').textContent).toBe(en.deleteMediaExistsOnDiskErr);
      expect(screen.getByTestId('media-delete-recheck-btn')).toBeTruthy();
      expect(screen.getByTestId('media-delete-confirm-btn').textContent).toBe(en.deleteMediaPurgeBtn);
    });

    // 2. Second FILE_EXISTS_ON_DISK with successful probeMedia -> exits purge mode
    fireEvent.click(screen.getByTestId('media-delete-confirm-btn'));
    await waitFor(() => {
      expect(probeMedia).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('media-delete-confirm-btn').textContent).toBe(en.deleteMediaConfirmBtn);
    });
  });
});
