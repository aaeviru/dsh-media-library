// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IngestionPanel } from '../../src/client/IngestionPanel.tsx';
import { en, zh, type MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type {
  FetchedMetadataCandidate,
  FetchIngestionMetadataInput,
  IngestionManifest,
  SpikeStatus,
  StagingFileItem,
} from '../../src/types.ts';

const tEn = (key: MediaLibraryKey): string => en[key];
const tZh = (key: MediaLibraryKey): string => zh[key];

function makeManifest(overrides: Partial<IngestionManifest> & { id: number; filename: string }): IngestionManifest {
  const tempPath = `/tmp/staging/${overrides.filename}`;
  return {
    sourceId: `staging:${overrides.filename}:1024`,
    tempPath,
    targetRootId: 'nas-main',
    targetRelativePath: `ingested/${overrides.filename}`,
    title: `Title for ${overrides.filename}`,
    catalogNumber: 'ABP-576',
    mediaDate: '2026-01-15',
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
    ...overrides,
  };
}

function makeStagingFile(manifest: IngestionManifest): StagingFileItem {
  return {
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
}

function createIngestionMockNamespace(options: {
  readonly manifests: readonly IngestionManifest[];
  readonly files?: readonly StagingFileItem[];
  readonly fetchIngestionMetadata?: (
    input: FetchIngestionMetadataInput,
  ) => Promise<{ ok: true; value: FetchedMetadataCandidate }>;
}) {
  const manifests = [...options.manifests];
  const files = options.files ? [...options.files] : manifests.map(makeStagingFile);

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

  const fetchIngestionMetadata = vi.fn(
    options.fetchIngestionMetadata ??
      (async () => ({
        ok: true as const,
        value: {
          ok: false,
          provider: null,
          category: 'not_found' as const,
          reason: 'HTTP 404',
          sourceUrl: 'https://av-wiki.net/abp-999/',
          title: null,
          writer: null,
          actresses: [],
          mediaDate: null,
          candidateTags: [],
          manifest: null,
        },
      })),
  );

  const ns = {
    spikeStatus: vi.fn(async () => ({ ok: true as const, value: spikeStatusValue })),
    listIngestionManifests: vi.fn(async () => ({ ok: true as const, value: manifests })),
    listIngestionTasks: vi.fn(async () => ({ ok: true as const, value: [] })),
    listPerformerAliases: vi.fn(async () => ({ ok: true as const, value: [] })),
    listPerformerReviewQueue: vi.fn(async () => ({ ok: true as const, value: [] })),
    listTags: vi.fn(async () => ({ ok: true as const, value: { tags: [], ambiguousAliases: [] } })),
    previewTagNames: vi.fn(async () => ({ ok: true as const, value: [] })),
    previewManifestPerformers: vi.fn(async (input: { manifestId: number }) => ({
      ok: true as const,
      value: {
        manifestId: input.manifestId,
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
        elapsedMs: 2,
        files,
        manifests,
      },
    })),
    fetchIngestionMetadata,
  } as unknown as MediaLibraryNamespace;

  return { ns, fetchIngestionMetadata };
}

afterEach(() => {
  cleanup();
});

describe('IngestionPanel metadata source links (Issue #98 B1-B3)', () => {
  it('B1: renders clickable external link for safe http(s) persisted metadataSource in en and zh', async () => {
    const safeManifest = makeManifest({
      id: 101,
      filename: 'ABP-576.mp4',
      metadataSource: '  https://av-wiki.net/abp-576/  ',
    });
    const { ns } = createIngestionMockNamespace({ manifests: [safeManifest] });

    const { rerender } = render(
      <IngestionPanel t={tEn} mediaLibrary={ns} degraded={false} onCommitted={vi.fn()} />,
    );

    fireEvent.click(screen.getByTestId('ingestion-scan-btn'));
    const row = await screen.findByTestId('ingestion-row-101');
    fireEvent.click(row);

    const link = await screen.findByTestId('ingestion-source-link');
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe('https://av-wiki.net/abp-576/');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.textContent).toBe('Open source');
    expect(screen.queryByTestId('ingestion-source-text')).toBeNull();

    rerender(<IngestionPanel t={tZh} mediaLibrary={ns} degraded={false} onCommitted={vi.fn()} />);
    expect(screen.getByTestId('ingestion-source-link').textContent).toBe('打开来源页');
  });

  it('B2: renders inert text with no anchor for unsafe schemes and legacy plain labels', async () => {
    const xssManifest = makeManifest({
      id: 201,
      filename: 'xss-case.mp4',
      metadataSource: 'javascript:alert(1)',
    });
    const fileSchemeManifest = makeManifest({
      id: 202,
      filename: 'file-scheme.mp4',
      metadataSource: 'file:///C:/secret.txt',
    });
    const legacyManifest = makeManifest({
      id: 203,
      filename: 'legacy-case.mp4',
      metadataSource: 'legacy-manual',
    });
    const { ns } = createIngestionMockNamespace({
      manifests: [xssManifest, fileSchemeManifest, legacyManifest],
    });

    render(<IngestionPanel t={tEn} mediaLibrary={ns} degraded={false} onCommitted={vi.fn()} />);

    fireEvent.click(screen.getByTestId('ingestion-scan-btn'));

    fireEvent.click(await screen.findByTestId('ingestion-row-201'));
    const xssSpan = await screen.findByTestId('ingestion-source-text');
    expect(xssSpan.tagName).toBe('SPAN');
    expect(xssSpan.textContent).toBe('(javascript:alert(1))');
    expect(screen.queryByTestId('ingestion-source-link')).toBeNull();
    expect(screen.getByTestId('ingestion-detail').querySelector('a')).toBeNull();

    fireEvent.click(screen.getByTestId('ingestion-row-202'));
    const fileSpan = await screen.findByTestId('ingestion-source-text');
    expect(fileSpan.tagName).toBe('SPAN');
    expect(fileSpan.textContent).toBe('(file:///C:/secret.txt)');
    expect(screen.queryByTestId('ingestion-source-link')).toBeNull();
    expect(screen.getByTestId('ingestion-detail').querySelector('a')).toBeNull();

    fireEvent.click(screen.getByTestId('ingestion-row-203'));
    const legacySpan = await screen.findByTestId('ingestion-source-text');
    expect(legacySpan.tagName).toBe('SPAN');
    expect(legacySpan.textContent).toBe('(legacy-manual)');
    expect(screen.queryByTestId('ingestion-source-link')).toBeNull();
    expect(screen.getByTestId('ingestion-detail').querySelector('a')).toBeNull();
  });

  it('B3: renders clickable error source link for safe failed fetch URL, blocks unsafe/empty URLs, and clears on selection switch', async () => {
    const m1 = makeManifest({
      id: 301,
      filename: 'ABP-999.mp4',
      catalogNumber: 'ABP-999',
      metadataSource: null,
    });
    const m2 = makeManifest({
      id: 302,
      filename: 'ABP-888.mp4',
      catalogNumber: 'ABP-888',
      metadataSource: null,
    });

    const responses: FetchedMetadataCandidate[] = [
      {
        ok: false,
        provider: 'AVWIKI',
        category: 'not_found',
        reason: 'HTTP 404',
        sourceUrl: 'https://av-wiki.net/abp-999/',
        title: null,
        writer: null,
        actresses: [],
        mediaDate: null,
        candidateTags: [],
        manifest: null,
      },
      {
        ok: false,
        provider: 'AVWIKI',
        category: 'not_found',
        reason: 'Unsafe scheme response',
        sourceUrl: 'javascript:alert(1)',
        title: null,
        writer: null,
        actresses: [],
        mediaDate: null,
        candidateTags: [],
        manifest: null,
      },
      {
        ok: false,
        provider: 'AVWIKI',
        category: 'not_found',
        reason: 'Empty source URL response',
        sourceUrl: '',
        title: null,
        writer: null,
        actresses: [],
        mediaDate: null,
        candidateTags: [],
        manifest: null,
      },
    ];
    let callIdx = 0;

    const { ns, fetchIngestionMetadata } = createIngestionMockNamespace({
      manifests: [m1, m2],
      fetchIngestionMetadata: async () => ({
        ok: true as const,
        value: responses[callIdx++]!,
      }),
    });

    render(<IngestionPanel t={tEn} mediaLibrary={ns} degraded={false} onCommitted={vi.fn()} />);

    fireEvent.click(screen.getByTestId('ingestion-scan-btn'));
    fireEvent.click(await screen.findByTestId('ingestion-row-301'));

    fireEvent.click(screen.getByTestId('ingestion-fetch-btn'));
    const errLink = await screen.findByTestId('ingestion-error-source-link');
    expect(errLink.tagName).toBe('A');
    expect(errLink.getAttribute('href')).toBe('https://av-wiki.net/abp-999/');
    expect(errLink.getAttribute('target')).toBe('_blank');
    expect(errLink.getAttribute('rel')).toBe('noopener noreferrer');
    expect(errLink.textContent).toBe('https://av-wiki.net/abp-999/');
    expect(screen.getByTestId('ingestion-error').textContent).toContain('[not_found] HTTP 404');

    // Re-clicking the already-selected row keeps the error source link attached
    fireEvent.click(screen.getByTestId('ingestion-row-301'));
    expect(screen.getByTestId('ingestion-error-source-link').getAttribute('href')).toBe(
      'https://av-wiki.net/abp-999/',
    );

    fireEvent.click(screen.getByTestId('ingestion-row-302'));
    await waitFor(() => {
      expect(screen.queryByTestId('ingestion-error-source-link')).toBeNull();
    });

    fireEvent.click(screen.getByTestId('ingestion-fetch-btn'));
    await waitFor(() => {
      expect(fetchIngestionMetadata).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('ingestion-error').textContent).toContain('Unsafe scheme response');
    });
    expect(screen.queryByTestId('ingestion-error-source-link')).toBeNull();
    expect(screen.getByTestId('ingestion-error').querySelector('a')).toBeNull();

    fireEvent.click(screen.getByTestId('ingestion-fetch-btn'));
    await waitFor(() => {
      expect(fetchIngestionMetadata).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId('ingestion-error').textContent).toContain('Empty source URL response');
    });
    expect(screen.queryByTestId('ingestion-error-source-link')).toBeNull();
    expect(screen.getByTestId('ingestion-error').querySelector('a')).toBeNull();
  });
});
