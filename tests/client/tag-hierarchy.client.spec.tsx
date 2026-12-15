// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaLibraryPanel } from '../../src/client/MediaLibraryPanel.tsx';
import { TagManagementPanel } from '../../src/client/TagManagementPanel.tsx';
import { en, type MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type { OpsStatus, SpikeStatus, TagSummary } from '../../src/types.ts';

const t = (key: MediaLibraryKey): string => en[key];

function makeTag(overrides: Partial<TagSummary> & Pick<TagSummary, 'id' | 'name'>): TagSummary {
  return {
    id: overrides.id,
    name: overrides.name,
    normalizedName: overrides.normalizedName ?? overrides.name.toLowerCase(),
    shorthand: overrides.shorthand ?? null,
    aliases: overrides.aliases ?? [],
    mediaCount: overrides.mediaCount ?? 1,
    revision: overrides.revision ?? 1,
    archived: overrides.archived ?? false,
    mergedIntoId: overrides.mergedIntoId ?? null,
    parentIds: overrides.parentIds ?? [],
    childIds: overrides.childIds ?? [],
    parents: overrides.parents ?? [],
    children: overrides.children ?? [],
    activeDescendantCount: overrides.activeDescendantCount ?? 0,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TagManagementPanel hierarchy controls (M5-A #125 B4)', () => {
  it('displays parents/children, adds and removes parent via TagPicker, surfaces cycle errors, and warns before archiving parent tags', async () => {
    const parentTag = makeTag({
      id: 10,
      name: 'Uniform',
      childIds: [20],
      children: [{ id: 20, name: 'OL Suit', archived: false }],
      activeDescendantCount: 1,
      revision: 2,
    });
    const childTag = makeTag({
      id: 20,
      name: 'OL Suit',
      parentIds: [10],
      parents: [{ id: 10, name: 'Uniform', archived: false }],
      revision: 3,
    });
    const secondParent = makeTag({
      id: 30,
      name: 'Office Drama',
      revision: 1,
    });

    const listTags = vi.fn(async (input?: { query?: string }) => {
      const all = [parentTag, childTag, secondParent];
      const q = input?.query?.trim().toLowerCase() ?? '';
      const filtered = q ? all.filter((item) => item.name.toLowerCase().includes(q)) : all;
      return { ok: true as const, value: { tags: filtered, ambiguousAliases: [] } };
    });

    const addTagParent = vi
      .fn()
      .mockResolvedValueOnce({ ok: true as const, value: { ok: true as const, tagId: 20, revision: 4, mutationId: 91 } })
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          ok: false as const,
          code: 'TAG_PARENT_CYCLE' as const,
          message: 'Adding parent #20 to #10 would create a cycle',
          failures: [],
        },
      });

    const removeTagParent = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, tagId: 20, revision: 5, mutationId: 92 },
    }));

    const onChanged = vi.fn();
    const mediaLibrary = {
      listTags,
      addTagParent,
      removeTagParent,
    } as unknown as MediaLibraryNamespace;

    render(<TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={onChanged} />);

    // Relation count badges appear in tag list
    expect((await screen.findByTestId('tagmgmt-rel-badge-10')).textContent).toBe('↓1');
    expect(screen.getByTestId('tagmgmt-rel-badge-20').textContent).toBe('↑1');

    // Select OL Suit (child) and verify direct parent pill
    fireEvent.click(screen.getByTestId('tagmgmt-row-20'));
    expect(screen.getByTestId('tagmgmt-parent-10').textContent).toContain('Uniform');

    // Add second parent (Office Drama) via searchable TagPicker
    const parentInput = screen.getByTestId('tagmgmt-parent-picker-input');
    fireEvent.focus(parentInput);
    fireEvent.change(parentInput, { target: { value: 'Office' } });
    const option = await screen.findByTestId('tagmgmt-parent-picker-option-30');
    fireEvent.click(option);
    fireEvent.click(screen.getByTestId('tagmgmt-parent-add-btn'));

    await waitFor(() => {
      expect(addTagParent).toHaveBeenCalledWith({
        tagId: 20,
        parentTagId: 30,
        expectedRevision: 3,
      });
    });

    // Remove existing parent edge (Uniform)
    fireEvent.click(screen.getByTestId('tagmgmt-parent-remove-10'));
    await waitFor(() => {
      expect(removeTagParent).toHaveBeenCalledWith({
        tagId: 20,
        parentTagId: 10,
        expectedRevision: 3,
      });
    });

    // Jump to parent tag by clicking parent pill label
    fireEvent.click(screen.getByTestId('tagmgmt-parent-jump-10'));
    expect(screen.getByTestId('tagmgmt-selected-name').textContent).toBe('Uniform');
    expect(screen.getByTestId('tagmgmt-child-20').textContent).toContain('OL Suit');
    expect(screen.getByTestId('tagmgmt-descendant-count').textContent).toBe('+1 sub');

    // Clicking Archive on parent tag with active descendants shows warning before confirm
    fireEvent.click(screen.getByTestId('tagmgmt-archive-btn'));
    expect(screen.getByTestId('tagmgmt-archive-descendant-warning').textContent).toContain('1 active descendant');
    fireEvent.click(screen.getByTestId('tagmgmt-archive-cancel-btn'));
    expect(screen.queryByTestId('tagmgmt-archive-descendant-warning')).toBeNull();

    // Attempting cyclic parent addition displays TAG_PARENT_CYCLE error banner
    const parentInputOnUniform = screen.getByTestId('tagmgmt-parent-picker-input');
    fireEvent.focus(parentInputOnUniform);
    fireEvent.change(parentInputOnUniform, { target: { value: 'OL' } });
    const olOption = await screen.findByTestId('tagmgmt-parent-picker-option-20');
    fireEvent.click(olOption);
    fireEvent.click(screen.getByTestId('tagmgmt-parent-add-btn'));

    const errBanner = await screen.findByTestId('tagmgmt-error');
    expect(errBanner.textContent).toContain('TAG_PARENT_CYCLE');
  });

  it('fetches and displays a direct child outside the loaded 200-tag list via explicit tagIds lookup', async () => {
    const parentTag = makeTag({
      id: 10,
      name: 'TopParent',
      childIds: [999],
      children: [{ id: 999, name: 'DeepLowFreqChild', archived: false }],
      activeDescendantCount: 1,
    });
    const lowFreqChild = makeTag({
      id: 999,
      name: 'DeepLowFreqChild',
      parentIds: [10],
      parents: [{ id: 10, name: 'TopParent', archived: false }],
      revision: 4,
    });

    const listTags = vi.fn(async (input?: { tagIds?: readonly number[] }) => {
      if (input?.tagIds?.includes(999)) {
        return { ok: true as const, value: { tags: [lowFreqChild], ambiguousAliases: [] } };
      }
      // Page list omits lowFreqChild (simulating >200 tags)
      return { ok: true as const, value: { tags: [parentTag], ambiguousAliases: [] } };
    });

    const mediaLibrary = { listTags } as unknown as MediaLibraryNamespace;
    render(<TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={vi.fn()} />);

    fireEvent.click(await screen.findByTestId('tagmgmt-row-10'));
    fireEvent.click(screen.getByTestId('tagmgmt-child-999'));

    expect((await screen.findByTestId('tagmgmt-selected-name')).textContent).toBe('DeepLowFreqChild');
    expect(screen.getByTestId('tagmgmt-parent-10').textContent).toContain('TopParent');
    expect(listTags).toHaveBeenCalledWith({ tagIds: [999], limit: 1, includeArchived: true });
  });
});

describe('MediaLibraryPanel descendant badges (M5-A #125)', () => {
  it('shows +N sub badge on parent tag suggestions and active filter chips', async () => {
    const parentTag = makeTag({
      id: 10,
      name: 'Uniform',
      activeDescendantCount: 2,
      mediaCount: 1,
    });
    const spikeStatus: SpikeStatus = {
      platform: 'win32',
      nodeVersion: 'v22.0.0',
      nodeSqliteAvailable: true,
      localDataDir: '/tmp/dsh',
      localDatabasePath: '/tmp/dsh/lib.sqlite3',
      spikeOverridePath: '/tmp/dsh/override.json',
      activeUncRoot: '\\\\NAS\\Share',
      roots: [{ rootId: 'nas-main', label: 'NAS', canonicalUncRoot: '\\\\NAS\\Share', enabled: true }],
      items: [],
    };
    const opsStatus: OpsStatus = {
      localDataDir: '/tmp/dsh',
      localDatabasePath: '/tmp/dsh/lib.sqlite3',
      backupDir: '/tmp/dsh/backups',
      nasBackupDir: null,
      dailyRetentionCount: 14,
      preMigrateRetentionCount: 5,
      autoDailyBackup: true,
      lastAutoBackupAt: null,
      lastBackupSha256: null,
      degradedState: {
        degraded: false,
        reason: null,
        schemaVersion: 8,
        supportedMaxVersion: 8,
        healthOk: true,
        checkedAt: '2026-12-01T00:00:00.000Z',
      },
      backups: [],
    };

    const mediaLibrary = {
      spikeStatus: vi.fn(async () => ({ ok: true as const, value: spikeStatus })),
      getLibraryOverview: vi.fn(async () => ({
        ok: true as const,
        value: {
          databasePath: '/tmp/dsh/lib.sqlite3',
          databaseExists: true,
          schemaVersion: 8,
          activeUncRoot: '\\\\NAS\\Share',
          defaultTagStudioSourcePath: '',
          counts: { mediaFiles: 1, tags: 2, tagAliases: 0, mediaTags: 1, importRuns: 0 },
          lastImport: null,
        },
      })),
      getOpsStatus: vi.fn(async () => ({ ok: true as const, value: opsStatus })),
      listTags: vi.fn(async () => ({
        ok: true as const,
        value: { tags: [parentTag], ambiguousAliases: [] },
      })),
      searchMedia: vi.fn(async () => ({
        ok: true as const,
        value: {
          items: [
            {
              mediaId: '50',
              id: 50,
              rootId: 'nas-main',
              relativePath: 'clip.mp4',
              filename: 'clip.mp4',
              extension: '.mp4',
              title: 'Clip',
              catalogNumber: 'IPX-050',
              mediaDate: '2026-01-01',
              addedAt: '2026-01-01T00:00:00Z',
              status: 'indexed' as const,
              revision: 1,
              // Row parent tag #88 is NOT in availableTags (simulating >40 autocomplete window)
              tags: [{ id: 88, name: 'OffPageParent', shorthand: null, activeDescendantCount: 3 }],
            },
          ],
          nextCursor: null,
          totalMatching: 1,
          elapsedMs: 1,
          resolvedTagIds: [],
          unresolvedTagQueries: [],
          ambiguousAliases: [],
        },
      })),
    } as unknown as MediaLibraryNamespace;

    render(<MediaLibraryPanel t={t} mediaLibrary={mediaLibrary} />);

    expect((await screen.findByTestId('tag-descendant-badge-10')).textContent).toBe('+2 sub');
    fireEvent.click(screen.getByTestId('tag-option-10'));
    expect((await screen.findByTestId('active-tag-chip-10')).textContent).toContain('incl. 2 sub');

    // Media-row parent pill absent from autocomplete list still displays +3 sub and preserves it on selection
    expect((await screen.findByTestId('media-row-tag-descendant-badge-50-88')).textContent).toBe('+3 sub');
    fireEvent.click(screen.getByTestId('media-row-tag-50-88'));
    expect((await screen.findByTestId('active-tag-chip-88')).textContent).toContain('incl. 3 sub');
  });
});
