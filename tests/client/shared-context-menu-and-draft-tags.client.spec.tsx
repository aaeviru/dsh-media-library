// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type { DraftTagPill } from '../../src/client/tag-draft-preview.ts';
import { DraftTagEditor } from '../../src/client/ui/DraftTagEditor.tsx';
import { FloatingContextMenu } from '../../src/client/ui/FloatingContextMenu.tsx';

const t = (key: MediaLibraryKey) => key;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('FloatingContextMenu', () => {
  it('portals to document.body and clamps coordinates within viewport bounds', () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(640);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(480);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 260,
      bottom: 180,
      width: 260,
      height: 180,
      toJSON: () => ({}),
    });

    render(
      <div data-testid="clipping-host" style={{ overflow: 'hidden' }}>
        <FloatingContextMenu
          x={638}
          y={478}
          testId="test-floating-menu"
          header="Menu Header"
          onClose={() => undefined}
        >
          <button type="button" role="menuitem">
            Action
          </button>
        </FloatingContextMenu>
      </div>,
    );

    const menu = screen.getByTestId('test-floating-menu');
    expect(menu.parentElement).toBe(document.body);
    expect(screen.getByTestId('clipping-host').contains(menu)).toBe(false);
    expect(menu.style.left).toBe('372px');
    expect(menu.style.top).toBe('292px');
  });

  it('dismisses on outside pointerdown, Escape, blur, resize, and outside scroll while ignoring inside events', () => {
    const onClose = vi.fn();
    render(
      <div>
        <button type="button" data-testid="outside-btn">
          Outside
        </button>
        <FloatingContextMenu
          x={40}
          y={40}
          testId="dismiss-menu"
          header="Header"
          onClose={onClose}
        >
          <button type="button" role="menuitem" data-testid="inside-item">
            Inside
          </button>
        </FloatingContextMenu>
      </div>,
    );

    fireEvent.pointerDown(screen.getByTestId('inside-item'));
    fireEvent.scroll(screen.getByTestId('dismiss-menu'));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.pointerDown(screen.getByTestId('outside-btn'));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.blur(window);
    expect(onClose).toHaveBeenCalledTimes(3);

    fireEvent.resize(window);
    expect(onClose).toHaveBeenCalledTimes(4);

    fireEvent.scroll(window);
    expect(onClose).toHaveBeenCalledTimes(5);
  });
});

describe('DraftTagEditor', () => {
  const samplePills: readonly DraftTagPill[] = [
    {
      tagName: 'SpamTag',
      idx: 0,
      matchedTagId: null,
      matchedTagName: null,
      matchedVia: 'new',
    },
  ];

  function createMockMediaLibrary() {
    return {
      listTags: vi.fn().mockResolvedValue({
        ok: true,
        value: { tags: [], total: 0, ambiguousAliases: [] },
      }),
      addTagBlacklistEntries: vi.fn().mockResolvedValue({
        ok: true,
        value: { ok: true, added: [], addedCount: 1, alreadyPresentCount: 0, entries: [] },
      }),
      removeTagBlacklistEntry: vi.fn().mockResolvedValue({
        ok: true,
        value: { ok: true, removedCount: 1, entries: [] },
      }),
    } as unknown as MediaLibraryNamespace;
  }

  it('resets picker query, blacklist undo banner, and open chip context menu when scopeKey changes', async () => {
    const mediaLibrary = createMockMediaLibrary();
    const onRemove = vi.fn().mockReturnValue(null);
    const onRestore = vi.fn();

    const makeProps = (scopeKey: string) => ({
      t,
      mediaLibrary,
      scopeKey,
      testIdPrefix: 'demo',
      containerTestId: 'demo-container',
      heading: 'Draft Tags',
      pills: samplePills,
      editable: true,
      disabled: false,
      pickerPlaceholder: 'Pick tag',
      tagsText: 'SpamTag',
      onTagsTextChange: () => undefined,
      onPickTag: () => undefined,
      onCreateTag: () => undefined,
      onRemoveIndices: () => undefined,
      onClearAll: () => undefined,
      onBlacklistRemoveTag: onRemove,
      onBlacklistRestoreTag: onRestore,
      onError: () => undefined,
    });

    const { rerender } = render(<DraftTagEditor {...makeProps('item-1')} />);

    const pickerInput = screen.getByTestId('demo-tag-picker-input') as HTMLInputElement;
    fireEvent.change(pickerInput, { target: { value: 'abc' } });
    expect(pickerInput.value).toBe('abc');

    fireEvent.click(screen.getByTestId('demo-blacklist-tag-0'));
    await waitFor(() => {
      expect(screen.getByTestId('demo-blacklist-undo-bar')).toBeTruthy();
    });
    expect(onRemove).toHaveBeenCalledWith('SpamTag', 'spamtag');

    const chip = screen.getByTestId('demo-container').querySelector('[data-tag-name="SpamTag"]');
    expect(chip).toBeTruthy();
    fireEvent.contextMenu(chip!, { clientX: 50, clientY: 50 });
    expect(screen.getByTestId('demo-tag-context-menu')).toBeTruthy();

    rerender(<DraftTagEditor {...makeProps('item-2')} />);

    await waitFor(() => {
      expect((screen.getByTestId('demo-tag-picker-input') as HTMLInputElement).value).toBe('');
      expect(screen.queryByTestId('demo-blacklist-undo-bar')).toBeNull();
      expect(screen.queryByTestId('demo-tag-context-menu')).toBeNull();
    });
  });
});
