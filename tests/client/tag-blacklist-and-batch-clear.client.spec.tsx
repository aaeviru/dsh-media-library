// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ConfigPageForm } from '@deepseek-ai/dsh-client-ui-plugin-manager/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IngestionPanel } from '../../src/client/IngestionPanel.tsx';
import { MetadataBackfillPanel } from '../../src/client/MetadataBackfillPanel.tsx';
import { SettingsPage } from '../../src/client/SettingsPage.tsx';
import { TagManagementPanel } from '../../src/client/TagManagementPanel.tsx';
import { en, type MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type {
  FetchBackfillMetadataResult,
  MediaDetailItem,
  TagBlacklistEntry,
  TagSummary,
} from '../../src/types.ts';

afterEach(cleanup);

const tEn = (key: MediaLibraryKey) => en[key];

function createInMemoryBlacklist(initial: readonly string[] = []) {
  let nextId = 1;
  let entries: TagBlacklistEntry[] = initial.map((rawName) => ({
    id: nextId++,
    rawName,
    normalizedName: rawName.trim().toLowerCase(),
    createdAt: '2026-12-19T00:00:00.000Z',
  }));

  const listTagBlacklist = vi.fn(async () => ({ ok: true as const, value: [...entries] }));
  const addTagBlacklistEntries = vi.fn(async ({ names }: { names: readonly string[] }) => {
    const added: TagBlacklistEntry[] = [];
    let alreadyPresentCount = 0;
    for (const raw of names) {
      for (const part of raw.split(/[\r\n,，、;；]+/)) {
        const cleaned = part.trim();
        if (!cleaned) continue;
        const norm = cleaned.toLowerCase();
        if (entries.some((e) => e.normalizedName === norm)) {
          alreadyPresentCount += 1;
          continue;
        }
        const created: TagBlacklistEntry = {
          id: nextId++,
          rawName: cleaned,
          normalizedName: norm,
          createdAt: '2026-12-19T00:00:00.000Z',
        };
        entries = [created, ...entries];
        added.push(created);
      }
    }
    return {
      ok: true as const,
      value: {
        ok: true as const,
        added,
        addedCount: added.length,
        alreadyPresentCount,
        entries: [...entries],
      },
    };
  });
  const removeTagBlacklistEntry = vi.fn(async (input: { id?: number | undefined; rawName?: string | undefined }) => {
    const before = entries.length;
    if (input.id !== undefined) {
      entries = entries.filter((e) => e.id !== input.id);
    } else if (input.rawName) {
      const norm = input.rawName.trim().toLowerCase();
      entries = entries.filter((e) => e.normalizedName !== norm);
    }
    return {
      ok: true as const,
      value: {
        ok: true as const,
        removedCount: before - entries.length,
        entries: [...entries],
      },
    };
  });
  const clearTagBlacklist = vi.fn(async () => {
    const removedCount = entries.length;
    entries = [];
    return {
      ok: true as const,
      value: { ok: true as const, removedCount, entries: [] as TagBlacklistEntry[] },
    };
  });

  return { listTagBlacklist, addTagBlacklistEntries, removeTagBlacklistEntry, clearTagBlacklist };
}

describe('MetadataBackfillPanel batch clear, two-way input, and 1-click/right-click blacklist (#136)', () => {
  const MEDIA: MediaDetailItem = {
    mediaId: '701',
    id: 701,
    rootId: 'nas-main',
    relativePath: '2026/sample_701.mp4',
    filename: 'sample_701.mp4',
    extension: '.mp4',
    title: 'Sample 701',
    catalogNumber: 'FC2-PPV-7017017',
    catalogSource: null,
    mediaDate: '2026-05-01',
    dateSource: null,
    addedAt: '2026-05-02T00:00:00.000Z',
    status: 'indexed',
    revision: 1,
    textFields: [],
    tags: [],
  };

  function makeFetchResult(): FetchBackfillMetadataResult {
    return {
      ok: true,
      category: 'ok',
      reason: 'ok',
      provider: 'FC2CMADB',
      sourceUrl: 'https://fc2cmadb.test/articles/7017017',
      resolvedCode: 'FC2-PPV-7017017',
      media: MEDIA,
      remote: {
        title: 'Remote 701',
        writer: 'SellerX',
        mediaDate: '2026-05-01',
        actresses: [],
        candidateTags: ['KeepExisting', 'NoiseNew1', 'NoiseNew2'],
      },
      suggested: {
        title: 'Remote 701',
        catalogNumber: 'FC2-PPV-7017017',
        mediaDate: '2026-05-01',
      },
      candidateTagPreviews: [
        { rawName: 'KeepExisting', matchedTagId: 10, matchedTagName: 'KeepExisting', matchedVia: 'name', kind: 'custom' },
        { rawName: 'NoiseNew1', matchedTagId: null, matchedTagName: null, matchedVia: 'new' },
        { rawName: 'NoiseNew2', matchedTagId: null, matchedTagName: null, matchedVia: 'new' },
      ],
      performers: { autoMatched: [], pending: [] },
    };
  }

  it('supports two-way text editing, Clear New Tags, Clear All, 1-click ⊘ blacklist with Undo, and right-click blacklist', async () => {
    const bl = createInMemoryBlacklist(['AlreadyBlocked']);
    const onBlacklistChanged = vi.fn();

    const mediaLibrary = {
      searchMedia: vi.fn(async () => ({
        ok: true as const,
        value: { items: [MEDIA], nextCursor: null, totalMatching: 1, elapsedMs: 1 },
      })),
      getMedia: vi.fn(async () => ({ ok: true as const, value: MEDIA })),
      listTags: vi.fn(async () => ({ ok: true as const, value: { tags: [] as TagSummary[], ambiguousAliases: [] } })),
      listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: [] })),
      previewTagNames: vi.fn(async ({ names }: { names: readonly string[] }) => ({
        ok: true as const,
        value: names.map((rawName) =>
          rawName === 'KeepExisting'
            ? { rawName, matchedTagId: 10, matchedTagName: 'KeepExisting', matchedVia: 'name' as const, kind: 'custom' as const }
            : { rawName, matchedTagId: null, matchedTagName: null, matchedVia: 'new' as const },
        ),
      })),
      fetchBackfillMetadata: vi.fn(async () => ({ ok: true as const, value: makeFetchResult() })),
      applyMediaBackfill: vi.fn(),
      ...bl,
    } as unknown as MediaLibraryNamespace;

    render(
      <MetadataBackfillPanel
        t={tEn}
        mediaLibrary={mediaLibrary}
        degraded={false}
        focusRequest={{ mediaId: '701', seq: 1 }}
        onApplied={vi.fn()}
        onBlacklistChanged={onBlacklistChanged}
      />,
    );

    fireEvent.click(await screen.findByTestId('backfill-fetch-btn'));
    const tagsInput = (await screen.findByTestId('backfill-tags-input')) as HTMLInputElement;
    await waitFor(() => {
      expect(tagsInput.value).toBe('KeepExisting, NoiseNew1, NoiseNew2');
    });

    // Clear New Tags preserves KeepExisting and removes NoiseNew1 + NoiseNew2
    fireEvent.click(screen.getByTestId('backfill-clear-new-tags-btn'));
    await waitFor(() => {
      expect(tagsInput.value).toBe('KeepExisting');
    });
    expect(screen.getByTestId('backfill-candidate-tags').querySelector('[data-tag-name="KeepExisting"]')).toBeTruthy();
    expect(screen.getByTestId('backfill-candidate-tags').querySelector('[data-tag-name="NoiseNew1"]')).toBeNull();

    // Two-way input: append AlreadyBlocked & SpamRightClick, then select-all/delete works cleanly
    fireEvent.change(tagsInput, { target: { value: 'KeepExisting, AlreadyBlocked, SpamRightClick' } });
    await waitFor(() => {
      expect(screen.getByTestId('backfill-candidate-tags').querySelector('[data-tag-name="SpamRightClick"]')).toBeTruthy();
    });

    // 1-click ⊘ on AlreadyBlocked (addedCount === 0): Undo must NOT delete pre-existing blacklist entry
    const alreadyChip = screen
      .getByTestId('backfill-candidate-tags')
      .querySelector('[data-tag-name="AlreadyBlocked"]')!;
    const alreadyBlacklistBtn = alreadyChip.querySelector('[data-testid^="backfill-blacklist-tag-"]')!;
    fireEvent.click(alreadyBlacklistBtn);
    await screen.findByTestId('backfill-blacklist-undo-bar');
    expect(bl.addTagBlacklistEntries).toHaveBeenCalledWith({ names: ['AlreadyBlocked'] });
    expect(onBlacklistChanged).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('backfill-blacklist-undo-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('backfill-blacklist-undo-bar')).toBeNull();
    });
    expect(bl.removeTagBlacklistEntry).not.toHaveBeenCalled();

    // Right-click SpamRightClick -> blacklist -> Undo removes newly added rule
    const spamChip = screen
      .getByTestId('backfill-candidate-tags')
      .querySelector('[data-tag-name="SpamRightClick"]')!;
    fireEvent.contextMenu(spamChip, { clientX: 200, clientY: 200 });
    fireEvent.click(await screen.findByTestId('backfill-ctx-blacklist-tag'));
    await screen.findByTestId('backfill-blacklist-undo-bar');
    expect(screen.getByTestId('backfill-candidate-tags').querySelector('[data-tag-name="SpamRightClick"]')).toBeNull();

    fireEvent.click(screen.getByTestId('backfill-blacklist-undo-btn'));
    await waitFor(() => {
      expect(bl.removeTagBlacklistEntry).toHaveBeenCalledWith({ rawName: 'SpamRightClick' });
    });

    // Clear All empties candidate tags and input
    fireEvent.click(screen.getByTestId('backfill-clear-all-tags-btn'));
    await waitFor(() => {
      expect(tagsInput.value).toBe('');
    });
  });
});

describe('IngestionPanel batch clear and ⊘ blacklist (#136)', () => {
  it('clears new/all tags and supports 1-click ⊘ blacklist with Undo', async () => {
    const bl = createInMemoryBlacklist();
    const onBlacklistChanged = vi.fn();
    const manifest = {
      id: 11,
      filename: 'ing-136.mp4',
      relativePath: 'ing-136.mp4',
      tempPath: 'ing-136.mp4',
      targetRootId: 'nas-main',
      targetRelativePath: 'ingested/2026/12/ing-136.mp4',
      fileSize: 1024,
      catalogNumber: 'FC2-PPV-1111111',
      title: 'Ing 136',
      writer: null,
      actresses: [],
      mediaDate: '2026-12-01',
      metadataSource: null,
      checksumSha256: '',
      state: 'planned' as const,
      reviewDecision: 'pending' as const,
      lastError: null,
      indexedMediaId: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      tags: [
        { name: 'ExistingIng', source: 'manual' as const },
        { name: 'ScrapedNewIng', source: 'metadata' as const },
      ],
    };
    const file = {
      filename: manifest.filename,
      relativePath: manifest.relativePath,
      tempPath: manifest.tempPath,
      targetRelativePath: manifest.targetRelativePath,
      fileSize: manifest.fileSize,
      mtimeIso: '2026-12-01T00:00:00.000Z',
      catalogNumber: manifest.catalogNumber,
      manifestId: manifest.id,
      state: manifest.state,
      reviewDecision: manifest.reviewDecision,
    };

    const mediaLibrary = {
      scanStagingFiles: vi.fn(async () => ({
        ok: true as const,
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
      })),
      listIngestionManifests: vi.fn(async () => ({ ok: true as const, value: [manifest] })),
      listIngestionTasks: vi.fn(async () => ({ ok: true as const, value: [] })),
      listPerformerAliases: vi.fn(async () => ({ ok: true as const, value: [] })),
      listPerformerReviewQueue: vi.fn(async () => ({ ok: true as const, value: [] })),
      previewManifestPerformers: vi.fn(async () => ({
        ok: true as const,
        value: {
          manifestId: 11,
          autoMatched: [],
          humanResolved: [],
          skipped: [],
          skippedEntries: [],
          pendingReview: [],
          normalTags: [],
          canCommit: true,
        },
      })),
      getOpsStatus: vi.fn(async () => ({
        ok: true as const,
        value: { degradedState: { degraded: false, reason: null, schemaVersion: 10 } },
      })),
      spikeStatus: vi.fn(async () => ({
        ok: true as const,
        value: { ingestionTargetSubdir: 'ingested', ingestionAutoDateSubdir: true },
      })),
      listTags: vi.fn(async () => ({ ok: true as const, value: { tags: [], ambiguousAliases: [] } })),
      listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: [] })),
      previewTagNames: vi.fn(async ({ names }: { names: readonly string[] }) => ({
        ok: true as const,
        value: names.map((rawName) =>
          rawName === 'ExistingIng'
            ? { rawName, matchedTagId: 1, matchedTagName: 'ExistingIng', matchedVia: 'name' as const, kind: 'custom' as const }
            : { rawName, matchedTagId: null, matchedTagName: null, matchedVia: 'new' as const },
        ),
      })),
      ...bl,
    } as unknown as MediaLibraryNamespace;

    render(
      <IngestionPanel
        t={tEn}
        mediaLibrary={mediaLibrary}
        degraded={false}
        onCommitted={vi.fn()}
        onBlacklistChanged={onBlacklistChanged}
      />,
    );

    fireEvent.click(await screen.findByTestId('ingestion-scan-btn'));
    fireEvent.click(await screen.findByTestId('ingestion-row-11'));
    await waitFor(() => {
      expect(screen.getByTestId('ingestion-tag-preview').querySelector('[data-tag-name="ScrapedNewIng"]')).toBeTruthy();
    });

    // Clear new tags keeps ExistingIng
    fireEvent.click(await screen.findByTestId('ingestion-clear-new-tags-btn'));
    await waitFor(() => {
      expect((screen.getByTestId('ingestion-tags-input') as HTMLInputElement).value).toBe('ExistingIng');
    });

    // 1-click ⊘ blacklist on ExistingIng + Undo restores it
    const existingChip = screen
      .getByTestId('ingestion-tag-preview')
      .querySelector('[data-tag-name="ExistingIng"]')!;
    fireEvent.click(existingChip.querySelector('[data-testid^="ingestion-blacklist-tag-"]')!);
    await screen.findByTestId('ingestion-blacklist-undo-bar');
    expect(onBlacklistChanged).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('ingestion-blacklist-undo-btn'));
    await waitFor(() => {
      expect((screen.getByTestId('ingestion-tags-input') as HTMLInputElement).value).toBe('ExistingIng');
    });

    // Clear all
    fireEvent.click(screen.getByTestId('ingestion-clear-all-tags-btn'));
    await waitFor(() => {
      expect((screen.getByTestId('ingestion-tags-input') as HTMLInputElement).value).toBe('');
    });
  });
});

describe('TagManagementPanel Scraped Blacklist sub-tab (#136)', () => {
  it('supports count badge, search filter, batch add, 1-click remove, and 2-step clear-all', async () => {
    const bl = createInMemoryBlacklist(['AlphaNoise', 'BetaNoise']);
    const onBlacklistChanged = vi.fn();

    const mediaLibrary = {
      listTags: vi.fn(async () => ({ ok: true as const, value: { tags: [], ambiguousAliases: [] } })),
      listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: [] })),
      ...bl,
    } as unknown as MediaLibraryNamespace;

    render(
      <TagManagementPanel
        t={tEn}
        mediaLibrary={mediaLibrary}
        onChanged={vi.fn()}
        onBlacklistChanged={onBlacklistChanged}
      />,
    );

    const tabBtn = await screen.findByTestId('tagmgmt-subtab-blacklist');
    await waitFor(() => {
      expect(tabBtn.textContent).toContain('(2)');
    });
    fireEvent.click(tabBtn);

    await screen.findByTestId('tagmgmt-blacklist-list');
    expect(screen.getByTestId('tagmgmt-blacklist-count').textContent).toBe('2');

    // Search filter
    fireEvent.change(screen.getByTestId('tagmgmt-blacklist-search-input'), { target: { value: 'Alpha' } });
    expect(screen.getByTestId('tagmgmt-blacklist-list').textContent).toContain('AlphaNoise');
    expect(screen.getByTestId('tagmgmt-blacklist-list').textContent).not.toContain('BetaNoise');
    fireEvent.change(screen.getByTestId('tagmgmt-blacklist-search-input'), { target: { value: '' } });

    // Batch add
    fireEvent.change(screen.getByTestId('tagmgmt-blacklist-add-input'), { target: { value: 'Gamma, Delta' } });
    fireEvent.click(screen.getByTestId('tagmgmt-blacklist-add-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('tagmgmt-blacklist-count').textContent).toBe('4');
    });
    expect(onBlacklistChanged).toHaveBeenCalledTimes(1);

    // 1-click remove
    const alphaItem = screen.getByTestId('tagmgmt-blacklist-list').querySelector('[data-normalized-name="alphanoise"]')!;
    fireEvent.click(alphaItem.querySelector('[data-testid^="tagmgmt-blacklist-remove-"]')!);
    await waitFor(() => {
      expect(screen.getByTestId('tagmgmt-blacklist-count').textContent).toBe('3');
    });

    // 2-step clear all
    fireEvent.click(screen.getByTestId('tagmgmt-blacklist-clear-btn'));
    fireEvent.click(await screen.findByTestId('tagmgmt-blacklist-clear-confirm-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('tagmgmt-blacklist-count').textContent).toBe('0');
    });
    await screen.findByTestId('tagmgmt-blacklist-empty');
  });

  it('supports Archive & Blacklist (button & context menu, detach checkbox) and Add to Blacklist on archived tags', async () => {
    const bl = createInMemoryBlacklist();
    const onBlacklistChanged = vi.fn();
    const onChanged = vi.fn();

    let tags: TagSummary[] = [
      {
        id: 101,
        name: 'LinkedNoise',
        normalizedName: 'linkednoise',
        shorthand: null,
        aliases: [],
        mediaCount: 3,
        revision: 2,
        archived: false,
        mergedIntoId: null,
        kind: 'custom',
      },
      {
        id: 102,
        name: 'CtxNoise',
        normalizedName: 'ctxnoise',
        shorthand: null,
        aliases: [],
        mediaCount: 0,
        revision: 1,
        archived: false,
        mergedIntoId: null,
        kind: 'custom',
      },
      {
        id: 103,
        name: 'OldArchived',
        normalizedName: 'oldarchived',
        shorthand: null,
        aliases: [],
        mediaCount: 1,
        revision: 4,
        archived: true,
        mergedIntoId: null,
        kind: 'custom',
      },
    ];

    const archiveAndBlacklistTag = vi.fn(
      async ({ tagId, expectedRevision, detachFromMedia }: { tagId: number; expectedRevision: number; detachFromMedia?: boolean }) => {
        const target = tags.find((tag) => tag.id === tagId)!;
        const addedRes = await bl.addTagBlacklistEntries({ names: [target.name] });
        tags = tags.map((tag) =>
          tag.id === tagId ? { ...tag, archived: true, revision: expectedRevision + 1, mediaCount: detachFromMedia ? 0 : tag.mediaCount } : tag,
        );
        return {
          ok: true as const,
          value: {
            ok: true as const,
            mutationId: 1,
            tagId,
            revision: expectedRevision + 1,
            detachedMediaCount: detachFromMedia ? target.mediaCount : 0,
            addedToBlacklist: addedRes.value.addedCount > 0,
            entries: addedRes.value.entries,
          },
        };
      },
    );

    const mediaLibrary = {
      listTags: vi.fn(async (input?: { includeArchived?: boolean }) => ({
        ok: true as const,
        value: {
          tags: input?.includeArchived ? tags : tags.filter((tag) => !tag.archived),
          ambiguousAliases: [],
        },
      })),
      listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: [] })),
      archiveAndBlacklistTag,
      ...bl,
    } as unknown as MediaLibraryNamespace;

    render(
      <TagManagementPanel
        t={tEn}
        mediaLibrary={mediaLibrary}
        onChanged={onChanged}
        onBlacklistChanged={onBlacklistChanged}
      />,
    );

    // 1. Button flow with detach checkbox default checked -> uncheck -> confirm
    fireEvent.click(await screen.findByTestId('tagmgmt-row-101'));
    fireEvent.click(await screen.findByTestId('tagmgmt-archive-blacklist-btn'));
    const detachCheckbox = (await screen.findByTestId('tagmgmt-archive-blacklist-detach-checkbox')) as HTMLInputElement;
    expect(detachCheckbox.checked).toBe(true);
    fireEvent.click(detachCheckbox);
    expect(detachCheckbox.checked).toBe(false);
    fireEvent.click(screen.getByTestId('tagmgmt-archive-blacklist-confirm-btn'));

    await waitFor(() => {
      expect(archiveAndBlacklistTag).toHaveBeenCalledWith({
        tagId: 101,
        expectedRevision: 2,
        detachFromMedia: false,
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('tagmgmt-subtab-blacklist').textContent).toContain('(1)');
    });
    expect(onBlacklistChanged).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);

    // 2. Right-click context menu flow on CtxNoise
    fireEvent.contextMenu(await screen.findByTestId('tagmgmt-row-102'), { clientX: 120, clientY: 120 });
    fireEvent.click(await screen.findByTestId('tagmgmt-ctx-archive-blacklist'));
    await screen.findByTestId('tagmgmt-archive-blacklist-confirm');
    fireEvent.click(screen.getByTestId('tagmgmt-archive-blacklist-confirm-btn'));
    await waitFor(() => {
      expect(archiveAndBlacklistTag).toHaveBeenCalledWith({
        tagId: 102,
        expectedRevision: 1,
        detachFromMedia: false,
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('tagmgmt-subtab-blacklist').textContent).toContain('(2)');
    });

    // 3. Already-archived tag shows "Add to Blacklist" button
    fireEvent.click(screen.getByTestId('tagmgmt-show-archived'));
    fireEvent.click(await screen.findByTestId('tagmgmt-row-103'));
    fireEvent.click(await screen.findByTestId('tagmgmt-blacklist-archived-btn'));
    await waitFor(() => {
      expect(bl.addTagBlacklistEntries).toHaveBeenCalledWith({ names: ['OldArchived'] });
    });
    await waitFor(() => {
      expect(screen.getByTestId('tagmgmt-subtab-blacklist').textContent).toContain('(3)');
    });
  });
});

describe('SettingsPage synced SQLite TagBlacklistManager & default tag chips (#136)', () => {
  it('renders TagBlacklistManager instead of textarea when listTagBlacklist is available and allows cleaning legacy config', async () => {
    const bl = createInMemoryBlacklist(['SeededNoise']);
    const mutate = vi.fn(async () => true);
    const form: ConfigPageForm = {
      state: {
        status: 'ready',
        writable: true,
        revision: 7,
        value: {
          uncRoot: '//NAS/MediaTest',
          fc2DefaultTags: 'FC2, Uncensored',
          avWikiDefaultTags: 'AV-Wiki',
          metadataTagBlacklist: 'SeededNoise',
          backupRetentionCount: 14,
          preMigrateRetentionCount: 5,
          probeTimeoutMs: 5000,
          autoDailyBackup: true,
          ingestionTargetSubdir: 'ingested',
          ingestionAutoDateSubdir: true,
          allowCrossDeviceCopy: false,
          cmadbBaseUrl: 'https://fc2cmadb.com',
          ppvdbBaseUrl: 'https://fc2ppvdb.com',
          avWikiBaseUrl: 'https://av-wiki.net',
        },
        base: {
          uncRoot: '//NAS/MediaTest',
          backupRetentionCount: 14,
          preMigrateRetentionCount: 5,
          probeTimeoutMs: 5000,
          autoDailyBackup: true,
          ingestionTargetSubdir: 'ingested',
          ingestionAutoDateSubdir: true,
          allowCrossDeviceCopy: false,
          cmadbBaseUrl: 'https://fc2cmadb.com',
          ppvdbBaseUrl: 'https://fc2ppvdb.com',
          avWikiBaseUrl: 'https://av-wiki.net',
        },
        user: { metadataTagBlacklist: 'SeededNoise' },
      },
      mutate,
    };

    render(<SettingsPage view="page" form={form} t={tEn} mediaLibrary={bl} />);

    await screen.findByTestId('settings-blacklist-list');
    expect(screen.queryByTestId('settings-input-metadataTagBlacklist')).toBeNull();
    expect(screen.getByTestId('settings-chips-fc2DefaultTags').textContent).toContain('FC2');
    expect(screen.getByTestId('settings-chips-fc2DefaultTags').textContent).toContain('Uncensored');

    // Legacy notice triggers unset mutation
    fireEvent.click(screen.getByTestId('settings-blacklist-legacy-unset-btn'));
    await waitFor(() => {
      expect(mutate).toHaveBeenCalledWith([{ op: 'unset', path: ['metadataTagBlacklist'] }], 7);
    });
  });
});
