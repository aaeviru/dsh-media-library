// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BatchTagBar } from '../../src/client/BatchTagBar.tsx';
import { IngestionPanel } from '../../src/client/IngestionPanel.tsx';
import { MediaLibraryPanel } from '../../src/client/MediaLibraryPanel.tsx';
import { MetadataBackfillPanel } from '../../src/client/MetadataBackfillPanel.tsx';
import { en, zh, type MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import { TagQuickBrowser } from '../../src/client/ui/TagQuickBrowser.tsx';
import type {
  ApplyMediaBackfillInput,
  IngestionManifest,
  LibraryOverview,
  ListTagsInput,
  ListTagsResult,
  MediaDetailItem,
  MediaSearchItem,
  OpsStatus,
  SearchMediaResult,
  SpikeStatus,
  StagingFileItem,
  TagSummary,
  TopTagGroup,
} from '../../src/types.ts';

const tEn = (key: MediaLibraryKey): string => en[key];
const tZh = (key: MediaLibraryKey): string => zh[key];

const SAMPLE_TOP_GROUPS: TopTagGroup[] = [
  {
    groupKey: 'kind:performer',
    type: 'kind',
    kindGroup: 'performer',
    tagId: null,
    tagName: null,
    position: 0,
    colorSlot: 0,
    tagCount: 2,
  },
  {
    groupKey: 'kind:seller_studio',
    type: 'kind',
    kindGroup: 'seller_studio',
    tagId: null,
    tagName: null,
    position: 1,
    colorSlot: 1,
    tagCount: 2,
  },
  {
    groupKey: 'cat:10',
    type: 'category',
    kindGroup: null,
    tagId: 10,
    tagName: 'Genre',
    position: 2,
    colorSlot: 0,
    tagCount: 2,
  },
];

const SAMPLE_TAGS: readonly TagSummary[] = [
  {
    id: 1,
    name: 'Alice',
    normalizedName: 'alice',
    shorthand: null,
    aliases: ['Ali'],
    mediaCount: 12,
    revision: 1,
    archived: false,
    mergedIntoId: null,
    kind: 'performer',
  },
  {
    id: 2,
    name: 'StudioOne',
    normalizedName: 'studioone',
    shorthand: null,
    aliases: [],
    mediaCount: 8,
    revision: 1,
    archived: false,
    mergedIntoId: null,
    kind: 'studio',
  },
  {
    id: 10,
    name: 'Genre',
    normalizedName: 'genre',
    shorthand: null,
    aliases: [],
    mediaCount: 5,
    revision: 1,
    archived: false,
    mergedIntoId: null,
    kind: 'custom',
    isCategory: true,
    activeDescendantCount: 3,
    topGroupColorSlot: 0,
    topGroupNames: ['Genre'],
  },
  {
    id: 11,
    name: 'Action',
    normalizedName: 'action',
    shorthand: null,
    aliases: ['ACT'],
    mediaCount: 7,
    revision: 1,
    archived: false,
    mergedIntoId: null,
    kind: 'custom',
    topGroupColorSlot: 0,
    topGroupNames: ['Genre'],
  },
  {
    id: 20,
    name: 'HD',
    normalizedName: 'hd',
    shorthand: null,
    aliases: ['1080p'],
    mediaCount: 15,
    revision: 1,
    archived: false,
    mergedIntoId: null,
    kind: 'custom',
  },
];

function filterTagsByInput(input?: ListTagsInput): readonly TagSummary[] {
  const q = input?.query?.trim().toLowerCase() ?? '';
  const groupKey = input?.topGroupKey;
  return SAMPLE_TAGS.filter((tag) => {
    if (groupKey === 'kind:performer' && tag.kind !== 'performer') return false;
    if (groupKey === 'kind:seller_studio' && tag.kind !== 'seller' && tag.kind !== 'studio') return false;
    if (groupKey === 'cat:10' && !(tag.id === 10 || tag.topGroupNames?.includes('Genre'))) {
      return false;
    }
    if (
      groupKey === 'other' &&
      (tag.kind === 'performer' ||
        tag.kind === 'seller' ||
        tag.kind === 'studio' ||
        tag.id === 10 ||
        tag.topGroupNames?.includes('Genre'))
    ) {
      return false;
    }
    if (!q) return true;
    return (
      tag.name.toLowerCase().includes(q) ||
      tag.aliases.some((alias) => alias.toLowerCase().includes(q))
    );
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TagQuickBrowser (Issue #134)', () => {
  it('filters by top-level groups, reuses single listTags call on All, supports 1-click pick/unpick, locked pills, and create-and-add', async () => {
    const listTags = vi.fn(async (input?: ListTagsInput): Promise<{ ok: true; value: ListTagsResult }> => ({
      ok: true,
      value: { tags: filterTagsByInput(input), ambiguousAliases: [] },
    }));
    const listTopTagGroups = vi.fn(async () => ({
      ok: true as const,
      value: SAMPLE_TOP_GROUPS,
    }));
    const onPickTag = vi.fn();
    const onUnpickTag = vi.fn();
    const onCreateTag = vi.fn();

    const { rerender } = render(
      <TagQuickBrowser
        t={tEn}
        mediaLibrary={{ listTags, listTopTagGroups }}
        activeTagIds={new Set([11])}
        lockedTagIds={new Set([20])}
        onPickTag={onPickTag}
        onUnpickTag={onUnpickTag}
        onCreateTag={onCreateTag}
        placeholder="Search tag..."
        noMatchText="No matches"
        testIdPrefix="tqb"
      />,
    );

    // Loads top groups internally and reuses a single listTags call when activeGroupKey === 'all'
    await screen.findByTestId('tqb-group-bar');
    await screen.findByTestId('tqb-quick-1');
    expect(listTopTagGroups).toHaveBeenCalledTimes(1);
    expect(listTags).toHaveBeenCalledTimes(1);

    // Pinned category shows ★, descendant badge (+3 sub), and media count [5]
    const genrePill = screen.getByTestId('tqb-quick-10');
    expect(genrePill.textContent).toContain('★');
    expect(genrePill.textContent).toContain('+3 sub');
    expect(genrePill.textContent).toContain('[5]');
    expect(genrePill.getAttribute('aria-pressed')).toBe('false');

    // Active tag calls onUnpickTag; inactive tag calls onPickTag
    const actionPill = screen.getByTestId('tqb-quick-11');
    expect(actionPill.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(actionPill);
    expect(onUnpickTag).toHaveBeenCalledWith(expect.objectContaining({ id: 11, name: 'Action' }));

    fireEvent.click(screen.getByTestId('tqb-quick-1'));
    expect(onPickTag).toHaveBeenCalledWith(expect.objectContaining({ id: 1, name: 'Alice' }));

    // Locked tag is visually active and inert on click
    const lockedPill = screen.getByTestId('tqb-quick-20') as HTMLButtonElement;
    expect(lockedPill.getAttribute('aria-pressed')).toBe('true');
    expect(lockedPill.disabled).toBe(true);
    fireEvent.click(lockedPill);
    expect(onPickTag).toHaveBeenCalledTimes(1);
    expect(onUnpickTag).toHaveBeenCalledTimes(1);

    // Group filtering: Performers, Sellers & Studios, pinned Genre, General
    fireEvent.click(screen.getByTestId('tqb-group-kind:performer'));
    await waitFor(() => {
      expect(screen.getByTestId('tqb-group-kind:performer').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('tqb-quick-1')).toBeTruthy();
      expect(screen.queryByTestId('tqb-quick-2')).toBeNull();
    });

    fireEvent.click(screen.getByTestId('tqb-group-kind:seller_studio'));
    await waitFor(() => {
      expect(screen.getByTestId('tqb-quick-2')).toBeTruthy();
      expect(screen.queryByTestId('tqb-quick-1')).toBeNull();
    });

    fireEvent.click(screen.getByTestId('tqb-group-cat:10'));
    await waitFor(() => {
      expect(screen.getByTestId('tqb-quick-10')).toBeTruthy();
      expect(screen.getByTestId('tqb-quick-11')).toBeTruthy();
      expect(screen.queryByTestId('tqb-quick-20')).toBeNull();
    });

    fireEvent.click(screen.getByTestId('tqb-group-other'));
    await waitFor(() => {
      expect(screen.getByTestId('tqb-quick-20')).toBeTruthy();
      expect(screen.queryByTestId('tqb-quick-10')).toBeNull();
    });

    // Create-and-add option appears in dropdown when query has no exact match
    const input = screen.getByTestId('tqb-input');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'BrandNewQuickTag' } });
    const createOption = await screen.findByTestId('tqb-create');
    fireEvent.click(createOption);
    expect(onCreateTag).toHaveBeenCalledWith('BrandNewQuickTag');

    // Passing updated topGroups without cat:10 falls back cleanly if selected
    rerender(
      <TagQuickBrowser
        t={tEn}
        mediaLibrary={{ listTags, listTopTagGroups }}
        topGroups={SAMPLE_TOP_GROUPS.filter((g) => g.groupKey !== 'cat:10')}
        onPickTag={onPickTag}
        placeholder="Search tag..."
        noMatchText="No matches"
        testIdPrefix="tqb"
      />,
    );
    expect(screen.queryByTestId('tqb-group-cat:10')).toBeNull();
  });

  it('discards stale out-of-order listTags responses via request-seq guard', async () => {
    const resolvers: Array<{
      query?: string | undefined;
      topGroupKey?: string | undefined;
      resolve: (res: { ok: true; value: ListTagsResult }) => void;
    }> = [];
    const listTags = vi.fn(
      (input?: ListTagsInput) =>
        new Promise<{ ok: true; value: ListTagsResult }>((resolve) => {
          resolvers.push({ query: input?.query, topGroupKey: input?.topGroupKey, resolve });
        }),
    );

    render(
      <TagQuickBrowser
        t={tEn}
        mediaLibrary={{ listTags }}
        topGroups={SAMPLE_TOP_GROUPS}
        onPickTag={() => undefined}
        placeholder="Search tag..."
        noMatchText="No matches"
        testIdPrefix="seq"
      />,
    );

    // Initial request (seq 1: all) is pending. Switch to Performers (seq 2).
    fireEvent.click(screen.getByTestId('seq-group-kind:performer'));

    // Resolve seq 2 first (both dropdown + quick calls)
    const seq2Resolvers = resolvers.slice(1);
    expect(seq2Resolvers.length).toBe(2);
    for (const entry of seq2Resolvers) {
      entry.resolve({
        ok: true,
        value: { tags: filterTagsByInput({ topGroupKey: entry.topGroupKey }), ambiguousAliases: [] },
      });
    }

    await waitFor(() => {
      expect(screen.getByTestId('seq-quick-1')).toBeTruthy();
      expect(screen.queryByTestId('seq-quick-20')).toBeNull();
    });

    // Now resolve stale seq 1 ('all') containing tag #20 — it MUST be ignored!
    resolvers[0]!.resolve({
      ok: true,
      value: { tags: SAMPLE_TAGS, ambiguousAliases: [] },
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('seq-quick-1')).toBeTruthy();
    expect(screen.queryByTestId('seq-quick-20')).toBeNull();
  });

  it('filters stale dropdown candidates locally while query RPC is in flight so Enter picks the typed match', async () => {
    const picked: TagSummary[] = [];
    const created: string[] = [];
    const pendingQueryResolvers: Array<{
      query?: string | undefined;
      resolve: (res: { ok: true; value: ListTagsResult }) => void;
    }> = [];

    const listTags = vi.fn((input?: ListTagsInput) => {
      if (!input?.query) {
        return Promise.resolve({
          ok: true as const,
          value: { tags: SAMPLE_TAGS, ambiguousAliases: [] },
        });
      }
      return new Promise<{ ok: true; value: ListTagsResult }>((resolve) => {
        pendingQueryResolvers.push({ query: input.query, resolve });
      });
    });

    render(
      <TagQuickBrowser
        t={tEn}
        mediaLibrary={{ listTags }}
        topGroups={SAMPLE_TOP_GROUPS}
        onPickTag={(tag) => picked.push(tag)}
        onCreateTag={(name) => created.push(name)}
        placeholder="Search tag..."
        noMatchText="No matches"
        testIdPrefix="inflight"
      />,
    );

    // Wait for initial unfiltered candidates to load
    await screen.findByTestId('inflight-quick-1');

    const input = screen.getByTestId('inflight-input');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Action' } });

    // While listTags({ query: 'Action' }) is still pending:
    // stale non-matching tag #1 MUST NOT remain at index 0, and Action (#11) is immediately active.
    expect(screen.queryByTestId('inflight-option-1')).toBeNull();
    expect(screen.getByTestId('inflight-option-11').getAttribute('data-active')).toBe('true');
    expect(screen.queryByTestId('inflight-create')).toBeNull();

    // Pressing Enter immediately selects Action (#11), never stale tag #1
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(picked.map((tag) => tag.id)).toEqual([11]);
    expect(created).toEqual([]);

    // Typing a brand-new tag name hides stale candidates immediately and allows fast Enter create
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'BrandNewInflight' } });
    expect(screen.queryByTestId('inflight-option-1')).toBeNull();
    const createBtn = screen.getByTestId('inflight-create');
    expect(createBtn.getAttribute('data-active')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(created).toEqual(['BrandNewInflight']);

    // Settling the pending query later does not error or break state
    const brandNewReq = pendingQueryResolvers.find((r) => r.query === 'BrandNewInflight');
    expect(brandNewReq).toBeTruthy();
    brandNewReq!.resolve({ ok: true, value: { tags: [], ambiguousAliases: [] } });
  });
});

describe('MetadataBackfillPanel manual edit & TagQuickBrowser (Issue #134)', () => {
  const MEDIA_WITH_EXISTING_TAG: MediaDetailItem = {
    mediaId: '501',
    id: 501,
    rootId: 'nas-main',
    relativePath: '2026/sample_501.mp4',
    filename: 'sample_501.mp4',
    extension: '.mp4',
    title: 'Initial Title',
    catalogNumber: 'FC2-PPV-9999999',
    catalogSource: null,
    mediaDate: '2026-05-01',
    dateSource: null,
    addedAt: '2026-05-02T00:00:00.000Z',
    status: 'indexed',
    revision: 4,
    textFields: [],
    tags: [
      {
        id: 20,
        name: 'HD',
        shorthand: null,
        kind: 'custom',
        activeDescendantCount: 2,
      },
    ],
  };

  function createBackfillNs(applySpy: ReturnType<typeof vi.fn>) {
    const listTags = vi.fn(async (input?: ListTagsInput): Promise<{ ok: true; value: ListTagsResult }> => ({
      ok: true,
      value: { tags: filterTagsByInput(input), ambiguousAliases: [] },
    }));
    const listTopTagGroups = vi.fn(async () => ({
      ok: true as const,
      value: SAMPLE_TOP_GROUPS,
    }));
    const ns = {
      searchMedia: vi.fn(async (): Promise<{ ok: true; value: SearchMediaResult }> => ({
        ok: true,
        value: {
          items: [MEDIA_WITH_EXISTING_TAG],
          nextCursor: null,
          totalMatching: 1,
          elapsedMs: 1,
          resolvedTagIds: [],
          unresolvedTagQueries: [],
          ambiguousAliases: [],
        },
      })),
      getMedia: vi.fn(async () => ({ ok: true as const, value: MEDIA_WITH_EXISTING_TAG })),
      listTags,
      listTopTagGroups,
      previewTagNames: vi.fn(async ({ names }: { names: readonly string[] }) => ({
        ok: true as const,
        value: names.map((rawName) => {
          const matched = SAMPLE_TAGS.find(
            (tag) => tag.name.toLowerCase() === rawName.trim().toLowerCase(),
          );
          return matched
            ? {
                rawName,
                matchedTagId: matched.id,
                matchedTagName: matched.name,
                matchedVia: 'name' as const,
                kind: matched.kind,
              }
            : {
                rawName,
                matchedTagId: null,
                matchedTagName: null,
                matchedVia: 'new' as const,
              };
        }),
      })),
      fetchBackfillMetadata: vi.fn(async () => ({
        ok: true as const,
        value: {
          ok: false as const,
          media: MEDIA_WITH_EXISTING_TAG,
          provider: null,
          sourceUrl: 'https://fc2cmadb.com/articles/9999999',
          resolvedCode: 'FC2-PPV-9999999',
          category: 'not_found' as const,
          reason: 'HTTP 404',
          remote: null,
          suggested: null,
          candidateTagPreviews: [],
          performers: { autoMatched: [], pending: [] },
        },
      })),
      applyMediaBackfill: applySpy,
    } as unknown as MediaLibraryNamespace;
    return { ns, listTags };
  }

  it('unlocks direct manual edit from idle and from 404 error, supports grouped quick-tag toggle & comma batch entry', async () => {
    const applyMediaBackfill = vi.fn(async (input: ApplyMediaBackfillInput) => ({
      ok: true as const,
      value: {
        ok: true as const,
        mutationId: 1,
        mediaId: input.mediaId,
        revision: input.expectedRevision + 1,
        addedTagCount: (input.addTagIds?.length ?? 0) + (input.addTagNames?.length ?? 0),
        createdTagCount: input.addTagNames?.length ?? 0,
        savedRuleCount: 0,
        media: { ...MEDIA_WITH_EXISTING_TAG, revision: input.expectedRevision + 1 },
      },
    }));
    const { ns } = createBackfillNs(applyMediaBackfill);
    const onApplied = vi.fn();

    render(
      <MetadataBackfillPanel
        t={tEn}
        mediaLibrary={ns}
        degraded={false}
        focusRequest={null}
        topGroups={SAMPLE_TOP_GROUPS}
        onApplied={onApplied}
      />,
    );

    const row = await screen.findByTestId('backfill-row-501');
    fireEvent.click(row);

    // Existing tag renders descendant badge
    const existingTag = screen.getByTestId('backfill-existing-tag-20');
    expect(existingTag.textContent).toContain('HD');
    expect(existingTag.textContent).toContain('+2 sub');

    // 1. Trigger 404 remote fetch error, then click Edit Manually right from error state!
    fireEvent.click(screen.getByTestId('backfill-fetch-btn'));
    await screen.findByTestId('backfill-fetch-error');

    fireEvent.click(screen.getByTestId('backfill-manual-edit-btn'));
    await screen.findByTestId('backfill-tag-browser-group-bar');

    // Existing media tag (#20 HD) is locked & active in quick browser
    const lockedHdPill = (await screen.findByTestId('backfill-tag-browser-quick-20')) as HTMLButtonElement;
    expect(lockedHdPill.getAttribute('aria-pressed')).toBe('true');
    expect(lockedHdPill.disabled).toBe(true);

    // 1-click pick Alice (#1), then unpick Alice, then pick Action (#11) via pinned Genre group
    const alicePill = await screen.findByTestId('backfill-tag-browser-quick-1');
    fireEvent.click(alicePill);
    expect(screen.getByTestId('backfill-candidate-tags').querySelector('[data-tag-name="Alice"]')).toBeTruthy();
    expect(alicePill.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(alicePill);
    expect(screen.getByTestId('backfill-candidate-tags').querySelector('[data-tag-name="Alice"]')).toBeNull();

    fireEvent.click(screen.getByTestId('backfill-tag-browser-group-cat:10'));
    const actionPill = await screen.findByTestId('backfill-tag-browser-quick-11');
    fireEvent.click(actionPill);
    expect(screen.getByTestId('backfill-candidate-tags').querySelector('[data-tag-name="Action"]')).toBeTruthy();

    // Two-way comma-separated input (supports Chinese comma/dunhao and direct batch editing/removal)
    const tagsInput = screen.getByTestId('backfill-tags-input') as HTMLInputElement;
    fireEvent.change(tagsInput, { target: { value: 'Action, ManualOne, ManualTwo，ManualThree、HD' } });
    expect(tagsInput.value).toBe('Action, ManualOne, ManualTwo，ManualThree、HD');
    const candBox = screen.getByTestId('backfill-candidate-tags');
    expect(candBox.querySelector('[data-tag-name="ManualOne"]')).toBeTruthy();
    expect(candBox.querySelector('[data-tag-name="ManualTwo"]')).toBeTruthy();
    expect(candBox.querySelector('[data-tag-name="ManualThree"]')).toBeTruthy();
    // Already-existing tag 'HD' is deduplicated out of candidate tags
    expect(candBox.querySelector('[data-tag-name="HD"]')).toBeNull();

    // Edit title & Apply manually without remote fetch
    fireEvent.change(screen.getByTestId('backfill-title-input'), {
      target: { value: 'Manually Curated Title' },
    });
    fireEvent.click(screen.getByTestId('backfill-apply-btn'));
    await waitFor(() => expect(applyMediaBackfill).toHaveBeenCalledTimes(1));
    expect(applyMediaBackfill).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaId: '501',
        expectedRevision: 4,
        provider: null,
        sourceUrl: null,
        title: 'Manually Curated Title',
        addTagIds: [11],
        addTagNames: ['ManualOne', 'ManualTwo', 'ManualThree'],
      }),
    );

    // 2. Also verify direct manual edit from idle state (after apply resets to idle)
    await screen.findByTestId('backfill-manual-edit-btn');
    fireEvent.click(screen.getByTestId('backfill-manual-edit-btn'));
    expect(screen.getByTestId('backfill-title-input')).toBeTruthy();
  });
});

describe('IngestionPanel TagQuickBrowser sync (Issue #134)', () => {
  it('syncs 1-click grouped quick-tag pick and unpick with ingestion-tags-input', async () => {
    const manifest: IngestionManifest = {
      id: 77,
      sourceId: 'staging:clip77.mp4:1024',
      tempPath: '/tmp/staging/clip77.mp4',
      targetRootId: 'nas-main',
      targetRelativePath: 'ingested/clip77.mp4',
      filename: 'clip77.mp4',
      title: 'Clip 77',
      catalogNumber: 'ABP-777',
      mediaDate: '2026-06-01',
      actresses: [],
      tags: [],
      metadataSource: null,
      checksumSha256: '',
      fileSize: 1024 * 1024,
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
    const spikeStatusValue: SpikeStatus = {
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
    };
    const ns = {
      spikeStatus: vi.fn(async () => ({ ok: true as const, value: spikeStatusValue })),
      listIngestionManifests: vi.fn(async () => ({ ok: true as const, value: [manifest] })),
      listIngestionTasks: vi.fn(async () => ({ ok: true as const, value: [] })),
      listPerformerAliases: vi.fn(async () => ({ ok: true as const, value: [] })),
      listPerformerReviewQueue: vi.fn(async () => ({ ok: true as const, value: [] })),
      listTags: vi.fn(async (input?: ListTagsInput) => ({
        ok: true as const,
        value: { tags: filterTagsByInput(input), ambiguousAliases: [] },
      })),
      listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: SAMPLE_TOP_GROUPS })),
      previewTagNames: vi.fn(async () => ({ ok: true as const, value: [] })),
      previewManifestPerformers: vi.fn(async () => ({
        ok: true as const,
        value: {
          manifestId: 77,
          canCommit: true,
          autoMatched: [],
          humanResolved: [],
          skipped: [],
          skippedEntries: [],
          pendingReview: [],
          normalTags: [],
        },
      })),
      scanStagingFiles: vi.fn(async () => ({
        ok: true as const,
        value: {
          ok: true,
          stagingDir: '/tmp/staging',
          targetRootId: 'nas-main',
          targetSubdir: 'ingested',
          autoDateSubdir: true,
          files: [file],
          manifests: [manifest],
          elapsedMs: 1,
        },
      })),
    } as unknown as MediaLibraryNamespace;

    render(
      <IngestionPanel
        t={tEn}
        mediaLibrary={ns}
        degraded={false}
        topGroups={SAMPLE_TOP_GROUPS}
        onCommitted={() => undefined}
      />,
    );

    fireEvent.click(screen.getByTestId('ingestion-scan-btn'));
    const row = await screen.findByTestId('ingestion-row-77');
    fireEvent.click(row);

    await screen.findByTestId('ingestion-tag-browser-group-bar');
    fireEvent.click(screen.getByTestId('ingestion-tag-browser-group-cat:10'));

    const actionPill = await screen.findByTestId('ingestion-tag-browser-quick-11');
    fireEvent.click(actionPill);
    const tagsInput = screen.getByTestId('ingestion-tags-input') as HTMLInputElement;
    expect(tagsInput.value).toContain('Action');
    expect(actionPill.getAttribute('aria-pressed')).toBe('true');

    // Second click unpicks Action and removes it from ingestion-tags-input
    fireEvent.click(actionPill);
    expect(tagsInput.value).not.toContain('Action');
    expect(actionPill.getAttribute('aria-pressed')).toBe('false');
  });
});

describe('BatchTagBar & MediaLibraryPanel compact row actions (Issue #134)', () => {
  const SAMPLE_MEDIA_ITEM: MediaSearchItem = {
    mediaId: '901',
    id: 901,
    rootId: 'nas-main',
    relativePath: '2026/row-901.mp4',
    filename: 'row-901.mp4',
    extension: '.mp4',
    title: 'Row 901',
    catalogNumber: 'ABP-901',
    mediaDate: '2026-07-01',
    addedAt: '2026-07-02T00:00:00.000Z',
    status: 'indexed',
    revision: 1,
    tags: [{ id: 11, name: 'Action', shorthand: null }],
  };

  it('BatchTagBar renders TagQuickBrowser group tabs, marks shared active tags, and applies on 1-click', async () => {
    const setMediaTags = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, mutationId: 1, added: 1, removed: 0, unchanged: 0 },
    }));
    const onApplied = vi.fn();
    const ns = {
      listTags: vi.fn(async (input?: ListTagsInput) => ({
        ok: true as const,
        value: { tags: filterTagsByInput(input), ambiguousAliases: [] },
      })),
      listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: SAMPLE_TOP_GROUPS })),
      setMediaTags,
    } as unknown as MediaLibraryNamespace;

    render(
      <BatchTagBar
        t={tEn}
        mediaLibrary={ns}
        selectedItems={[SAMPLE_MEDIA_ITEM]}
        topGroups={SAMPLE_TOP_GROUPS}
        onClearSelection={() => undefined}
        onApplied={onApplied}
      />,
    );

    await screen.findByTestId('batch-tag-browser-group-bar');
    const actionQuick = await screen.findByTestId('batch-quick-tag-11');
    expect(actionQuick.getAttribute('aria-pressed')).toBe('true');

    const aliceQuick = await screen.findByTestId('batch-quick-tag-1');
    expect(aliceQuick.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(aliceQuick);
    await waitFor(() => expect(setMediaTags).toHaveBeenCalledTimes(1));
    expect(setMediaTags).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaIds: ['901'],
        addTagIds: [1],
      }),
    );

    // Clicking a quick pill must NOT pollute batch-tag-input or collapse sibling quick pills
    expect((screen.getByTestId('batch-tag-input') as HTMLInputElement).value).toBe('');
    const secondQuick = await screen.findByTestId('batch-quick-tag-11');
    expect(secondQuick).toBeTruthy();
    fireEvent.click(secondQuick);
    await waitFor(() => expect(setMediaTags).toHaveBeenCalledTimes(2));
    expect(setMediaTags).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mediaIds: ['901'],
        addTagIds: [11],
      }),
    );
  });

  it('MetadataBackfillPanel clears batchTagsInput/tagPickerQuery on focusRequest switch and emits skip decisions for cancelled remote performers on manual edit', async () => {
    const mediaTwo: MediaSearchItem = {
      ...SAMPLE_MEDIA_ITEM,
      mediaId: '902',
      filename: 'FC2-PPV-8888888.mp4',
      title: 'Second Media',
      catalogNumber: 'FC2-PPV-8888888',
      revision: 3,
      tags: [],
    };
    const applyMediaBackfill = vi.fn(async (input: ApplyMediaBackfillInput) => ({
      ok: true as const,
      value: {
        ok: true as const,
        mutationId: 5,
        mediaId: input.mediaId,
        revision: input.expectedRevision + 1,
        addedTagCount: (input.addTagIds?.length ?? 0) + (input.addTagNames?.length ?? 0),
        createdTagCount: 0,
        savedRuleCount: 0,
        media: { ...mediaTwo, revision: input.expectedRevision + 1 },
      },
    }));
    const fetchBackfillMetadata = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true as const,
        media: mediaTwo,
        provider: 'FC2CMADB' as const,
        sourceUrl: 'https://fc2cmadb.com/articles/8888888',
        resolvedCode: 'FC2-PPV-8888888',
        category: 'ok' as const,
        reason: '',
        remote: {
          title: 'Wrong Remote Match',
          writer: 'WrongSeller',
          mediaDate: '2026-01-01',
          actresses: ['WrongActress'],
          candidateTags: [],
        },
        suggested: {
          title: 'Wrong Remote Match',
          catalogNumber: 'FC2-PPV-8888888',
          mediaDate: '2026-01-01',
        },
        candidateTagPreviews: [],
        performers: {
          autoMatched: [],
          pending: [
            {
              rawName: 'WrongActress',
              normalizedName: 'wrongactress',
              reason: 'no_match' as const,
              candidateTags: [],
            },
          ],
        },
      },
    }));
    const ns = {
      searchMedia: vi.fn(async () => ({
        ok: true as const,
        value: { items: [SAMPLE_MEDIA_ITEM, mediaTwo], nextCursor: null, totalMatching: 2, elapsedMs: 1 },
      })),
      getMedia: vi.fn(async (input: { mediaId: string }) => ({
        ok: true as const,
        value: input.mediaId === '902' ? mediaTwo : SAMPLE_MEDIA_ITEM,
      })),
      listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: SAMPLE_TOP_GROUPS })),
      listTags: vi.fn(async (input?: ListTagsInput) => ({
        ok: true as const,
        value: { tags: filterTagsByInput(input), ambiguousAliases: [] },
      })),
      previewTagNames: vi.fn(async () => ({ ok: true as const, value: [] })),
      fetchBackfillMetadata,
      applyMediaBackfill,
    } as unknown as MediaLibraryNamespace;

    const { rerender } = render(
      <MetadataBackfillPanel
        t={tEn}
        mediaLibrary={ns}
        degraded={false}
        topGroups={SAMPLE_TOP_GROUPS}
        focusRequest={{ mediaId: '901', seq: 1 }}
        onApplied={vi.fn()}
      />,
    );

    // Enter unsaved tags text & picker query on Media 901
    fireEvent.click(await screen.findByTestId('backfill-manual-edit-btn'));
    fireEvent.change(await screen.findByTestId('backfill-tags-input'), {
      target: { value: 'UnsentTagA, UnsentTagB' },
    });
    fireEvent.change(screen.getByTestId('backfill-tag-picker-input'), {
      target: { value: 'Alice' },
    });

    // Switch via focusRequest to Media 902 -> both inputs must reset to empty
    rerender(
      <MetadataBackfillPanel
        t={tEn}
        mediaLibrary={ns}
        degraded={false}
        topGroups={SAMPLE_TOP_GROUPS}
        focusRequest={{ mediaId: '902', seq: 2 }}
        onApplied={vi.fn()}
      />,
    );

    // Fetch remote metadata with pending actress -> Cancel -> Edit Manually -> Apply
    await waitFor(() => {
      expect((screen.getByTestId('backfill-code-input') as HTMLInputElement).value).toBe('FC2-PPV-8888888');
    });
    fireEvent.click(screen.getByTestId('backfill-fetch-btn'));
    await screen.findByTestId('backfill-cancel-btn');
    fireEvent.click(screen.getByTestId('backfill-cancel-btn'));

    fireEvent.click(await screen.findByTestId('backfill-manual-edit-btn'));
    expect((await screen.findByTestId('backfill-tags-input') as HTMLInputElement).value).toBe('');
    expect((screen.getByTestId('backfill-tag-picker-input') as HTMLInputElement).value).toBe('');

    fireEvent.click(await screen.findByTestId('backfill-tag-browser-quick-11'));
    fireEvent.click(screen.getByTestId('backfill-apply-btn'));

    await waitFor(() => expect(applyMediaBackfill).toHaveBeenCalledTimes(1));
    expect(applyMediaBackfill).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaId: '902',
        expectedRevision: 3,
        provider: null,
        addTagIds: [11],
        performerDecisions: [{ rawName: 'WrongActress', mode: 'skip' }],
      }),
    );
  });

  it('MediaLibraryPanel renders compact row action labels with full descriptive tooltips in EN and ZH', async () => {
    const spikeStatusValue: SpikeStatus = {
      platform: 'win32',
      nodeVersion: 'v22.0.0',
      nodeSqliteAvailable: true,
      localDataDir: '/tmp/dsh-test',
      localDatabasePath: '/tmp/dsh-test/library.sqlite3',
      spikeOverridePath: '/tmp/dsh-test/m1-spike.json',
      activeUncRoot: '\\\\NAS\\Share',
      roots: [{ rootId: 'nas-main', label: 'NAS Main', canonicalUncRoot: '\\\\NAS\\Share', enabled: true }],
      items: [],
    };
    const overviewValue: LibraryOverview = {
      databasePath: '/tmp/dsh-test/library.sqlite3',
      databaseExists: true,
      schemaVersion: 7,
      activeUncRoot: '\\\\NAS\\Share',
      defaultTagStudioSourcePath: '',
      counts: { mediaFiles: 1, tags: 5, tagAliases: 2, mediaTags: 1, importRuns: 0 },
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
        degraded: false,
        reason: null,
        schemaVersion: 7,
        supportedMaxVersion: 7,
        healthOk: true,
        checkedAt: '2026-12-01T00:00:00.000Z',
      },
      backups: [],
    };
    const ns = {
      spikeStatus: vi.fn(async () => ({ ok: true as const, value: spikeStatusValue })),
      getLibraryOverview: vi.fn(async () => ({ ok: true as const, value: overviewValue })),
      getOpsStatus: vi.fn(async () => ({ ok: true as const, value: opsValue })),
      listTopTagGroups: vi.fn(async () => ({ ok: true as const, value: SAMPLE_TOP_GROUPS })),
      listTags: vi.fn(async (input?: ListTagsInput) => ({
        ok: true as const,
        value: { tags: filterTagsByInput(input), ambiguousAliases: [] },
      })),
      searchMedia: vi.fn(async () => ({
        ok: true as const,
        value: { items: [SAMPLE_MEDIA_ITEM], nextCursor: null, totalMatching: 1, elapsedMs: 2 },
      })),
    } as unknown as MediaLibraryNamespace;

    const { rerender } = render(<MediaLibraryPanel t={tEn} mediaLibrary={ns} />);
    await screen.findByTestId('media-row-901');

    expect(screen.getByTestId('open-media-btn-901').textContent).toBe('Open');
    expect(screen.getByTestId('open-media-btn-901').getAttribute('title')).toBe('Open Default Player');
    expect(screen.getByTestId('reveal-media-btn-901').textContent).toBe('Reveal');
    expect(screen.getByTestId('reveal-media-btn-901').getAttribute('title')).toBe('Reveal in Explorer');
    expect(screen.getByTestId('backfill-media-btn-901').textContent).toBe('Backfill');
    expect(screen.getByTestId('backfill-media-btn-901').getAttribute('title')).toBe('Metadata Backfill');
    expect(screen.getByTestId('move-media-btn-901').textContent).toBe('Move');
    expect(screen.getByTestId('move-media-btn-901').getAttribute('title')).toBe('Move');
    expect(screen.getByTestId('delete-media-btn-901').textContent).toBe('Delete');
    expect(screen.getByTestId('delete-media-btn-901').getAttribute('title')).toBe('Delete');

    rerender(<MediaLibraryPanel t={tZh} mediaLibrary={ns} />);
    expect(screen.getByTestId('open-media-btn-901').textContent).toBe('打开');
    expect(screen.getByTestId('open-media-btn-901').getAttribute('title')).toBe('调用默认播放器打开');
    expect(screen.getByTestId('reveal-media-btn-901').textContent).toBe('定位');
    expect(screen.getByTestId('reveal-media-btn-901').getAttribute('title')).toBe('在资源管理器中定位');
    expect(screen.getByTestId('backfill-media-btn-901').textContent).toBe('补全');
    expect(screen.getByTestId('move-media-btn-901').textContent).toBe('移动');
    expect(screen.getByTestId('delete-media-btn-901').textContent).toBe('删除');
  });
});
