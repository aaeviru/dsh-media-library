// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TagManagementPanel } from '../../src/client/TagManagementPanel.tsx';
import { en, type MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type { TagSummary } from '../../src/types.ts';

const t = (key: MediaLibraryKey): string => en[key];

function makeTag(id: number, name: string): TagSummary {
  return {
    id,
    name,
    normalizedName: name.toLowerCase(),
    shorthand: null,
    aliases: [],
    mediaCount: 2,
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TagManagementPanel modular split and reload guard (#158 B4)', () => {
  it('discards stale out-of-order reload responses so slow earlier queries cannot overwrite newer filter results', async () => {
    const staleTag = makeTag(1, 'StaleAlpha');
    const freshTag = makeTag(2, 'FreshBeta');
    let resolveSlow: ((value: { ok: true; value: { tags: TagSummary[]; ambiguousAliases: [] } }) => void) | null = null;

    const listTags = vi.fn((input?: { query?: string }) => {
      if (!input?.query) {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.resolve({
        ok: true as const,
        value: { tags: [freshTag], ambiguousAliases: [] },
      });
    });

    const mediaLibrary = {
      listTags,
      listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: [] })),
    } as unknown as MediaLibraryNamespace;

    render(<TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={() => undefined} />);

    fireEvent.change(screen.getByTestId('tagmgmt-filter-input'), { target: { value: 'Fresh' } });
    expect(await screen.findByTestId('tagmgmt-row-2')).toBeTruthy();

    resolveSlow!({ ok: true, value: { tags: [staleTag], ambiguousAliases: [] } });
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.getByTestId('tagmgmt-row-2')).toBeTruthy();
    expect(screen.queryByTestId('tagmgmt-row-1')).toBeNull();
  });

  it('re-opens archive-and-blacklist confirmation from row context menu for both unselected and already-selected tags', async () => {
    const tagA = makeTag(10, 'AlphaNoise');
    const tagB = makeTag(20, 'BetaNoise');

    const mediaLibrary = {
      listTags: vi.fn(async () => ({ ok: true as const, value: { tags: [tagA, tagB], ambiguousAliases: [] } })),
      listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: [] })),
      listTagBlacklist: vi.fn(async () => ({ ok: true as const, value: [] })),
      archiveAndBlacklistTag: vi.fn(async () => ({
        ok: true as const,
        value: { ok: true as const, tagId: 20, revision: 2, detachedMediaCount: 2, addedToBlacklist: true, entries: [] },
      })),
    } as unknown as MediaLibraryNamespace;

    render(<TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={() => undefined} />);

    const rowB = await screen.findByTestId('tagmgmt-row-20');
    fireEvent.contextMenu(rowB, { clientX: 60, clientY: 60 });
    fireEvent.click(await screen.findByTestId('tagmgmt-ctx-archive-blacklist'));
    expect(await screen.findByTestId('tagmgmt-archive-blacklist-confirm')).toBeTruthy();

    fireEvent.click(screen.getByTestId('tagmgmt-archive-blacklist-cancel-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('tagmgmt-archive-blacklist-confirm')).toBeNull();
    });

    fireEvent.contextMenu(screen.getByTestId('tagmgmt-row-20'), { clientX: 60, clientY: 60 });
    fireEvent.click(await screen.findByTestId('tagmgmt-ctx-archive-blacklist'));
    expect(await screen.findByTestId('tagmgmt-archive-blacklist-confirm')).toBeTruthy();
  });
});
