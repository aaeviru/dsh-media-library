// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IngestionPanel } from '../../src/client/IngestionPanel.tsx';
import type { MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type { DraftTagPill } from '../../src/client/tag-draft-preview.ts';
import { DraftTagEditor } from '../../src/client/ui/DraftTagEditor.tsx';
import { FloatingContextMenu } from '../../src/client/ui/FloatingContextMenu.tsx';
import type { IngestionManifest, StagingFileItem } from '../../src/types.ts';

const t = (key: MediaLibraryKey) => key;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('FloatingContextMenu', () => {
  it('portals to document.body and clamps coordinates within viewport bounds', () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(640);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(480);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 260,
      bottom: 180,
      width: 260,
      height: 180,
      toJSON: () => ({}),
    });

    render(
      <div data-testid="clipping-host" style={{ overflow: 'hidden' }}>
        <FloatingContextMenu
          x={638}
          y={478}
          testId="test-floating-menu"
          header="Menu Header"
          onClose={() => undefined}
        >
          <button type="button" role="menuitem">
            Action
          </button>
        </FloatingContextMenu>
      </div>,
    );

    const menu = screen.getByTestId('test-floating-menu');
    expect(menu.parentElement).toBe(document.body);
    expect(screen.getByTestId('clipping-host').contains(menu)).toBe(false);
    expect(menu.style.left).toBe('372px');
    expect(menu.style.top).toBe('292px');
  });

  it('dismisses on outside pointerdown, Escape, blur, resize, and outside scroll while ignoring inside events', () => {
    const onClose = vi.fn();
    render(
      <div>
        <button type="button" data-testid="outside-btn">
          Outside
        </button>
        <FloatingContextMenu
          x={40}
          y={40}
          testId="dismiss-menu"
          header="Header"
          onClose={onClose}
        >
          <button type="button" role="menuitem" data-testid="inside-item">
            Inside
          </button>
        </FloatingContextMenu>
      </div>,
    );

    fireEvent.pointerDown(screen.getByTestId('inside-item'));
    fireEvent.scroll(screen.getByTestId('dismiss-menu'));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.pointerDown(screen.getByTestId('outside-btn'));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.blur(window);
    expect(onClose).toHaveBeenCalledTimes(3);

    fireEvent.resize(window);
    expect(onClose).toHaveBeenCalledTimes(4);

    fireEvent.scroll(window);
    expect(onClose).toHaveBeenCalledTimes(5);
  });
});

describe('DraftTagEditor', () => {
  const samplePills: readonly DraftTagPill[] = [
    {
      tagName: 'SpamTag',
      idx: 0,
      matchedTagId: null,
      matchedTagName: null,
      matchedVia: 'new',
    },
  ];

  function createMockMediaLibrary() {
    return {
      listTags: vi.fn().mockResolvedValue({
        ok: true,
        value: { tags: [], total: 0, ambiguousAliases: [] },
      }),
      addTagBlacklistEntries: vi.fn().mockResolvedValue({
        ok: true,
        value: { ok: true, added: [], addedCount: 1, alreadyPresentCount: 0, entries: [] },
      }),
      removeTagBlacklistEntry: vi.fn().mockResolvedValue({
        ok: true,
        value: { ok: true, removedCount: 1, entries: [] },
      }),
    } as unknown as MediaLibraryNamespace;
  }

  it('resets picker query, blacklist undo banner, and open chip context menu when scopeKey changes', async () => {
    const mediaLibrary = createMockMediaLibrary();
    const onRemove = vi.fn().mockReturnValue(null);
    const onRestore = vi.fn();

    const makeProps = (scopeKey: string) => ({
      t,
      mediaLibrary,
      scopeKey,
      testIdPrefix: 'demo',
      containerTestId: 'demo-container',
      heading: 'Draft Tags',
      pills: samplePills,
      editable: true,
      disabled: false,
      pickerPlaceholder: 'Pick tag',
      tagsText: 'SpamTag',
      onTagsTextChange: () => undefined,
      onPickTag: () => undefined,
      onCreateTag: () => undefined,
      onRemoveIndices: () => undefined,
      onClearAll: () => undefined,
      onBlacklistRemoveTag: onRemove,
      onBlacklistRestoreTag: onRestore,
      onError: () => undefined,
    });

    const { rerender } = render(<DraftTagEditor {...makeProps('item-1')} />);

    const pickerInput = screen.getByTestId('demo-tag-picker-input') as HTMLInputElement;
    fireEvent.change(pickerInput, { target: { value: 'abc' } });
    expect(pickerInput.value).toBe('abc');

    fireEvent.click(screen.getByTestId('demo-blacklist-tag-0'));
    await waitFor(() => {
      expect(screen.getByTestId('demo-blacklist-undo-bar')).toBeTruthy();
    });
    expect(onRemove).toHaveBeenCalledWith('SpamTag', 'spamtag');

    const chip = screen.getByTestId('demo-container').querySelector('[data-tag-name="SpamTag"]');
    expect(chip).toBeTruthy();
    fireEvent.contextMenu(chip!, { clientX: 50, clientY: 50 });
    expect(screen.getByTestId('demo-tag-context-menu')).toBeTruthy();

    rerender(<DraftTagEditor {...makeProps('item-2')} />);

    await waitFor(() => {
      expect((screen.getByTestId('demo-tag-picker-input') as HTMLInputElement).value).toBe('');
      expect(screen.queryByTestId('demo-blacklist-undo-bar')).toBeNull();
      expect(screen.queryByTestId('demo-tag-context-menu')).toBeNull();
    });
  });

  it('submits Chinese comma, ideographic comma, and newline separated draft tags identically to preview pills in IngestionPanel', async () => {
    const manifest: IngestionManifest = {
      id: 77,
      filename: 'clip.mp4',
      sourceId: 'staging:clip.mp4:1024',
      tempPath: '/tmp/staging/clip.mp4',
      targetRootId: 'nas-main',
      targetRelativePath: 'ingested/clip.mp4',
      title: 'Clip Title',
      catalogNumber: 'ABP-576',
      mediaDate: '2026-01-15',
      actresses: [],
      tags: [],
      metadataSource: null,
      checksumSha256: '',
      fileSize: 1024,
      state: 'planned',
      reviewDecision: 'pending',
      lastError: null,
      indexedMediaId: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const file: StagingFileItem = {
      filename: manifest.filename,
      relativePath: manifest.filename,
      tempPath: manifest.tempPath,
      targetRelativePath: manifest.targetRelativePath,
      fileSize: manifest.fileSize,
      mtimeIso: '2026-12-01T00:00:00.000Z',
      catalogNumber: manifest.catalogNumber,
      manifestId: manifest.id,
      state: manifest.state,
      reviewDecision: manifest.reviewDecision,
    };
    const reviewIngestion = vi.fn().mockResolvedValue({
      ok: true,
      value: { ok: true, manifest: { ...manifest, state: 'reviewed', reviewDecision: 'approved' } },
    });
    const mediaLibrary = {
      spikeStatus: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          platform: 'win32',
          nodeVersion: 'v22.0.0',
          nodeSqliteAvailable: true,
          localDataDir: '/tmp/dsh-test',
          localDatabasePath: '/tmp/dsh-test/library.sqlite3',
          spikeOverridePath: '/tmp/dsh-test/m1-spike.json',
          activeUncRoot: '\\\\NAS\\Share',
          ingestionTargetSubdir: 'ingested',
          ingestionAutoDateSubdir: true,
          roots: [{ rootId: 'nas-main', label: 'NAS Main', canonicalUncRoot: '\\\\NAS\\Share', enabled: true }],
          items: [],
        },
      }),
      listIngestionManifests: vi.fn().mockResolvedValue({ ok: true, value: [manifest] }),
      listIngestionTasks: vi.fn().mockResolvedValue({ ok: true, value: [] }),
      listPerformerAliases: vi.fn().mockResolvedValue({ ok: true, value: [] }),
      listPerformerReviewQueue: vi.fn().mockResolvedValue({ ok: true, value: [] }),
      listTags: vi.fn().mockResolvedValue({ ok: true, value: { tags: [], ambiguousAliases: [] } }),
      previewTagNames: vi.fn().mockResolvedValue({ ok: true, value: [] }),
      previewManifestPerformers: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          manifestId: manifest.id,
          canCommit: true,
          autoMatched: [],
          humanResolved: [],
          skipped: [],
          skippedEntries: [],
          pendingReview: [],
          normalTags: [],
        },
      }),
      scanStagingFiles: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          ok: true,
          stagingDir: '/tmp/staging',
          targetRootId: 'nas-main',
          targetSubdir: 'ingested',
          autoDateSubdir: true,
          elapsedMs: 1,
          files: [file],
          manifests: [manifest],
        },
      }),
      reviewIngestion,
    } as unknown as MediaLibraryNamespace;

    render(<IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} onCommitted={() => undefined} />);

    fireEvent.click(screen.getByTestId('ingestion-scan-btn'));
    const row = await screen.findByTestId('ingestion-row-77');
    fireEvent.click(row);

    const input = await screen.findByTestId('ingestion-tags-input');
    fireEvent.change(input, { target: { value: 'Alpha，Beta、Gamma,Delta' } });

    const preview = await screen.findByTestId('ingestion-tag-preview');
    const renderedNames = Array.from(preview.querySelectorAll('[data-tag-name]')).map((el) =>
      el.getAttribute('data-tag-name'),
    );
    expect(renderedNames).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta']);

    fireEvent.click(screen.getByTestId('ingestion-approve-btn'));
    await waitFor(() => {
      expect(reviewIngestion).toHaveBeenCalledWith(
        expect.objectContaining({
          manifestId: 77,
          decision: 'approved',
          newTagNames: ['Alpha', 'Beta', 'Gamma', 'Delta'],
        }),
      );
    });
  });
});
