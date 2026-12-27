// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaLibraryPanel } from '../../src/client/MediaLibraryPanel.tsx';
import { en, type MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type { MediaSearchItem, TagSummary } from '../../src/types.ts';

const t = (key: MediaLibraryKey): string => en[key];

function makeTag(id: number, name: string): TagSummary {
  return {
    id,
    name,
    normalizedName: name.toLowerCase(),
    shorthand: null,
    aliases: [],
    mediaCount: 1,
    revision: 1,
    archived: false,
    mergedIntoId: null,
    kind: 'custom',
    isCategory: false,
    topGroupKey: null,
    topGroupColorSlot: null,
    topGroupRank: null,
    topGroupNames: [],
    parentIds: [],
    childIds: [],
    parents: [],
    children: [],
    activeDescendantCount: 0,
  };
}

function makeMediaItem(id: string, filename: string): MediaSearchItem {
  return {
    id: Number(id),
    mediaId: id,
    rootId: 'nas-main',
    relativePath: `2026/${filename}`,
    filename,
    extension: '.mp4',
    title: `Title ${id}`,
    catalogNumber: `CAT-${id}`,
    mediaDate: '2026-01-15',
    addedAt: '2026-01-15T00:00:00.000Z',
    status: 'indexed',
    revision: 1,
    tags: [],
  };
}

function createBaseNamespace(overrides: Record<string, unknown> = {}) {
  return {
    spikeStatus: vi.fn(async () => ({
      ok: true as const,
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
    })),
    getLibraryOverview: vi.fn(async () => ({
      ok: true as const,
      value: {
        counts: { mediaFiles: 2, tags: 2, tagAliases: 0 },
        activeUncRoot: '\\\\NAS\\Share',
        databasePath: '/tmp/dsh-test/library.sqlite3',
        defaultTagStudioSourcePath: '',
      },
    })),
    getOpsStatus: vi.fn(async () => ({
      ok: true as const,
      value: {
        degradedState: { degraded: false, reason: null },
        backups: [],
        backupDir: '/tmp/dsh-test/backups',
        nasBackupDir: null,
      },
    })),
    listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: [] })),
    listTagBlacklist: vi.fn(async () => ({ ok: true as const, value: [] })),
    listTags: vi.fn(async () => ({ ok: true as const, value: { tags: [], ambiguousAliases: [] } })),
    searchMedia: vi.fn(async () => ({
      ok: true as const,
      value: {
        items: [makeMediaItem('101', 'alpha.mp4'), makeMediaItem('102', 'beta.mp4')],
        nextCursor: null,
        totalMatching: 2,
        elapsedMs: 1,
      },
    })),
    ...overrides,
  } as unknown as MediaLibraryNamespace;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('MediaLibraryPanel split into useMediaLibrarySearch and LibrarySearchView (#160 B4)', () => {
  it('preserves search filter inputs and selected rows across tab switches', async () => {
    const mediaLibrary = createBaseNamespace();
    render(<MediaLibraryPanel t={t} mediaLibrary={mediaLibrary} />);

    const keywordInput = (await screen.findByTestId('search-keyword-input')) as HTMLInputElement;
    const checkbox = (await screen.findByTestId('select-media-checkbox-101')) as HTMLInputElement;

    fireEvent.change(keywordInput, { target: { value: 'AlphaQuery' } });
    fireEvent.click(checkbox);
    expect(keywordInput.value).toBe('AlphaQuery');
    expect(checkbox.checked).toBe(true);

    fireEvent.click(screen.getByTestId('toggle-tag-mgmt-btn'));
    expect(screen.getByTestId('library-main-view').hidden).toBe(true);

    fireEvent.click(screen.getByTestId('tab-library-btn'));
    expect(screen.getByTestId('library-main-view').hidden).toBe(false);
    expect((screen.getByTestId('search-keyword-input') as HTMLInputElement).value).toBe('AlphaQuery');
    expect((screen.getByTestId('select-media-checkbox-101') as HTMLInputElement).checked).toBe(true);
  });

  it('refreshes selected filter chip metadata after a tag rename in TagManagementPanel', async () => {
    let currentName = 'OldName';
    const mediaLibrary = createBaseNamespace({
      listTags: vi.fn(async () => ({
        ok: true as const,
        value: { tags: [makeTag(7, currentName)], ambiguousAliases: [] },
      })),
      renameTag: vi.fn(async () => {
        currentName = 'RenamedTag';
        return { ok: true as const, value: { ok: true as const, tagId: 7, revision: 2 } };
      }),
    });

    render(<MediaLibraryPanel t={t} mediaLibrary={mediaLibrary} />);

    fireEvent.click(await screen.findByTestId('tag-option-7'));
    expect((await screen.findByTestId('active-tag-chip-7')).textContent).toContain('OldName');

    fireEvent.click(screen.getByTestId('toggle-tag-mgmt-btn'));
    fireEvent.click(await screen.findByTestId('tagmgmt-row-7'));
    fireEvent.change(await screen.findByTestId('tagmgmt-rename-input'), {
      target: { value: 'RenamedTag' },
    });
    fireEvent.click(screen.getByTestId('tagmgmt-rename-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('active-tag-chip-7').textContent).toContain('RenamedTag');
    });
  });

  it('discards out-of-order listTags responses in useMediaLibrarySearch so stale queries cannot overwrite newer suggestions', async () => {
    const staleTag = makeTag(1, 'StaleSuggestion');
    const freshTag = makeTag(2, 'FreshSuggestion');
    let resolveSlow: ((value: { ok: true; value: { tags: TagSummary[]; ambiguousAliases: [] } }) => void) | null = null;

    const listTags = vi.fn((input?: { query?: string }) => {
      if (input?.query === 'slow') {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      if (input?.query === 'fast') {
        return Promise.resolve({
          ok: true as const,
          value: { tags: [freshTag], ambiguousAliases: [] },
        });
      }
      return Promise.resolve({
        ok: true as const,
        value: { tags: [], ambiguousAliases: [] },
      });
    });

    const mediaLibrary = createBaseNamespace({ listTags });
    render(<MediaLibraryPanel t={t} mediaLibrary={mediaLibrary} />);

    const tagSearch = await screen.findByTestId('tag-search-input');
    fireEvent.change(tagSearch, { target: { value: 'slow' } });
    fireEvent.change(tagSearch, { target: { value: 'fast' } });

    expect(await screen.findByTestId('tag-option-2')).toBeTruthy();

    await act(async () => {
      resolveSlow!({ ok: true, value: { tags: [staleTag], ambiguousAliases: [] } });
    });

    expect(screen.getByTestId('tag-option-2')).toBeTruthy();
    expect(screen.queryByTestId('tag-option-1')).toBeNull();
  });
});
