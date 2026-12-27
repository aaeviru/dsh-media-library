// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

    await act(async () => {
      resolveSlow!({ ok: true, value: { tags: [staleTag], ambiguousAliases: [] } });
    });

    expect(screen.getByTestId('tagmgmt-row-2')).toBeTruthy();
    expect(screen.queryByTestId('tagmgmt-row-1')).toBeNull();
  });

  it('preserves bulk backfill options across toggle close/reopen and clears stale preview', async () => {
    const parentTag = makeTag(50, 'LegacyGroup');
    const mediaLibrary = {
      listTags: vi.fn(async () => ({ ok: true as const, value: { tags: [parentTag], ambiguousAliases: [] } })),
      listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: [] })),
      previewBulkTagKindBackfill: vi.fn(async () => ({
        ok: true as const,
        value: {
          ok: true as const,
          source: 'parent_descendants' as const,
          targetKind: 'seller' as const,
          parentTagId: 50,
          parentTagName: 'LegacyGroup',
          includeNonCustom: true,
          changes: [],
          alreadyMatchingCount: 0,
          skippedNonCustomCount: 0,
          skippedArchivedCount: 0,
        },
      })),
    } as unknown as MediaLibraryNamespace;

    render(<TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={() => undefined} />);

    fireEvent.click(await screen.findByTestId('tagmgmt-bulk-backfill-toggle'));
    fireEvent.click(screen.getByTestId('bulk-backfill-mode-parent_descendants'));
    const parentInput = screen.getByTestId('bulk-backfill-parent-input') as HTMLInputElement;
    fireEvent.focus(parentInput);
    fireEvent.click(await screen.findByTestId('bulk-backfill-parent-option-50'));
    fireEvent.click(screen.getByTestId('bulk-backfill-target-seller'));
    fireEvent.click(screen.getByTestId('bulk-backfill-include-non-custom'));
    fireEvent.click(screen.getByTestId('bulk-backfill-preview-btn'));
    expect(await screen.findByTestId('bulk-backfill-preview')).toBeTruthy();

    fireEvent.click(screen.getByTestId('tagmgmt-bulk-backfill-toggle'));
    expect(screen.queryByTestId('tagmgmt-bulk-backfill-panel')).toBeNull();

    fireEvent.click(screen.getByTestId('tagmgmt-bulk-backfill-toggle'));
    expect(await screen.findByTestId('tagmgmt-bulk-backfill-panel')).toBeTruthy();
    expect(screen.getByTestId('bulk-backfill-mode-parent_descendants').getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByTestId('bulk-backfill-parent-input') as HTMLInputElement).value).toBe('LegacyGroup');
    expect(screen.getByTestId('bulk-backfill-target-seller').getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByTestId('bulk-backfill-include-non-custom') as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByTestId('bulk-backfill-preview')).toBeNull();
  });

  it('preserves TagDetailEditor draft inputs across Blacklist sub-tab switch and consumes archive-blacklist requests strictly once per target tag', async () => {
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

    const rowA = await screen.findByTestId('tagmgmt-row-10');
    fireEvent.contextMenu(rowA, { clientX: 60, clientY: 60 });
    fireEvent.click(await screen.findByTestId('tagmgmt-ctx-archive-blacklist'));
    expect(await screen.findByTestId('tagmgmt-archive-blacklist-confirm')).toBeTruthy();

    fireEvent.click(screen.getByTestId('tagmgmt-archive-blacklist-cancel-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('tagmgmt-archive-blacklist-confirm')).toBeNull();
    });

    fireEvent.click(screen.getByTestId('tagmgmt-row-20'));
    fireEvent.click(await screen.findByTestId('tagmgmt-archive-blacklist-btn'));
    expect(await screen.findByTestId('tagmgmt-archive-blacklist-confirm')).toBeTruthy();

    fireEvent.click(screen.getByTestId('tagmgmt-row-10'));
    await waitFor(() => {
      expect(screen.getByTestId('tagmgmt-selected-name').textContent).toBe('AlphaNoise');
      expect(screen.queryByTestId('tagmgmt-archive-blacklist-confirm')).toBeNull();
    });

    fireEvent.change(screen.getByTestId('tagmgmt-rename-input'), { target: { value: 'AlphaEdited' } });
    fireEvent.change(screen.getByTestId('tagmgmt-alias-input'), { target: { value: 'PendingAlias' } });

    fireEvent.click(screen.getByTestId('tagmgmt-subtab-blacklist'));
    expect(screen.queryByTestId('tagmgmt-detail')).toBeNull();

    fireEvent.click(screen.getByTestId('tagmgmt-subtab-tags'));
    expect((await screen.findByTestId('tagmgmt-rename-input') as HTMLInputElement).value).toBe('AlphaEdited');
    expect((screen.getByTestId('tagmgmt-alias-input') as HTMLInputElement).value).toBe('PendingAlias');
    expect(screen.queryByTestId('tagmgmt-archive-blacklist-confirm')).toBeNull();

    fireEvent.contextMenu(screen.getByTestId('tagmgmt-row-10'), { clientX: 60, clientY: 60 });
    fireEvent.click(await screen.findByTestId('tagmgmt-ctx-archive-blacklist'));
    expect(await screen.findByTestId('tagmgmt-archive-blacklist-confirm')).toBeTruthy();
  });
});
