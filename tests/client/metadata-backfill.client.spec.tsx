// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaLibraryPanel } from '../../src/client/MediaLibraryPanel.tsx';
import { MetadataBackfillPanel } from '../../src/client/MetadataBackfillPanel.tsx';
import {
  appendCandidateTagToDraft,
  buildApplyBackfillInput,
  canApplyBackfillDraft,
  countPendingPerformers,
  createIdleBackfillDraft,
  createReadyBackfillDraft,
  removeCandidateTagFromDraft,
  resolvePerformerDraftItem,
  type ReadyBackfillDraft,
} from '../../src/client/backfill-draft.ts';
import { en, type MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type {
  ApplyMediaBackfillInput,
  ApplyMediaBackfillResult,
  FetchBackfillMetadataInput,
  FetchBackfillMetadataResult,
  LibraryOverview,
  ListTagsResult,
  MediaDetailItem,
  MediaSearchItem,
  NormalTagPreviewEntry,
  OpsStatus,
  SearchMediaInput,
  SearchMediaResult,
  SpikeStatus,
} from '../../src/types.ts';

const t = (key: MediaLibraryKey): string => en[key];

const TAGGED_MEDIA: MediaDetailItem = {
  mediaId: '101',
  id: 101,
  rootId: 'nas-main',
  relativePath: '2026/11/FC2-PPV-1476760-clip.mp4',
  filename: 'FC2-PPV-1476760-clip.mp4',
  extension: '.mp4',
  title: 'Existing Title',
  catalogNumber: 'FC2-PPV-1476760',
  catalogSource: 'filename',
  mediaDate: '2026-11-15',
  dateSource: 'manual',
  addedAt: '2026-11-15T10:00:00.000Z',
  status: 'indexed',
  revision: 4,
  tags: [{ id: 1, name: 'ExistingTag', shorthand: null }],
  textFields: [],
};

const UNTAGGED_MEDIA: MediaDetailItem = {
  mediaId: '102',
  id: 102,
  rootId: 'nas-main',
  relativePath: 'inbox/untitled-clip.mp4',
  filename: 'untitled-clip.mp4',
  extension: '.mp4',
  title: null,
  catalogNumber: null,
  catalogSource: null,
  mediaDate: null,
  dateSource: null,
  addedAt: '2026-11-16T10:00:00.000Z',
  status: 'indexed',
  revision: 2,
  tags: [],
  textFields: [],
};

const SAMPLE_TAG_LIST: ListTagsResult = {
  tags: [
    {
      id: 1,
      name: 'ExistingTag',
      normalizedName: 'existingtag',
      shorthand: null,
      aliases: [],
      mediaCount: 3,
      revision: 1,
      archived: false,
      mergedIntoId: null,
    },
    {
      id: 10,
      name: 'HD',
      normalizedName: 'hd',
      shorthand: null,
      aliases: ['HighDef'],
      mediaCount: 5,
      revision: 1,
      archived: false,
      mergedIntoId: null,
    },
    {
      id: 20,
      name: 'Performer Alpha',
      normalizedName: 'performer alpha',
      shorthand: null,
      aliases: ['Alpha'],
      mediaCount: 2,
      revision: 1,
      archived: false,
      mergedIntoId: null,
    },
    {
      id: 30,
      name: 'Performer Beta',
      normalizedName: 'performer beta',
      shorthand: null,
      aliases: ['Beta'],
      mediaCount: 4,
      revision: 1,
      archived: false,
      mergedIntoId: null,
    },
    {
      id: 40,
      name: 'PickedTag',
      normalizedName: 'pickedtag',
      shorthand: null,
      aliases: [],
      mediaCount: 1,
      revision: 1,
      archived: false,
      mergedIntoId: null,
    },
  ],
  ambiguousAliases: [],
};

function makeFetchSuccess(overrides?: Partial<FetchBackfillMetadataResult>): FetchBackfillMetadataResult {
  return {
    ok: true,
    category: 'ok',
    reason: '',
    provider: 'fc2cmadb',
    sourceUrl: 'https://fc2cmadb.example/videos/2233445',
    resolvedCode: 'FC2-PPV-2233445',
    media: UNTAGGED_MEDIA,
    remote: {
      title: 'Remote FC2 Title',
      writer: 'Creator X',
      mediaDate: '2026-08-20',
      actresses: ['Known Actress', 'Unknown Actress', 'Skip Actress'],
      candidateTags: ['HD', 'HighDef', 'FreshTag'],
    },
    suggested: {
      title: 'Remote FC2 Title',
      catalogNumber: 'FC2-PPV-2233445',
      mediaDate: '2026-08-20',
    },
    candidateTagPreviews: [
      { rawName: 'HD', matchedTagId: 10, matchedTagName: 'HD', matchedVia: 'name' },
      { rawName: 'HighDef', matchedTagId: 10, matchedTagName: 'HD', matchedVia: 'alias' },
      { rawName: 'FreshTag', matchedTagId: null, matchedTagName: null, matchedVia: 'new' },
    ],
    performers: {
      autoMatched: [
        {
          rawName: 'Known Actress',
          normalizedName: 'known actress',
          tagId: 20,
          tagName: 'Performer Alpha',
          alreadyAssigned: false,
          alreadyManual: false,
        },
      ],
      pending: [
        {
          rawName: 'Unknown Actress',
          normalizedName: 'unknown actress',
          reason: 'unknown',
          candidateTags: [{ id: 30, name: 'Performer Beta', kind: 'performer' }],
        },
        {
          rawName: 'Skip Actress',
          normalizedName: 'skip actress',
          reason: 'ambiguous',
          candidateTags: [],
        },
      ],
    },
    ...overrides,
  };
}

function createBackfillMockNamespace(options?: {
  readonly allItems?: readonly MediaDetailItem[];
  readonly degraded?: boolean;
  readonly fetchBackfillMetadata?: (
    input: FetchBackfillMetadataInput,
  ) => Promise<{ ok: true; value: FetchBackfillMetadataResult }>;
  readonly applyMediaBackfill?: (
    input: ApplyMediaBackfillInput,
  ) => Promise<{ ok: true; value: ApplyMediaBackfillResult }>;
  readonly previewTagNames?: (input: {
    readonly names: readonly string[];
  }) => Promise<{ ok: true; value: NormalTagPreviewEntry[] }>;
}) {
  const details = new Map<string, MediaDetailItem>();
  for (const item of options?.allItems ?? [TAGGED_MEDIA, UNTAGGED_MEDIA]) {
    details.set(item.mediaId, item);
  }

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
    counts: {
      mediaFiles: details.size,
      tags: SAMPLE_TAG_LIST.tags.length,
      tagAliases: 3,
      mediaTags: 1,
      importRuns: 0,
    },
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
      degraded: options?.degraded ?? false,
      reason: options?.degraded ? 'Read-only check failed' : null,
      schemaVersion: 7,
      supportedMaxVersion: 7,
      healthOk: !options?.degraded,
      checkedAt: '2026-12-01T00:00:00.000Z',
    },
    backups: [],
  };

  const searchMedia = vi.fn(
    async (input?: SearchMediaInput): Promise<{ ok: true; value: SearchMediaResult }> => {
      let rows: MediaSearchItem[] = [...details.values()];
      if (input?.untaggedOnly) {
        rows = rows.filter((item) => item.tags.length === 0);
      }
      if (input?.text) {
        const needle = input.text.toLowerCase();
        rows = rows.filter(
          (item) =>
            item.filename.toLowerCase().includes(needle) ||
            (item.title?.toLowerCase().includes(needle) ?? false) ||
            (item.catalogNumber?.toLowerCase().includes(needle) ?? false),
        );
      }
      return {
        ok: true,
        value: {
          items: rows,
          nextCursor: null,
          totalMatching: rows.length,
          elapsedMs: 1.2,
          resolvedTagIds: [],
          unresolvedTagQueries: [],
          ambiguousAliases: [],
        },
      };
    },
  );

  const getMedia = vi.fn(async (input: { mediaId: string }) => ({
    ok: true as const,
    value: details.get(input.mediaId) ?? null,
  }));

  const listTags = vi.fn(async (input?: { query?: string }) => {
    const q = input?.query?.trim().toLowerCase() ?? '';
    const filtered = q
      ? SAMPLE_TAG_LIST.tags.filter(
          (tag) =>
            tag.name.toLowerCase().includes(q) ||
            tag.aliases.some((alias) => alias.toLowerCase().includes(q)),
        )
      : SAMPLE_TAG_LIST.tags;
    return {
      ok: true as const,
      value: { tags: filtered, ambiguousAliases: [] },
    };
  });

  const previewTagNames = vi.fn(
    options?.previewTagNames ??
      (async (input: { readonly names: readonly string[] }) => ({
        ok: true as const,
        value: input.names.map((rawName): NormalTagPreviewEntry => {
          const norm = rawName.trim().toLowerCase();
          const byName = SAMPLE_TAG_LIST.tags.find((tg) => tg.normalizedName === norm);
          if (byName) {
            return { rawName, matchedTagId: byName.id, matchedTagName: byName.name, matchedVia: 'name' };
          }
          const byAlias = SAMPLE_TAG_LIST.tags.find((tg) =>
            tg.aliases.some((a) => a.toLowerCase() === norm),
          );
          if (byAlias) {
            return { rawName, matchedTagId: byAlias.id, matchedTagName: byAlias.name, matchedVia: 'alias' };
          }
          return { rawName, matchedTagId: null, matchedTagName: null, matchedVia: 'new' };
        }),
      })),
  );

  const fetchBackfillMetadata = vi.fn(
    options?.fetchBackfillMetadata ??
      (async (input: FetchBackfillMetadataInput) => {
        const target = details.get(input.mediaId) ?? UNTAGGED_MEDIA;
        return {
          ok: true as const,
          value: makeFetchSuccess({ media: target }),
        };
      }),
  );

  const applyMediaBackfill = vi.fn(
    options?.applyMediaBackfill ??
      (async (input: ApplyMediaBackfillInput) => {
        const existing = details.get(input.mediaId) ?? UNTAGGED_MEDIA;
        const updated: MediaDetailItem = {
          ...existing,
          title: input.title ?? existing.title,
          mediaDate: input.mediaDate ?? existing.mediaDate,
          catalogNumber: input.catalogNumber ?? existing.catalogNumber,
          revision: existing.revision + 1,
          tags: [
            ...existing.tags,
            { id: 10, name: 'HD', shorthand: null },
            { id: 40, name: 'PickedTag', shorthand: null },
          ],
        };
        details.set(updated.mediaId, updated);
        return {
          ok: true as const,
          value: {
            ok: true as const,
            mutationId: 901,
            mediaId: updated.mediaId,
            revision: updated.revision,
            addedTagCount: 2,
            createdTagIds: [99],
            rememberedAliases: 1,
            media: updated,
          },
        };
      }),
  );

  const ns = {
    spikeStatus: vi.fn(async () => ({ ok: true as const, value: spikeStatusValue })),
    getLibraryOverview: vi.fn(async () => ({ ok: true as const, value: overviewValue })),
    getOpsStatus: vi.fn(async () => ({ ok: true as const, value: opsValue })),
    listTags,
    searchMedia,
    getMedia,
    previewTagNames,
    fetchBackfillMetadata,
    applyMediaBackfill,
    openMedia: vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, mediaId: '101', action: 'open' as const, resolvedUncPath: '\\\\NAS\\Share\\a.mp4', elapsedMs: 1 },
    })),
    revealMedia: vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, mediaId: '101', action: 'reveal' as const, resolvedUncPath: '\\\\NAS\\Share\\a.mp4', elapsedMs: 1 },
    })),
  } as unknown as MediaLibraryNamespace;

  return {
    ns,
    searchMedia,
    getMedia,
    listTags,
    previewTagNames,
    fetchBackfillMetadata,
    applyMediaBackfill,
  };
}

afterEach(() => {
  cleanup();
});

describe('backfill-draft pure state machine (Issue #66)', () => {
  it('prefills FC2 code from catalog/filename/path/title and falls back cleanly', () => {
    const fromFilename = createIdleBackfillDraft(TAGGED_MEDIA);
    expect(fromFilename).toEqual({
      phase: 'idle',
      mediaId: '101',
      codeInput: 'FC2-PPV-1476760',
    });

    const none = createIdleBackfillDraft(UNTAGGED_MEDIA);
    expect(none).toEqual({
      phase: 'idle',
      mediaId: '102',
      codeInput: '',
    });
  });

  it('prefills standard maker codes, zero-pads <3 digits, promotes part suffix, prioritizes FC2, and skips ignored/uncensored codes', () => {
    expect(
      createIdleBackfillDraft({
        mediaId: '201',
        catalogNumber: null,
        filename: 'ABP-576-sample.mp4',
        relativePath: 'inbox/ABP-576-sample.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '201', codeInput: 'ABP-576' });

    expect(
      createIdleBackfillDraft({
        mediaId: '202',
        catalogNumber: 'ABP-76',
        filename: 'clip.mp4',
        relativePath: 'inbox/clip.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '202', codeInput: 'ABP-076' });

    expect(
      createIdleBackfillDraft({
        mediaId: '203',
        catalogNumber: 'ABP-576',
        filename: 'ABP-576-1.mp4',
        relativePath: 'inbox/ABP-576-1.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '203', codeInput: 'ABP-576' });

    expect(
      createIdleBackfillDraft({
        mediaId: '203b',
        catalogNumber: null,
        filename: 'ABP-576-1.mp4',
        relativePath: 'inbox/ABP-576-1.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '203b', codeInput: 'ABP-576-1' });

    expect(
      createIdleBackfillDraft({
        mediaId: '204',
        catalogNumber: null,
        filename: 'SSIS-999.mp4',
        relativePath: 'inbox/SSIS-999.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '204', codeInput: 'SSIS-999' });

    expect(
      createIdleBackfillDraft({
        mediaId: '205',
        catalogNumber: null,
        filename: 'untitled.mp4',
        relativePath: 'studio/SSIS-999/untitled.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '205', codeInput: 'SSIS-999' });

    expect(
      createIdleBackfillDraft({
        mediaId: '206',
        catalogNumber: null,
        filename: 'untitled.mp4',
        relativePath: 'inbox/untitled.mp4',
        title: 'Special Release SSIS-999 Full',
      }),
    ).toEqual({ phase: 'idle', mediaId: '206', codeInput: 'SSIS-999' });

    expect(
      createIdleBackfillDraft({
        mediaId: '207',
        catalogNumber: null,
        filename: 'ABP-576_FC2-PPV-1476760.mp4',
        relativePath: 'inbox/ABP-576_FC2-PPV-1476760.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '207', codeInput: 'FC2-PPV-1476760' });

    expect(
      createIdleBackfillDraft({
        mediaId: '208',
        catalogNumber: null,
        filename: '1080P-001.mp4',
        relativePath: 'inbox/1080P-001.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '208', codeInput: '' });

    expect(
      createIdleBackfillDraft({
        mediaId: '209',
        catalogNumber: null,
        filename: '061315_01-10mu.mp4',
        relativePath: 'inbox/061315_01-10mu.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '209', codeInput: '' });

    expect(
      createIdleBackfillDraft({
        mediaId: '210',
        catalogNumber: null,
        filename: 'OLM-344E.mp4',
        relativePath: 'inbox/OLM-344E.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '210', codeInput: 'OLM-344E' });

    expect(
      createIdleBackfillDraft({
        mediaId: '211',
        catalogNumber: null,
        filename: 'OLM-344E-1.mp4',
        relativePath: 'inbox/OLM-344E-1.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '211', codeInput: 'OLM-344E-1' });

    expect(
      createIdleBackfillDraft({
        mediaId: '212',
        catalogNumber: null,
        filename: 'OLM-344EX.mp4',
        relativePath: 'inbox/OLM-344EX.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '212', codeInput: '' });

    expect(
      createIdleBackfillDraft({
        mediaId: '213',
        catalogNumber: null,
        filename: 'OLM-344EX-1.mp4',
        relativePath: 'inbox/OLM-344EX-1.mp4',
        title: null,
      }),
    ).toEqual({ phase: 'idle', mediaId: '213', codeInput: '' });
  });

  it('transitions ready draft, enforces pending performer gate, supports reset, and builds exact Apply payload', () => {
    const draft = createReadyBackfillDraft('2233445', makeFetchSuccess());
    expect(draft.phase).toBe('ready');
    const ready = draft as ReadyBackfillDraft;

    expect(countPendingPerformers(ready)).toBe(2);
    expect(canApplyBackfillDraft(ready, false, false)).toBe(false);

    // Resolve first pending performer via bind_existing
    const step1 = resolvePerformerDraftItem(ready, 'unknown actress', {
      mode: 'bind_existing',
      tagId: 30,
      tagName: 'Performer Beta',
      rememberRule: true,
      rulePolicy: 'auto',
    });
    expect(countPendingPerformers(step1)).toBe(1);
    expect(canApplyBackfillDraft(step1, false, false)).toBe(false);

    // Resolve second pending performer via skip
    const step2 = resolvePerformerDraftItem(step1, 'skip actress', { mode: 'skip' });
    expect(countPendingPerformers(step2)).toBe(0);
    expect(canApplyBackfillDraft(step2, false, false)).toBe(true);
    expect(canApplyBackfillDraft(step2, true, false)).toBe(false);
    expect(canApplyBackfillDraft(step2, false, true)).toBe(false);

    // Resetting a resolved pending performer returns it to pending and re-blocks Apply
    const resetStep = resolvePerformerDraftItem(step2, 'skip actress', { mode: 'reset' });
    expect(countPendingPerformers(resetStep)).toBe(1);
    expect(canApplyBackfillDraft(resetStep, false, false)).toBe(false);

    // Resolve again with create_performer_tag and append/remove tags with dedup
    const step3 = resolvePerformerDraftItem(resetStep, 'skip actress', {
      mode: 'create_performer_tag',
      newTagName: 'New Performer Name',
      rememberRule: true,
      rulePolicy: 'always_ask',
    });
    const withExistingIgnored = appendCandidateTagToDraft(step3, 'ExistingTag', TAGGED_MEDIA.tags, {
      rawName: 'ExistingTag',
      matchedTagId: 1,
      matchedTagName: 'ExistingTag',
      matchedVia: 'name',
    });
    expect(withExistingIgnored.candidateTagNames).toEqual(['HD', 'HighDef', 'FreshTag']);

    const withPicked = appendCandidateTagToDraft(step3, 'PickedTag', UNTAGGED_MEDIA.tags, {
      rawName: 'PickedTag',
      matchedTagId: 40,
      matchedTagName: 'PickedTag',
      matchedVia: 'name',
    });
    const afterRemove = removeCandidateTagFromDraft(withPicked, 1); // removes 'HighDef'
    expect(afterRemove.candidateTagNames).toEqual(['HD', 'FreshTag', 'PickedTag']);

    const payload = buildApplyBackfillInput(afterRemove);
    expect(payload).toEqual({
      mediaId: '102',
      expectedRevision: 2,
      provider: 'fc2cmadb',
      sourceUrl: 'https://fc2cmadb.example/videos/2233445',
      title: 'Remote FC2 Title',
      mediaDate: '2026-08-20',
      catalogNumber: 'FC2-PPV-2233445',
      addTagIds: [10, 40],
      addTagNames: ['FreshTag'],
      performerDecisions: [
        { rawName: 'Known Actress', mode: 'auto', tagId: 20 },
        {
          rawName: 'Unknown Actress',
          mode: 'bind_existing',
          tagId: 30,
          rememberRule: true,
          rulePolicy: 'auto',
        },
        {
          rawName: 'Skip Actress',
          mode: 'create_performer_tag',
          newTagName: 'New Performer Name',
          rememberRule: true,
          rulePolicy: 'always_ask',
        },
      ],
    });

    // Alias previewed as matchedTagId=10 submits tagId=10 (not alias text) so remapping the alias cannot attach another tag
    const aliasPayload = buildApplyBackfillInput(step3);
    expect(aliasPayload.addTagIds).toEqual([10]);
    expect(aliasPayload.addTagNames).toEqual(['FreshTag']);
  });

  it('produces an error phase when fetch fails', () => {
    const errDraft = createReadyBackfillDraft('9999999', {
      ok: false,
      category: 'not_found',
      reason: 'Video not found on providers',
      provider: null,
      sourceUrl: 'https://fc2cmadb.example/videos/9999999',
      resolvedCode: 'FC2-PPV-9999999',
      media: UNTAGGED_MEDIA,
      remote: null,
      suggested: null,
      candidateTagPreviews: [],
      performers: { autoMatched: [], pending: [] },
    });
    expect(errDraft).toEqual({
      phase: 'error',
      mediaId: '102',
      codeInput: '9999999',
      category: 'not_found',
      reason: 'Video not found on providers',
      sourceUrl: 'https://fc2cmadb.example/videos/9999999',
    });
  });
});

describe('MediaLibraryPanel untaggedOnly filter & Backfill quick-jump (Issue #66 B1-B2)', () => {
  it('toggles untaggedOnly in Media Library, preserves across sort, and resets cleanly', async () => {
    const { ns, searchMedia } = createBackfillMockNamespace();
    render(<MediaLibraryPanel t={t} mediaLibrary={ns} />);

    // Ensure Library tab is active
    fireEvent.click(screen.getByTestId('tab-library-btn'));
    await screen.findByTestId('media-row-101');

    const toggleBtn = screen.getByTestId('untagged-only-toggle-btn');
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
      expect(searchMedia.mock.calls.at(-1)?.[0]).toMatchObject({ untaggedOnly: true });
    });

    // Sort change preserves untaggedOnly
    fireEvent.click(screen.getByTestId('sort-field-filename'));
    await waitFor(() => {
      expect(searchMedia.mock.calls.at(-1)?.[0]).toMatchObject({
        untaggedOnly: true,
        sortBy: 'filename',
      });
    });

    // Reset clears untaggedOnly
    fireEvent.click(screen.getByTestId('search-reset-btn'));
    await waitFor(() => {
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
      expect(searchMedia.mock.calls.at(-1)?.[0]?.untaggedOnly).toBeUndefined();
    });
  });

  it('quick-jumps from row inline button and context menu to Backfill tab, pinning even tagged items', async () => {
    const { ns, getMedia } = createBackfillMockNamespace();
    render(<MediaLibraryPanel t={t} mediaLibrary={ns} />);

    fireEvent.click(screen.getByTestId('tab-library-btn'));
    await screen.findByTestId('backfill-media-btn-101');

    // Inline row button jump for tagged media #101
    fireEvent.click(screen.getByTestId('backfill-media-btn-101'));

    await waitFor(() => {
      expect(screen.getByTestId('backfill-panel')).toBeTruthy();
      expect(screen.getByTestId('library-main-view').hasAttribute('hidden')).toBe(true);
      expect(screen.getByTestId('toggle-backfill-panel-btn').getAttribute('aria-selected')).toBe('true');
    });

    // Backfill untaggedOnly defaults ON, yet tagged item #101 is pinned & selected via getMedia
    expect(screen.getByTestId('backfill-untagged-toggle').getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => {
      expect(getMedia).toHaveBeenCalledWith({ mediaId: '101' });
      expect(screen.getByTestId('backfill-row-101').getAttribute('aria-current')).toBe('true');
      expect((screen.getByTestId('backfill-code-input') as HTMLInputElement).value).toBe('FC2-PPV-1476760');
    });

    // Return to Library and jump via right-click context menu for untagged media #102
    fireEvent.click(screen.getByTestId('tab-library-btn'));
    expect(screen.getByTestId('library-main-view').hasAttribute('hidden')).toBe(false);

    fireEvent.contextMenu(screen.getByTestId('media-row-102'), { clientX: 60, clientY: 60 });
    fireEvent.click(screen.getByTestId('ctx-backfill-media'));

    await waitFor(() => {
      expect(screen.getByTestId('backfill-row-102').getAttribute('aria-current')).toBe('true');
      expect(getMedia).toHaveBeenCalledWith({ mediaId: '102' });
    });

    // Selecting another row or searching clears a previously pinned tagged shortcut target
    fireEvent.click(screen.getByTestId('tab-library-btn'));
    fireEvent.click(screen.getByTestId('backfill-media-btn-101'));
    await screen.findByTestId('backfill-row-101');
    fireEvent.click(screen.getByTestId('backfill-row-102'));
    await waitFor(() => {
      expect(screen.queryByTestId('backfill-row-101')).toBeNull();
    });
    fireEvent.change(screen.getByTestId('backfill-search-input'), { target: { value: 'no-such-video-xyz' } });
    fireEvent.keyDown(screen.getByTestId('backfill-search-input'), { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('backfill-empty-list')).toBeTruthy();
      expect(screen.queryByTestId('backfill-row-101')).toBeNull();
    });
  });
});

describe('MetadataBackfillPanel Human Review Gate (Issue #66 B3-B8)', () => {
  it('runs full manual code fetch, tag preview/edit, performer resolution gate, cancel, and apply', async () => {
    const onApplied = vi.fn();
    const { ns, fetchBackfillMetadata, applyMediaBackfill, searchMedia } =
      createBackfillMockNamespace();

    render(
      <MetadataBackfillPanel
        t={t}
        mediaLibrary={ns}
        degraded={false}
        focusRequest={null}
        onApplied={onApplied}
      />,
    );

    // Default untaggedOnly ON loads only media #102
    expect(screen.getByTestId('backfill-untagged-toggle').getAttribute('aria-pressed')).toBe('true');
    const row102 = await screen.findByTestId('backfill-row-102');
    expect(screen.queryByTestId('backfill-row-101')).toBeNull();
    expect(searchMedia).toHaveBeenCalledWith(expect.objectContaining({ untaggedOnly: true }));

    fireEvent.click(row102);

    // Manual FC2 override fetch
    fireEvent.change(screen.getByTestId('backfill-code-input'), { target: { value: '2233445' } });
    fireEvent.click(screen.getByTestId('backfill-fetch-btn'));

    await waitFor(() => {
      expect(fetchBackfillMetadata).toHaveBeenCalledWith({
        mediaId: '102',
        catalogCodeOverride: '2233445',
      });
      expect(screen.getByTestId('backfill-candidate-tags')).toBeTruthy();
    });

    // Verify existing tags section + candidate badge match states (name / alias / new)
    expect(screen.getByTestId('backfill-existing-tags').textContent).toContain(en.backfillNoExistingTags);
    const candidateBox = screen.getByTestId('backfill-candidate-tags');
    expect(candidateBox.querySelector('[data-tag-name="HD"]')?.getAttribute('data-match-state')).toBe('name');
    expect(candidateBox.querySelector('[data-tag-name="HighDef"]')?.getAttribute('data-match-state')).toBe('alias');
    expect(candidateBox.querySelector('[data-tag-name="FreshTag"]')?.getAttribute('data-match-state')).toBe('new');

    // Remove HighDef via × button
    fireEvent.click(screen.getByTestId('backfill-remove-tag-1'));
    expect(candidateBox.querySelector('[data-tag-name="HighDef"]')).toBeNull();

    // Add PickedTag via TagPicker
    const pickerInput = screen.getByTestId('backfill-tag-picker-input');
    fireEvent.focus(pickerInput);
    fireEvent.change(pickerInput, { target: { value: 'Picked' } });
    const pickedOption = await screen.findByTestId('backfill-tag-picker-option-40');
    fireEvent.click(pickedOption);
    expect(candidateBox.querySelector('[data-tag-name="PickedTag"]')?.getAttribute('data-match-state')).toBe('name');

    // Pending performers block Apply
    const applyBtn = screen.getByTestId('backfill-apply-btn') as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);
    expect(screen.getByTestId('backfill-pending-gate')).toBeTruthy();

    // Cancel discards draft cleanly without any DB write
    fireEvent.click(screen.getByTestId('backfill-cancel-btn'));
    expect(screen.queryByTestId('backfill-candidate-tags')).toBeNull();
    expect(applyMediaBackfill).not.toHaveBeenCalled();

    // Refetch to complete the Apply path
    fireEvent.click(screen.getByTestId('backfill-fetch-btn'));
    await screen.findByTestId('backfill-performer-section');

    // Edit title & date
    fireEvent.change(screen.getByTestId('backfill-title-input'), { target: { value: 'Reviewed FC2 Title' } });
    fireEvent.change(screen.getByTestId('backfill-date-input'), { target: { value: '2026-08-21' } });

    // Resolve pending performer 1 (Unknown Actress) by binding pre-selected candidate #30 with rememberRule
    fireEvent.click(screen.getByTestId('backfill-perf-bind-btn-unknown actress'));
    expect(screen.getByTestId('backfill-performer-chip-unknown actress').getAttribute('data-performer-status')).toBe('bound');

    // Resolve pending performer 2 (Skip Actress) via skip
    fireEvent.click(screen.getByTestId('backfill-perf-skip-btn-skip actress'));
    expect(screen.getByTestId('backfill-performer-chip-skip actress').getAttribute('data-performer-status')).toBe('skipped');

    // Gate clears and Apply button unlocks (still zero DB writes before clicking Apply!)
    expect(screen.queryByTestId('backfill-pending-gate')).toBeNull();
    expect(applyMediaBackfill).not.toHaveBeenCalled();
    expect((screen.getByTestId('backfill-apply-btn') as HTMLButtonElement).disabled).toBe(false);

    // Apply Backfill
    fireEvent.click(screen.getByTestId('backfill-apply-btn'));
    await waitFor(() => {
      expect(applyMediaBackfill).toHaveBeenCalledTimes(1);
    });
    expect(applyMediaBackfill).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaId: '102',
        expectedRevision: 2,
        title: 'Reviewed FC2 Title',
        mediaDate: '2026-08-21',
        catalogNumber: 'FC2-PPV-2233445',
        performerDecisions: [
          { rawName: 'Known Actress', mode: 'auto', tagId: 20 },
          {
            rawName: 'Unknown Actress',
            mode: 'bind_existing',
            tagId: 30,
            rememberRule: true,
            rulePolicy: 'auto',
          },
          { rawName: 'Skip Actress', mode: 'skip' },
        ],
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId('backfill-message')).toBeTruthy();
      expect(onApplied).toHaveBeenCalledTimes(1);
    });
  });

  it('shows remote error cards for not_found / auth_or_blocked and preserves draft on REVISION_CONFLICT', async () => {
    let fetchMode: 'not_found' | 'auth_or_blocked' | 'ready' = 'not_found';
    const { ns } = createBackfillMockNamespace({
      fetchBackfillMetadata: async () => {
        if (fetchMode === 'not_found') {
          return {
            ok: true,
            value: {
              ok: false,
              category: 'not_found',
              reason: 'No match on FC2CMADB or FC2PPVDB',
              provider: null,
              sourceUrl: 'https://fc2cmadb.example/videos/1111111',
              resolvedCode: 'FC2-PPV-1111111',
              media: UNTAGGED_MEDIA,
              remote: null,
              suggested: null,
              candidateTagPreviews: [],
              performers: { autoMatched: [], pending: [] },
            },
          };
        }
        if (fetchMode === 'auth_or_blocked') {
          return {
            ok: true,
            value: {
              ok: false,
              category: 'auth_or_blocked',
              reason: 'HTTP 403 blocked by provider',
              provider: null,
              sourceUrl: 'https://fc2ppvdb.example/articles/1111111',
              resolvedCode: 'FC2-PPV-1111111',
              media: UNTAGGED_MEDIA,
              remote: null,
              suggested: null,
              candidateTagPreviews: [],
              performers: { autoMatched: [], pending: [] },
            },
          };
        }
        return {
          ok: true,
          value: makeFetchSuccess({
            performers: { autoMatched: [], pending: [] },
          }),
        };
      },
      applyMediaBackfill: async () => ({
        ok: true,
        value: {
          ok: false,
          code: 'REVISION_CONFLICT',
          message: 'Expected rev 2, current rev 3',
          failures: [],
        },
      }),
    });

    render(
      <MetadataBackfillPanel
        t={t}
        mediaLibrary={ns}
        degraded={false}
        focusRequest={null}
        onApplied={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByTestId('backfill-row-102'));
    fireEvent.change(screen.getByTestId('backfill-code-input'), { target: { value: '1111111' } });
    fireEvent.click(screen.getByTestId('backfill-fetch-btn'));

    const errCard = await screen.findByTestId('backfill-fetch-error');
    expect(errCard.textContent).toContain('not_found');
    expect(errCard.querySelector('a')?.getAttribute('href')).toBe('https://fc2cmadb.example/videos/1111111');

    // auth_or_blocked card
    fetchMode = 'auth_or_blocked';
    fireEvent.click(screen.getByTestId('backfill-fetch-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('backfill-fetch-error').textContent).toContain('auth_or_blocked');
    });

    // REVISION_CONFLICT keeps draft open so user doesn't lose edits
    fetchMode = 'ready';
    fireEvent.click(screen.getByTestId('backfill-fetch-btn'));
    await screen.findByTestId('backfill-title-input');
    fireEvent.change(screen.getByTestId('backfill-title-input'), { target: { value: 'Unsaved User Title' } });
    fireEvent.click(screen.getByTestId('backfill-apply-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('backfill-error').textContent).toContain('Expected rev 2, current rev 3');
    });
    expect((screen.getByTestId('backfill-title-input') as HTMLInputElement).value).toBe('Unsaved User Title');
  });

  it('disables Apply in degraded read-only mode even with zero pending performers', async () => {
    const { ns } = createBackfillMockNamespace({
      degraded: true,
      fetchBackfillMetadata: async () => ({
        ok: true,
        value: makeFetchSuccess({ performers: { autoMatched: [], pending: [] } }),
      }),
    });

    render(
      <MetadataBackfillPanel
        t={t}
        mediaLibrary={ns}
        degraded={true}
        focusRequest={null}
        onApplied={vi.fn()}
      />,
    );

    expect(screen.getByTestId('backfill-degraded-banner')).toBeTruthy();
    fireEvent.click(await screen.findByTestId('backfill-row-102'));
    fireEvent.change(screen.getByTestId('backfill-code-input'), { target: { value: '2233445' } });
    fireEvent.click(screen.getByTestId('backfill-fetch-btn'));

    const applyBtn = (await screen.findByTestId('backfill-apply-btn')) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);
  });

  it('prefills ABP-576, displays AVWIKI badge and source link, enforces Human Review Gate, and submits AVWIKI apply payload', async () => {
    const avWikiMedia: MediaDetailItem = {
      mediaId: '103',
      id: 103,
      rootId: 'nas-main',
      relativePath: 'inbox/ABP-576-sample.mp4',
      filename: 'ABP-576-sample.mp4',
      extension: '.mp4',
      title: null,
      catalogNumber: null,
      catalogSource: null,
      mediaDate: null,
      dateSource: null,
      addedAt: '2026-11-17T10:00:00.000Z',
      status: 'indexed',
      revision: 1,
      tags: [],
      textFields: [],
    };
    const avWikiSourceUrl = 'https://av-wiki.net/abp-576/';
    const onApplied = vi.fn();
    const { ns, fetchBackfillMetadata, applyMediaBackfill } = createBackfillMockNamespace({
      allItems: [avWikiMedia],
      fetchBackfillMetadata: async () => ({
        ok: true,
        value: {
          ok: true,
          category: 'ok',
          reason: '',
          provider: 'AVWIKI',
          sourceUrl: avWikiSourceUrl,
          resolvedCode: 'ABP-576',
          media: avWikiMedia,
          remote: {
            title: 'AV-WIKI Sample Title',
            writer: 'Prestige',
            mediaDate: '2024-06-15',
            actresses: ['Known Actress', 'Pending AvWiki Actress'],
            candidateTags: ['Known Actress', 'Pending AvWiki Actress', 'Prestige'],
          },
          suggested: {
            title: 'AV-WIKI Sample Title',
            catalogNumber: 'ABP-576',
            mediaDate: '2024-06-15',
          },
          candidateTagPreviews: [
            { rawName: 'Prestige', matchedTagId: null, matchedTagName: null, matchedVia: 'new' },
          ],
          performers: {
            autoMatched: [
              {
                rawName: 'Known Actress',
                normalizedName: 'known actress',
                tagId: 20,
                tagName: 'Performer Alpha',
                alreadyAssigned: false,
                alreadyManual: false,
              },
            ],
            pending: [
              {
                rawName: 'Pending AvWiki Actress',
                normalizedName: 'pending avwiki actress',
                reason: 'unknown',
                candidateTags: [],
              },
            ],
          },
        },
      }),
    });

    render(
      <MetadataBackfillPanel
        t={t}
        mediaLibrary={ns}
        degraded={false}
        focusRequest={null}
        onApplied={onApplied}
      />,
    );

    fireEvent.click(await screen.findByTestId('backfill-row-103'));
    expect((screen.getByTestId('backfill-code-input') as HTMLInputElement).value).toBe('ABP-576');

    fireEvent.click(screen.getByTestId('backfill-fetch-btn'));
    await waitFor(() => {
      expect(fetchBackfillMetadata).toHaveBeenCalledWith({
        mediaId: '103',
        catalogCodeOverride: 'ABP-576',
      });
      expect(screen.getByTestId('backfill-provider-badge').textContent).toBe('AVWIKI');
    });

    const sourceLink = screen.getByTestId('backfill-source-link') as HTMLAnchorElement;
    expect(sourceLink.getAttribute('href')).toBe(avWikiSourceUrl);
    expect(screen.getByTestId('backfill-pending-gate')).toBeTruthy();
    expect((screen.getByTestId('backfill-apply-btn') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId('backfill-perf-create-btn-pending avwiki actress'));
    expect(screen.queryByTestId('backfill-pending-gate')).toBeNull();
    expect((screen.getByTestId('backfill-apply-btn') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('backfill-apply-btn'));
    await waitFor(() => {
      expect(applyMediaBackfill).toHaveBeenCalledTimes(1);
    });
    expect(applyMediaBackfill).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaId: '103',
        expectedRevision: 1,
        provider: 'AVWIKI',
        sourceUrl: avWikiSourceUrl,
        title: 'AV-WIKI Sample Title',
        mediaDate: '2024-06-15',
        catalogNumber: 'ABP-576',
        addTagNames: ['Prestige'],
        performerDecisions: [
          { rawName: 'Known Actress', mode: 'auto', tagId: 20 },
          {
            rawName: 'Pending AvWiki Actress',
            mode: 'create_performer_tag',
            newTagName: 'Pending AvWiki Actress',
            rememberRule: true,
            rulePolicy: 'auto',
          },
        ],
      }),
    );
    await waitFor(() => {
      expect(onApplied).toHaveBeenCalledTimes(1);
    });
  });
});
