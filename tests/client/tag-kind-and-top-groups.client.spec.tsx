// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaLibraryPanel } from '../../src/client/MediaLibraryPanel.tsx';
import { TagManagementPanel } from '../../src/client/TagManagementPanel.tsx';
import { en, type MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type { OpsStatus, SpikeStatus, TagSummary, TopTagGroup } from '../../src/types.ts';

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
    kind: overrides.kind ?? 'custom',
    isCategory: overrides.isCategory ?? false,
    topGroupKey: overrides.topGroupKey ?? null,
    topGroupColorSlot: overrides.topGroupColorSlot ?? null,
    topGroupRank: overrides.topGroupRank ?? null,
    topGroupNames: overrides.topGroupNames ?? [],
    parentIds: overrides.parentIds ?? [],
    childIds: overrides.childIds ?? [],
    parents: overrides.parents ?? [],
    children: overrides.children ?? [],
    activeDescendantCount: overrides.activeDescendantCount ?? 0,
  };
}

const DEFAULT_GROUPS: readonly TopTagGroup[] = [
  {
    groupKey: 'kind:performer',
    type: 'kind',
    position: 0,
    colorSlot: 0,
    kindGroup: 'performer',
    tagId: null,
    tagName: null,
    tagCount: 1,
  },
  {
    groupKey: 'kind:seller_studio',
    type: 'kind',
    position: 1,
    colorSlot: 0,
    kindGroup: 'seller_studio',
    tagId: null,
    tagName: null,
    tagCount: 1,
  },
  {
    groupKey: 'cat:21',
    type: 'category',
    position: 2,
    colorSlot: 0,
    kindGroup: null,
    tagId: 21,
    tagName: 'Uniform',
    tagCount: 2,
  },
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TagManagementPanel kind & top-group controls (M5-B #126)', () => {
  it('updates tag kind, pins/unpins top-level display group, reorders, and supports right-click row menu', async () => {
    const uniform = makeTag({
      id: 21,
      name: 'Uniform',
      kind: 'custom',
      isCategory: true,
      topGroupKey: 'cat:21',
      topGroupColorSlot: 0,
      topGroupRank: 2,
      topGroupNames: ['Uniform'],
      revision: 2,
    });
    const seller = makeTag({
      id: 4,
      name: 'fc2_seller_kuro',
      kind: 'seller',
      topGroupKey: 'kind:seller_studio',
      topGroupRank: 1,
      revision: 3,
    });
    const plain = makeTag({ id: 40, name: '4K', kind: 'custom', revision: 1 });

    const listTags = vi.fn(async () => ({
      ok: true as const,
      value: { tags: [uniform, seller, plain], ambiguousAliases: [] },
    }));
    const listTopTagGroups = vi.fn(async () => ({ ok: true as const, value: DEFAULT_GROUPS }));
    const updateTagKind = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, tagId: 40, revision: 2, mutationId: 10 },
    }));
    const setTagTopGroup = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, tagId: 21, revision: 3, mutationId: 11 },
    }));
    const reorderTopTagGroups = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, groups: DEFAULT_GROUPS, mutationId: 12 },
    }));

    const mediaLibrary = {
      listTags,
      listTopTagGroups,
      updateTagKind,
      setTagTopGroup,
      reorderTopTagGroups,
    } as unknown as MediaLibraryNamespace;

    render(<TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={vi.fn()} />);

    // Pinned badge and seller badge appear in tag list
    expect((await screen.findByTestId('tagmgmt-kind-badge-21')).textContent).toBe('★ Top');
    expect(screen.getByTestId('tagmgmt-kind-badge-4').textContent).toBe('Seller');

    // Select 4K and change its kind to seller
    fireEvent.click(screen.getByTestId('tagmgmt-row-40'));
    fireEvent.click(screen.getByTestId('tagmgmt-kind-btn-seller'));
    await waitFor(() => {
      expect(updateTagKind).toHaveBeenCalledWith({
        tagId: 40,
        kind: 'seller',
        expectedRevision: 1,
      });
    });

    // Select pinned Uniform -> Move Earlier calls reorderTopTagGroups; Toggle calls setTagTopGroup(false)
    fireEvent.click(screen.getByTestId('tagmgmt-row-21'));
    fireEvent.click(screen.getByTestId('tagmgmt-topgroup-move-up'));
    await waitFor(() => {
      expect(reorderTopTagGroups).toHaveBeenCalledWith({
        groupKeys: ['kind:performer', 'cat:21', 'kind:seller_studio'],
      });
    });

    fireEvent.click(screen.getByTestId('tagmgmt-topgroup-toggle-btn'));
    await waitFor(() => {
      expect(setTagTopGroup).toHaveBeenCalledWith({
        tagId: 21,
        pinned: false,
        expectedRevision: 2,
      });
    });

    // Right-clicking 4K opens context menu; clicking Pin calls setTagTopGroup(true)
    fireEvent.contextMenu(screen.getByTestId('tagmgmt-row-40'));
    const ctxMenu = await screen.findByTestId('tagmgmt-tag-context-menu');
    expect(ctxMenu.textContent).toContain('4K');
    fireEvent.click(screen.getByTestId('tagmgmt-ctx-toggle-topgroup'));
    await waitFor(() => {
      expect(setTagTopGroup).toHaveBeenCalledWith({
        tagId: 40,
        pinned: true,
        expectedRevision: 1,
      });
    });
  });
});

describe('MediaLibraryPanel Variant A+ top groups, drag reorder & right-click menu (M5-B #126)', () => {
  it('filters by top groups, dismisses right-click menu on capture pointerdown over another tag, pins via right-click, and reorders via drag-and-drop', async () => {
    const uniform = makeTag({
      id: 21,
      name: 'Uniform',
      kind: 'custom',
      isCategory: true,
      topGroupKey: 'cat:21',
      topGroupColorSlot: 0,
      topGroupRank: 2,
      topGroupNames: ['Uniform'],
      activeDescendantCount: 1,
      revision: 2,
    });
    const plain = makeTag({ id: 40, name: '4K', kind: 'custom', revision: 1 });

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
        schemaVersion: 9,
        supportedMaxVersion: 9,
        healthOk: true,
        checkedAt: '2026-12-01T00:00:00.000Z',
      },
      backups: [],
    };

    const listTags = vi.fn(async () => ({
      ok: true as const,
      value: { tags: [uniform, plain], ambiguousAliases: [] },
    }));
    const listTopTagGroups = vi.fn(async () => ({ ok: true as const, value: DEFAULT_GROUPS }));
    const setTagTopGroup = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, tagId: 40, revision: 2, mutationId: 20 },
    }));
    const reorderTopTagGroups = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, groups: DEFAULT_GROUPS, mutationId: 21 },
    }));

    const mediaLibrary = {
      spikeStatus: vi.fn(async () => ({ ok: true as const, value: spikeStatus })),
      getLibraryOverview: vi.fn(async () => ({
        ok: true as const,
        value: {
          databasePath: '/tmp/dsh/lib.sqlite3',
          databaseExists: true,
          schemaVersion: 9,
          activeUncRoot: '\\\\NAS\\Share',
          defaultTagStudioSourcePath: '',
          counts: { mediaFiles: 1, tags: 2, tagAliases: 0, mediaTags: 1, importRuns: 0 },
          lastImport: null,
        },
      })),
      getOpsStatus: vi.fn(async () => ({ ok: true as const, value: opsStatus })),
      listTags,
      listTopTagGroups,
      setTagTopGroup,
      reorderTopTagGroups,
      searchMedia: vi.fn(async () => ({
        ok: true as const,
        value: {
          items: [
            {
              mediaId: '1',
              id: 1,
              rootId: 'nas-main',
              relativePath: 'clip.mp4',
              filename: 'clip.mp4',
              extension: '.mp4',
              title: 'Clip',
              catalogNumber: 'IPX-001',
              mediaDate: '2026-01-01',
              addedAt: '2026-01-01T00:00:00Z',
              status: 'indexed' as const,
              revision: 1,
              tags: [
                {
                  id: 21,
                  name: 'Uniform',
                  shorthand: null,
                  kind: 'custom' as const,
                  topGroupKey: 'cat:21',
                  topGroupColorSlot: 0,
                  topGroupRank: 2,
                  topGroupNames: ['Uniform'],
                  activeDescendantCount: 1,
                },
              ],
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

    // Top bar renders structural and pinned category tabs
    const uniformTab = await screen.findByTestId('tag-group-tab-cat:21');
    expect(uniformTab.textContent).toContain('Uniform');

    // Clicking a top group tab filters listTags by topGroupKey
    fireEvent.click(uniformTab);
    await waitFor(() => {
      expect(listTags).toHaveBeenCalledWith(
        expect.objectContaining({ topGroupKey: 'cat:21' }),
      );
    });

    // Right-click 4K -> opens context menu; pointerdown on another tag pill closes it immediately
    const plainOption = await screen.findByTestId('tag-option-40');
    fireEvent.contextMenu(plainOption);
    expect(await screen.findByTestId('tag-context-menu')).toBeTruthy();

    fireEvent.pointerDown(screen.getByTestId('tag-option-21'));
    await waitFor(() => {
      expect(screen.queryByTestId('tag-context-menu')).toBeNull();
    });

    // Right-click 4K -> Pin as top-level group calls setTagTopGroup
    fireEvent.contextMenu(plainOption);
    fireEvent.click(await screen.findByTestId('tag-ctx-toggle-pin'));
    await waitFor(() => {
      expect(setTagTopGroup).toHaveBeenCalledWith({
        tagId: 40,
        pinned: true,
        expectedRevision: 1,
      });
    });

    // Drag cat:21 onto kind:seller_studio calls reorderTopTagGroups
    const sellerTab = screen.getByTestId('tag-group-tab-kind:seller_studio');
    const dataTransfer = {
      effectAllowed: 'move',
      setData: vi.fn(),
      getData: vi.fn(() => 'cat:21'),
    };
    fireEvent.dragStart(uniformTab, { dataTransfer });
    fireEvent.dragOver(sellerTab, { dataTransfer });
    fireEvent.drop(sellerTab, { dataTransfer });

    await waitFor(() => {
      expect(reorderTopTagGroups).toHaveBeenCalledWith({
        groupKeys: ['kind:performer', 'cat:21', 'kind:seller_studio'],
      });
    });
  });

  it('reloads mounted TagManagementPanel when refreshToken increments after Library top-group mutations', async () => {
    let tagRevision = 1;
    let groups: readonly TopTagGroup[] = DEFAULT_GROUPS;
    const listTags = vi.fn(async () => ({
      ok: true as const,
      value: {
        tags: [makeTag({ id: 40, name: '4K', kind: 'custom', revision: tagRevision })],
        ambiguousAliases: [],
      },
    }));
    const listTopTagGroups = vi.fn(async () => ({ ok: true as const, value: groups }));
    const updateTagKind = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, tagId: 40, revision: tagRevision + 1, mutationId: 99 },
    }));
    const mediaLibrary = {
      listTags,
      listTopTagGroups,
      updateTagKind,
    } as unknown as MediaLibraryNamespace;

    const { rerender } = render(
      <TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={vi.fn()} refreshToken={0} />,
    );
    fireEvent.click(await screen.findByTestId('tagmgmt-row-40'));
    expect(screen.getByTestId('tagmgmt-row-40').textContent).toContain('r1');

    // Simulate Library tab pinning tag 40 (bumping revision to 2 and adding cat:40)
    tagRevision = 2;
    groups = [
      ...DEFAULT_GROUPS,
      {
        groupKey: 'cat:40',
        type: 'category',
        kindGroup: null,
        tagId: 40,
        tagName: '4K',
        position: 3,
        colorSlot: 1,
        tagCount: 1,
      },
    ];
    rerender(
      <TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={vi.fn()} refreshToken={1} />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('tagmgmt-row-40').textContent).toContain('r2');
    });
    expect(screen.getByTestId('tagmgmt-group-cat:40')).toBeTruthy();

    fireEvent.click(screen.getByTestId('tagmgmt-kind-btn-seller'));
    await waitFor(() => {
      expect(updateTagKind).toHaveBeenCalledWith({
        tagId: 40,
        kind: 'seller',
        expectedRevision: 2,
      });
    });
  });
});
