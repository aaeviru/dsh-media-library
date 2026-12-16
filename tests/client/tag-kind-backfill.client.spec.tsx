// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TagManagementPanel } from '../../src/client/TagManagementPanel.tsx';
import { en, type MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type { TagSummary, TopTagGroup } from '../../src/types.ts';

afterEach(() => {
  cleanup();
});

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
  { groupKey: 'kind:performer', type: 'kind', position: 0, colorSlot: 0, kindGroup: 'performer', tagId: null, tagName: null, tagCount: 0 },
  { groupKey: 'kind:seller_studio', type: 'kind', position: 1, colorSlot: 0, kindGroup: 'seller_studio', tagId: null, tagName: null, tagCount: 0 },
];

describe('TagManagementPanel Bulk tags.kind Backfill UI (M5-C #127 B3)', () => {
  it('supports switching modes, picking legacy parent via TagPicker, read-only preview, cancel, and atomic confirm apply', async () => {
    const legacyParent = makeTag({ id: 50, name: 'LegacySellers', activeDescendantCount: 2 });
    const childA = makeTag({ id: 51, name: 'SellerA' });

    const listTags = vi.fn(async () => ({
      ok: true as const,
      value: { tags: [legacyParent, childA], ambiguousAliases: [] },
    }));
    const listTopTagGroups = vi.fn(async () => ({ ok: true as const, value: DEFAULT_GROUPS }));
    const previewBulkTagKindBackfill = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true as const,
        source: 'parent_descendants' as const,
        targetKind: 'seller' as const,
        parentTagId: 50,
        parentTagName: 'LegacySellers',
        includeNonCustom: false,
        changes: [
          {
            tagId: 51,
            name: 'SellerA',
            currentKind: 'custom' as const,
            targetKind: 'seller' as const,
            revision: 1,
            isPinnedTopGroup: false,
          },
        ],
        alreadyMatchingCount: 1,
        skippedNonCustomCount: 1,
        skippedArchivedCount: 0,
      },
    }));
    const applyBulkTagKindBackfill = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true as const,
        source: 'parent_descendants' as const,
        targetKind: 'seller' as const,
        parentTagId: 50,
        updatedCount: 1,
        updatedTagIds: [51],
        alreadyMatchingCount: 1,
        skippedNonCustomCount: 1,
        skippedArchivedCount: 0,
        unpinnedTopGroupCount: 0,
        mutationId: 77,
      },
    }));
    const onChanged = vi.fn();

    const mediaLibrary = {
      listTags,
      listTopTagGroups,
      previewBulkTagKindBackfill,
      applyBulkTagKindBackfill,
    } as unknown as MediaLibraryNamespace;

    render(<TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={onChanged} />);

    // Open bulk backfill panel
    fireEvent.click(await screen.findByTestId('tagmgmt-bulk-backfill-toggle'));
    expect(await screen.findByTestId('tagmgmt-bulk-backfill-panel')).toBeTruthy();

    // Switch to parent_descendants mode
    fireEvent.click(screen.getByTestId('bulk-backfill-mode-parent_descendants'));
    const parentInput = await screen.findByTestId('bulk-backfill-parent-input');
    fireEvent.focus(parentInput);
    fireEvent.change(parentInput, { target: { value: 'LegacySellers' } });
    fireEvent.click(await screen.findByTestId('bulk-backfill-parent-option-50'));

    // Choose targetKind = seller
    fireEvent.click(screen.getByTestId('bulk-backfill-target-seller'));

    // Preview read-only diff
    fireEvent.click(screen.getByTestId('bulk-backfill-preview-btn'));
    await waitFor(() => {
      expect(previewBulkTagKindBackfill).toHaveBeenCalledWith({
        source: 'parent_descendants',
        parentTagId: 50,
        targetKind: 'seller',
        includeNonCustom: false,
      });
    });

    expect((await screen.findByTestId('bulk-backfill-pending-count')).textContent).toBe('1');
    expect(screen.getByTestId('bulk-backfill-matching-count').textContent).toBe('1');
    expect(screen.getByTestId('bulk-backfill-skipped-noncustom-count').textContent).toBe('1');
    expect(screen.getByTestId('bulk-backfill-diff-51').textContent).toContain('SellerA');
    expect(screen.getByTestId('bulk-backfill-diff-51').textContent).toContain('custom → seller');

    // Cancel clears preview cleanly without calling apply
    fireEvent.click(screen.getByTestId('bulk-backfill-cancel-btn'));
    expect(screen.queryByTestId('bulk-backfill-preview')).toBeNull();
    expect(applyBulkTagKindBackfill).not.toHaveBeenCalled();

    // Re-preview and Confirm Apply
    fireEvent.click(screen.getByTestId('bulk-backfill-preview-btn'));
    await screen.findByTestId('bulk-backfill-preview');
    fireEvent.click(screen.getByTestId('bulk-backfill-confirm-btn'));

    await waitFor(() => {
      expect(applyBulkTagKindBackfill).toHaveBeenCalledWith({
        source: 'parent_descendants',
        parentTagId: 50,
        targetKind: 'seller',
        includeNonCustom: false,
        confirmedTagIds: [51],
        expectedPriorKinds: [{ tagId: 51, currentKind: 'custom' }],
      });
    });
    await waitFor(() => {
      expect(onChanged).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId('bulk-backfill-preview')).toBeNull();
    expect((await screen.findByTestId('tagmgmt-message')).textContent).toContain('1');
  });

  it('disables Confirm when preview returns 0 pending changes (idempotent state)', async () => {
    const listTags = vi.fn(async () => ({ ok: true as const, value: { tags: [], ambiguousAliases: [] } }));
    const listTopTagGroups = vi.fn(async () => ({ ok: true as const, value: DEFAULT_GROUPS }));
    const previewBulkTagKindBackfill = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true as const,
        source: 'performer_aliases' as const,
        targetKind: 'performer' as const,
        parentTagId: null,
        parentTagName: null,
        includeNonCustom: false,
        changes: [],
        alreadyMatchingCount: 4,
        skippedNonCustomCount: 0,
        skippedArchivedCount: 0,
      },
    }));
    const applyBulkTagKindBackfill = vi.fn();

    const mediaLibrary = {
      listTags,
      listTopTagGroups,
      previewBulkTagKindBackfill,
      applyBulkTagKindBackfill,
    } as unknown as MediaLibraryNamespace;

    render(<TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={vi.fn()} />);

    fireEvent.click(await screen.findByTestId('tagmgmt-bulk-backfill-toggle'));
    fireEvent.click(screen.getByTestId('bulk-backfill-preview-btn'));

    expect(await screen.findByTestId('bulk-backfill-empty-preview')).toBeTruthy();
    const confirmBtn = screen.getByTestId('bulk-backfill-confirm-btn') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    expect(applyBulkTagKindBackfill).not.toHaveBeenCalled();
  });

  it('resets selected parent on text edit, displays previewed parent name, and clears stale preview on refreshToken change', async () => {
    const legacyParent = makeTag({ id: 50, name: 'LegacySellers', activeDescendantCount: 1 });
    const listTags = vi.fn(async () => ({
      ok: true as const,
      value: { tags: [legacyParent], ambiguousAliases: [] },
    }));
    const listTopTagGroups = vi.fn(async () => ({ ok: true as const, value: DEFAULT_GROUPS }));
    const previewBulkTagKindBackfill = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true as const,
        source: 'parent_descendants' as const,
        targetKind: 'seller' as const,
        parentTagId: 50,
        parentTagName: 'LegacySellers',
        includeNonCustom: false,
        changes: [
          {
            tagId: 51,
            name: 'SellerA',
            currentKind: 'custom' as const,
            targetKind: 'seller' as const,
            revision: 1,
            isPinnedTopGroup: false,
          },
        ],
        alreadyMatchingCount: 0,
        skippedNonCustomCount: 0,
        skippedArchivedCount: 0,
      },
    }));

    const mediaLibrary = {
      listTags,
      listTopTagGroups,
      previewBulkTagKindBackfill,
    } as unknown as MediaLibraryNamespace;

    const { rerender } = render(
      <TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={vi.fn()} refreshToken={0} />,
    );

    fireEvent.click(await screen.findByTestId('tagmgmt-bulk-backfill-toggle'));
    fireEvent.click(screen.getByTestId('bulk-backfill-mode-parent_descendants'));
    const parentInput = await screen.findByTestId('bulk-backfill-parent-input');
    fireEvent.focus(parentInput);
    fireEvent.click(await screen.findByTestId('bulk-backfill-parent-option-50'));

    const previewBtn = screen.getByTestId('bulk-backfill-preview-btn') as HTMLButtonElement;
    expect(previewBtn.disabled).toBe(false);

    // Editing text without selecting an option clears bulkParentId and disables Preview
    fireEvent.change(parentInput, { target: { value: 'DifferentParent' } });
    expect(previewBtn.disabled).toBe(true);

    // Re-select LegacySellers and run preview -> parentTagName is displayed
    fireEvent.change(parentInput, { target: { value: 'LegacySellers' } });
    fireEvent.click(await screen.findByTestId('bulk-backfill-parent-option-50'));
    fireEvent.click(previewBtn);
    expect((await screen.findByTestId('bulk-backfill-preview-parent')).textContent).toContain('LegacySellers');

    // External refreshToken increment invalidates stale preview
    rerender(
      <TagManagementPanel t={t} mediaLibrary={mediaLibrary} onChanged={vi.fn()} refreshToken={1} />,
    );
    await waitFor(() => {
      expect(screen.queryByTestId('bulk-backfill-preview')).toBeNull();
    });
  });
});
