// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSafeHttpUrl } from '../../src/client/safe-http-url.ts';
import {
  DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS,
  useLiveTagPreview,
  type UseLiveTagPreviewResult,
} from '../../src/client/useLiveTagPreview.ts';
import type { NormalTagPreviewEntry } from '../../src/types.ts';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('isSafeHttpUrl', () => {
  it('accepts valid http and https URLs with optional surrounding whitespace', () => {
    expect(isSafeHttpUrl('https://av-wiki.net/abp-576/')).toBe(true);
    expect(isSafeHttpUrl('  https://fc2cmadb.com/articles/4512345  ')).toBe(true);
    expect(isSafeHttpUrl('http://127.0.0.1:3199/articles/4512345')).toBe(true);
    expect(isSafeHttpUrl('HTTPS://EXAMPLE.COM/path?a=1#frag')).toBe(true);
  });

  it('rejects non-http schemes, scheme-relative, malformed, blank, and non-string values', () => {
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('JAVASCRIPT:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('file:///C:/secret.txt')).toBe(false);
    expect(isSafeHttpUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeHttpUrl('//example.com/path')).toBe(false);
    expect(isSafeHttpUrl('https:bad.example')).toBe(false);
    expect(isSafeHttpUrl('https://')).toBe(false);
    expect(isSafeHttpUrl('http:///')).toBe(false);
    expect(isSafeHttpUrl('legacy-manual')).toBe(false);
    expect(isSafeHttpUrl('')).toBe(false);
    expect(isSafeHttpUrl('   ')).toBe(false);
    expect(isSafeHttpUrl(null)).toBe(false);
    expect(isSafeHttpUrl(undefined)).toBe(false);
  });
});

interface PreviewRpcResult {
  readonly ok: boolean;
  readonly value?: NormalTagPreviewEntry[];
  readonly error?: { readonly message: string };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useLiveTagPreview', () => {
  it('short-circuits on null scope or empty/blank tag list without calling RPC', () => {
    vi.useFakeTimers();
    const previewTagNames = vi.fn(async () => ({ ok: true as const, value: [] }));
    let latest!: UseLiveTagPreviewResult;

    function Harness(props: { scopeKey: string | null; tagNames: readonly string[] }) {
      latest = useLiveTagPreview({
        mediaLibrary: { previewTagNames } as never,
        scopeKey: props.scopeKey,
        tagNames: props.tagNames,
      });
      return null;
    }

    const { rerender } = render(<Harness scopeKey={null} tagNames={['HD']} />);
    act(() => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS * 2);
    });
    expect(previewTagNames).not.toHaveBeenCalled();
    expect(latest.liveState).toEqual({ status: 'idle', requestKey: '', entries: [] });

    rerender(<Harness scopeKey="m:1" tagNames={[]} />);
    act(() => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS * 2);
    });
    expect(previewTagNames).not.toHaveBeenCalled();
    expect(latest.liveState.status).toBe('idle');

    rerender(<Harness scopeKey="m:1" tagNames={['   ', '']} />);
    act(() => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS * 2);
    });
    expect(previewTagNames).not.toHaveBeenCalled();
    expect(latest.liveState.status).toBe('idle');
  });

  it('debounces rapid edits, emits immediate pending state, and resolves ready entries', async () => {
    vi.useFakeTimers();
    const entries: NormalTagPreviewEntry[] = [
      { rawName: 'HD', matchedTagId: 10, matchedTagName: 'HD', matchedVia: 'name' },
      { rawName: 'Fresh', matchedTagId: null, matchedTagName: null, matchedVia: 'new' },
    ];
    const previewTagNames = vi.fn(async () => ({ ok: true as const, value: entries }));
    let latest!: UseLiveTagPreviewResult;

    function Harness(props: { scopeKey: string | null; tagNames: readonly string[] }) {
      latest = useLiveTagPreview({
        mediaLibrary: { previewTagNames } as never,
        scopeKey: props.scopeKey,
        tagNames: props.tagNames,
      });
      return null;
    }

    const { rerender } = render(<Harness scopeKey="m:1" tagNames={['HD']} />);
    expect(latest.liveState.status).toBe('pending');
    expect(previewTagNames).not.toHaveBeenCalled();

    // Update within debounce window cancels first timer
    act(() => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS - 10);
    });
    rerender(<Harness scopeKey="m:1" tagNames={['HD', 'Fresh']} />);
    expect(previewTagNames).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS);
      await Promise.resolve();
    });

    expect(previewTagNames).toHaveBeenCalledTimes(1);
    expect(previewTagNames).toHaveBeenCalledWith({ names: ['HD', 'Fresh'] });
    expect(latest.liveState).toEqual({
      status: 'ready',
      requestKey: latest.requestKey,
      entries,
    });
  });

  it('discards stale in-flight responses when scope or draft changes and cancels cleanly on unmount', async () => {
    vi.useFakeTimers();
    const first = createDeferred<PreviewRpcResult>();
    const second = createDeferred<PreviewRpcResult>();
    const previewTagNames = vi
      .fn<() => Promise<PreviewRpcResult>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    let latest!: UseLiveTagPreviewResult;

    function Harness(props: { scopeKey: string | null; tagNames: readonly string[] }) {
      latest = useLiveTagPreview({
        mediaLibrary: { previewTagNames } as never,
        scopeKey: props.scopeKey,
        tagNames: props.tagNames,
      });
      return null;
    }

    const { rerender, unmount } = render(<Harness scopeKey="m:1" tagNames={['OldTag']} />);
    act(() => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS);
    });
    expect(previewTagNames).toHaveBeenCalledTimes(1);

    // Switch selection before first response resolves
    rerender(<Harness scopeKey="m:2" tagNames={['NewTag']} />);
    act(() => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS);
    });
    expect(previewTagNames).toHaveBeenCalledTimes(2);

    // Resolve newer request first
    await act(async () => {
      second.resolve({
        ok: true,
        value: [{ rawName: 'NewTag', matchedTagId: 2, matchedTagName: 'NewTag', matchedVia: 'name' }],
      });
      await second.promise;
    });
    expect(latest.liveState.status).toBe('ready');
    expect(latest.liveState.entries).toHaveLength(1);
    expect(latest.liveState.entries[0]?.rawName).toBe('NewTag');

    // Now resolve stale first request -> must be ignored
    await act(async () => {
      first.resolve({
        ok: true,
        value: [{ rawName: 'OldTag', matchedTagId: 1, matchedTagName: 'OldTag', matchedVia: 'name' }],
      });
      await first.promise;
    });
    expect(latest.liveState.entries[0]?.rawName).toBe('NewTag');

    // Unmount cancels pending debounce timer without firing another RPC
    rerender(<Harness scopeKey="m:3" tagNames={['AfterUnmount']} />);
    unmount();
    act(() => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS * 2);
    });
    expect(previewTagNames).toHaveBeenCalledTimes(2);
  });

  it('transitions to unavailable on RPC failure or thrown error and supports dropEntryByName / reset(true)', async () => {
    vi.useFakeTimers();
    const previewTagNames = vi
      .fn<() => Promise<PreviewRpcResult>>()
      .mockResolvedValueOnce({ ok: false, error: { message: 'RPC failed' } })
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({
        ok: true,
        value: [
          { rawName: 'Alpha', matchedTagId: 1, matchedTagName: 'Alpha', matchedVia: 'name' },
          { rawName: 'Beta', matchedTagId: null, matchedTagName: null, matchedVia: 'new' },
        ],
      });
    let latest!: UseLiveTagPreviewResult;

    function Harness(props: { scopeKey: string | null; tagNames: readonly string[] }) {
      latest = useLiveTagPreview({
        mediaLibrary: { previewTagNames } as never,
        scopeKey: props.scopeKey,
        tagNames: props.tagNames,
      });
      return null;
    }

    render(<Harness scopeKey="m:1" tagNames={['Alpha', 'Beta']} />);
    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS);
      await Promise.resolve();
    });
    expect(latest.liveState.status).toBe('unavailable');

    // Trigger refresh -> rejected promise -> still unavailable
    act(() => {
      latest.reset(true);
    });
    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS);
      await Promise.resolve();
    });
    expect(latest.liveState.status).toBe('unavailable');

    // Trigger refresh -> succeeds -> dropEntryByName removes matching normalized entry
    act(() => {
      latest.reset(true);
    });
    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS);
      await Promise.resolve();
    });
    expect(latest.liveState.status).toBe('ready');
    expect(latest.liveState.entries).toHaveLength(2);

    act(() => {
      latest.dropEntryByName('alpha');
    });
    expect(latest.liveState.entries.map((entry) => entry.rawName)).toEqual(['Beta']);

    // reset(false) clears state without scheduling another RPC
    act(() => {
      latest.reset(false);
    });
    expect(latest.liveState).toEqual({ status: 'idle', requestKey: '', entries: [] });
    act(() => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS * 2);
    });
    expect(previewTagNames).toHaveBeenCalledTimes(3);
  });

  it('does not loop or cancel debounce when mediaLibrary is a DSH Typert Proxy returning fresh method closures on every read', async () => {
    vi.useFakeTimers();
    const previewTagNamesImpl = vi.fn(async ({ names }: { names: readonly string[] }) => ({
      ok: true as const,
      value: names.map((rawName) => ({
        rawName,
        matchedTagId: null,
        matchedTagName: null,
        matchedVia: 'new' as const,
      })),
    }));
    const proxyMediaLibrary = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'previewTagNames') {
            return (arg: { names: readonly string[] }) => previewTagNamesImpl(arg);
          }
          return undefined;
        },
      },
    );
    let latest!: UseLiveTagPreviewResult;

    function Harness() {
      latest = useLiveTagPreview({
        mediaLibrary: proxyMediaLibrary as never,
        scopeKey: 'f:/tmp/clip.mp4',
        tagNames: ['Stage3PickedTag'],
      });
      return null;
    }

    render(<Harness />);
    expect(latest.liveState.status).toBe('pending');
    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS);
      await Promise.resolve();
    });
    expect(previewTagNamesImpl).toHaveBeenCalledTimes(1);
    expect(latest.liveState.status).toBe('ready');
    expect(latest.liveState.entries[0]?.matchedVia).toBe('new');
  });
});
