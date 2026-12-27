// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackfillPerformerDraft } from '../../src/client/backfill-draft.ts';
import {
  buildServerDraftFields,
  computeTargetRelativePathPreview,
  findFrozenManifests,
  findSelectedStagingEntry,
  formatFileSize,
  reconcileStagingEntries,
} from '../../src/client/ingestion-model.ts';
import type { MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import { PerformerDraftSection } from '../../src/client/PerformerDraftSection.tsx';
import type { DraftTagPill } from '../../src/client/tag-draft-preview.ts';
import { DraftTagEditor } from '../../src/client/ui/DraftTagEditor.tsx';
import type { IngestionManifest, IngestionTask, StagingFileItem } from '../../src/types.ts';

const t = (key: MediaLibraryKey) => key;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeManifest(overrides: Partial<IngestionManifest> = {}): IngestionManifest {
  return {
    id: 1,
    filename: 'clip.mp4',
    sourceId: 'staging:clip.mp4:1024',
    tempPath: '/staging/clip.mp4',
    targetRootId: 'nas-main',
    targetRelativePath: 'ingested/2026/01/clip.mp4',
    title: 'Sample Title',
    catalogNumber: 'ABP-100',
    mediaDate: '2026-01-15',
    actresses: ['Alice'],
    tags: [{ name: 'ExistingTag', tagId: 10 }],
    metadataSource: null,
    checksumSha256: '',
    fileSize: 2048,
    state: 'planned',
    reviewDecision: 'pending',
    lastError: null,
    indexedMediaId: null,
    createdAt: '2026-01-15T00:00:00.000Z',
    updatedAt: '2026-01-15T00:00:00.000Z',
    ...overrides,
  };
}

function makeStagedFile(overrides: Partial<StagingFileItem> = {}): StagingFileItem {
  return {
    filename: 'clip.mp4',
    relativePath: 'clip.mp4',
    tempPath: '/staging/clip.mp4',
    targetRelativePath: 'ingested/clip.mp4',
    fileSize: 2048,
    mtimeIso: '2026-01-15T00:00:00.000Z',
    catalogNumber: 'ABP-100',
    manifestId: null,
    state: null,
    reviewDecision: null,
    ...overrides,
  };
}

describe('ingestion-model pure helpers', () => {
  it('formats byte sizes across B, KB, MB, and invalid inputs', () => {
    expect(formatFileSize(-1)).toBe('0 B');
    expect(formatFileSize(Number.NaN)).toBe('0 B');
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(2048)).toBe('2.0 KB');
    expect(formatFileSize(5 * 1024 * 1024)).toBe('5.0 MB');
  });

  it('reconciles staging files without assigning one manifest to two same-named files and appends frozen manifests', () => {
    const manifestA = makeManifest({ id: 10, tempPath: '/staging/a/dup.mp4', filename: 'dup.mp4' });
    const frozenManifest = makeManifest({
      id: 20,
      tempPath: '/staging/moved.mp4',
      filename: 'moved.mp4',
      state: 'moving',
    });
    const stagedA = makeStagedFile({
      filename: 'dup.mp4',
      relativePath: 'a/dup.mp4',
      tempPath: '/staging/a/dup.mp4',
      manifestId: 10,
    });
    const stagedB = makeStagedFile({
      filename: 'dup.mp4',
      relativePath: 'b/dup.mp4',
      tempPath: '/staging/b/dup.mp4',
      manifestId: null,
    });
    const runningTask: IngestionTask = {
      id: 99,
      op: 'commit',
      status: 'running',
      phase: 'copy',
      targetKey: 'manifest:20',
      message: 'moving',
      waitingWarning: false,
      startedAt: '2026-01-15T00:00:00.000Z',
      phaseStartedAt: '2026-01-15T00:00:00.000Z',
      finishedAt: null,
    };

    const frozen = findFrozenManifests([manifestA, frozenManifest], [runningTask]);
    expect(frozen.map((m) => m.id)).toEqual([20]);

    const entries = reconcileStagingEntries([stagedA, stagedB], [manifestA, frozenManifest], frozen);
    expect(entries.map((e) => e.key)).toEqual(['m:10', 'f:/staging/b/dup.mp4', 'm:20']);
    expect(entries[1]!.manifest).toBeNull();
  });

  it('migrates selected entry lookup from staging tempPath key to manifest key', () => {
    const manifest = makeManifest({ id: 42, tempPath: '/staging/video.mp4', filename: 'video.mp4' });
    const entries = reconcileStagingEntries(
      [makeStagedFile({ tempPath: '/staging/video.mp4', filename: 'video.mp4', manifestId: 42 })],
      [manifest],
      [],
    );

    expect(findSelectedStagingEntry(entries, 'f:/staging/video.mp4')?.key).toBe('m:42');
    expect(findSelectedStagingEntry(entries, 'm:42')?.key).toBe('m:42');
    expect(findSelectedStagingEntry(entries, 'm:999')).toBeNull();
  });

  it('builds server draft fields with resolved tag ordering and computes target relative path preview', () => {
    const manifest = makeManifest({
      id: 7,
      filename: 'clip.mp4',
      title: 'Title',
      mediaDate: '2025-11-02',
      tags: [{ name: 'BrandNew' }, { name: 'KnownTag', tagId: 5 }],
    });
    const [entry] = reconcileStagingEntries(
      [makeStagedFile({ manifestId: 7 })],
      [manifest],
      [],
    );

    const draft = buildServerDraftFields(entry!, null, 7);
    expect(draft).toEqual({
      title: 'Title',
      mediaDate: '2025-11-02',
      tagsText: 'KnownTag, BrandNew',
    });

    const fixedNow = new Date('2026-04-10T00:00:00.000Z');
    expect(computeTargetRelativePathPreview(entry!, 'ingested', true, '2025-11-02', fixedNow)).toBe(
      'ingested/2025/11/clip.mp4',
    );
    expect(computeTargetRelativePathPreview(entry!, 'ingested', true, '', fixedNow)).toBe(
      'ingested/2026/04/clip.mp4',
    );
    expect(computeTargetRelativePathPreview(entry!, 'ingested', false, '2025-11-02', fixedNow)).toBe(
      'ingested/clip.mp4',
    );

    const movingEntry = {
      ...entry!,
      targetRelativePath: 'locked/path/clip.mp4',
      manifest: { ...manifest, state: 'moving' as const },
    };
    expect(computeTargetRelativePathPreview(movingEntry, 'ingested', true, '2025-11-02', fixedNow)).toBe(
      'locked/path/clip.mp4',
    );
  });
});

describe('PerformerDraftSection', () => {
  it('opens inline edit on chip click and resets editing state when scopeKey changes', async () => {
    const mediaLibrary = {
      listTags: vi.fn().mockResolvedValue({
        ok: true,
        value: { tags: [], total: 0, ambiguousAliases: [] },
      }),
    } as unknown as MediaLibraryNamespace;
    const performers: readonly BackfillPerformerDraft[] = [
      {
        status: 'auto',
        rawName: 'Alice',
        normalizedName: 'alice',
        tagId: 101,
        tagName: 'Alice',
        alreadyAssigned: false,
        alreadyManual: false,
      },
    ];
    const onResolve = vi.fn();

    const { rerender } = render(
      <PerformerDraftSection
        t={t}
        mediaLibrary={mediaLibrary}
        performers={performers}
        disabled={false}
        scopeKey="media-1:0"
        onResolve={onResolve}
      />,
    );

    expect(screen.queryByTestId('backfill-performer-editor-alice')).toBeNull();
    fireEvent.click(screen.getByTestId('backfill-performer-edit-alice'));
    expect(screen.getByTestId('backfill-performer-editor-alice')).toBeTruthy();

    rerender(
      <PerformerDraftSection
        t={t}
        mediaLibrary={mediaLibrary}
        performers={performers}
        disabled={false}
        scopeKey="media-2:0"
        onResolve={onResolve}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByTestId('backfill-performer-editor-alice')).toBeNull();
    });
  });
});

describe('DraftTagEditor uncontrolled backfill sync and blacklist undo', () => {
  it('filters locked/duplicate tags on text input, preserves trailing separators, and restores existing tag metadata on blacklist undo', async () => {
    const mediaLibrary = {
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

    const pills: readonly DraftTagPill[] = [
      {
        tagName: 'StudioA',
        idx: 0,
        matchedTagId: 55,
        matchedTagName: 'StudioA',
        matchedVia: 'name',
        kind: 'studio',
      },
    ];
    const onChange = vi.fn();
    const onMessage = vi.fn();

    const { rerender } = render(
      <DraftTagEditor
        variant="backfill"
        t={t}
        mediaLibrary={mediaLibrary}
        scopeKey="m-1:0"
        pills={pills}
        lockedTags={[{ id: 1, name: 'LockedTag' }]}
        onChange={onChange}
        onError={() => undefined}
        onMessage={onMessage}
      />,
    );

    const input = screen.getByTestId('backfill-tags-input') as HTMLInputElement;
    expect(input.value).toBe('StudioA');

    fireEvent.change(input, { target: { value: 'LockedTag, StudioA, studioa, NewOne, ' } });
    expect(input.value).toBe('LockedTag, StudioA, studioa, NewOne, ');
    expect(onChange).toHaveBeenLastCalledWith({
      tagsText: 'LockedTag, StudioA, studioa, NewOne, ',
      tagNames: ['StudioA', 'NewOne'],
      source: 'text',
    });

    fireEvent.click(screen.getByTestId('backfill-blacklist-tag-0'));
    await waitFor(() => {
      expect(screen.getByTestId('backfill-blacklist-undo-btn')).toBeTruthy();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      tagsText: '',
      tagNames: [],
      source: 'list',
      pickedEntry: undefined,
      pickedAlreadyPresent: undefined,
    });

    rerender(
      <DraftTagEditor
        variant="backfill"
        t={t}
        mediaLibrary={mediaLibrary}
        scopeKey="m-1:0"
        pills={[]}
        lockedTags={[{ id: 1, name: 'LockedTag' }]}
        onChange={onChange}
        onError={() => undefined}
        onMessage={onMessage}
      />,
    );

    fireEvent.click(screen.getByTestId('backfill-blacklist-undo-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('backfill-blacklist-undo-bar')).toBeNull();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      tagsText: 'StudioA',
      tagNames: ['StudioA'],
      source: 'list',
      pickedEntry: {
        rawName: 'StudioA',
        matchedTagId: 55,
        matchedTagName: 'StudioA',
        matchedVia: 'name',
        kind: 'studio',
      },
      pickedAlreadyPresent: undefined,
    });
    expect(onMessage).toHaveBeenCalledWith('blacklistUndoneMsg');
  });
});
