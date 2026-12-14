// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TagPicker } from '../../src/client/ui/TagPicker.tsx';
import type { TagSummary } from '../../src/types.ts';

function makeTag(id: number, name: string, aliases: readonly string[] = []): TagSummary {
  return {
    id,
    name,
    normalizedName: name.toLowerCase(),
    shorthand: null,
    aliases,
    mediaCount: id,
    revision: 1,
    archived: false,
    mergedIntoId: null,
  };
}

const SAMPLE_TAGS: readonly TagSummary[] = Array.from({ length: 12 }, (_, idx) =>
  makeTag(idx + 1, `Tag_${String(idx + 1).padStart(2, '0')}`),
);

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height });
}

function makeDomRect(rect: { top: number; left: number; width: number; height: number }): DOMRect {
  return {
    x: rect.left,
    y: rect.top,
    top: rect.top,
    left: rect.left,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => ({}),
  } as DOMRect;
}

function mockAnchorRect(
  input: HTMLElement,
  rect: { top: number; left: number; width: number; height: number },
): void {
  const wrap = input.parentElement;
  if (!wrap) throw new Error('Expected TagPicker input to have a wrapper parent');
  vi.spyOn(wrap, 'getBoundingClientRect').mockReturnValue(makeDomRect(rect));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TagPicker portal escape and viewport-aware placement (Issue #120)', () => {
  it('portals dropdown to document.body outside clipping panel ancestors and aligns below input when space fits', () => {
    setViewport(1440, 900);
    render(
      <div data-testid="clipping-panel" style={{ overflow: 'hidden', height: 120 }}>
        <TagPicker
          query=""
          onQueryChange={() => undefined}
          candidates={SAMPLE_TAGS}
          selectedTagId={null}
          onSelectTag={() => undefined}
          placeholder="Search tags..."
          noMatchText="No matches"
          inputTestId="tp-input"
          dropdownTestId="tp-dropdown"
          optionTestIdPrefix="tp-opt-"
        />
      </div>,
    );

    const input = screen.getByTestId('tp-input');
    mockAnchorRect(input, { top: 424, left: 690, width: 694, height: 34 });

    fireEvent.focus(input);

    const panel = screen.getByTestId('clipping-panel');
    const dropdown = screen.getByTestId('tp-dropdown');
    expect(panel.contains(dropdown)).toBe(false);
    expect(dropdown.parentElement).toBe(document.body);
    expect(dropdown.getAttribute('data-placement')).toBe('bottom');
    expect(dropdown.style.top).toBe('462px');
    expect(dropdown.style.bottom).toBe('');
    expect(dropdown.style.left).toBe('690px');
    expect(dropdown.style.width).toBe('694px');
    expect(dropdown.style.maxHeight).toBe('240px');
  });

  it('flips dropdown above the input when bottom viewport space is tight', () => {
    setViewport(1440, 900);
    render(
      <TagPicker
        query=""
        onQueryChange={() => undefined}
        candidates={SAMPLE_TAGS}
        selectedTagId={null}
        onSelectTag={() => undefined}
        placeholder="Search tags..."
        noMatchText="No matches"
        inputTestId="tp-input"
        dropdownTestId="tp-dropdown"
        optionTestIdPrefix="tp-opt-"
      />,
    );

    const input = screen.getByTestId('tp-input');
    mockAnchorRect(input, { top: 795, left: 690, width: 694, height: 34 });

    fireEvent.focus(input);

    const dropdown = screen.getByTestId('tp-dropdown');
    expect(dropdown.getAttribute('data-placement')).toBe('top');
    expect(dropdown.style.bottom).toBe('109px');
    expect(dropdown.style.top).toBe('');
    expect(dropdown.style.left).toBe('690px');
    expect(dropdown.style.width).toBe('694px');
    expect(dropdown.style.maxHeight).toBe('240px');
  });

  it('clamps maxHeight and horizontal coordinates within a compact viewport', () => {
    setViewport(500, 300);
    render(
      <TagPicker
        query=""
        onQueryChange={() => undefined}
        candidates={SAMPLE_TAGS}
        selectedTagId={null}
        onSelectTag={() => undefined}
        placeholder="Search tags..."
        noMatchText="No matches"
        inputTestId="tp-input"
        dropdownTestId="tp-dropdown"
        optionTestIdPrefix="tp-opt-"
      />,
    );

    const input = screen.getByTestId('tp-input');
    mockAnchorRect(input, { top: 130, left: 300, width: 320, height: 34 });

    fireEvent.focus(input);

    const dropdown = screen.getByTestId('tp-dropdown');
    expect(dropdown.getAttribute('data-placement')).toBe('bottom');
    expect(dropdown.style.top).toBe('168px');
    expect(dropdown.style.maxHeight).toBe('124px');
    expect(dropdown.style.left).toBe('172px');
    expect(dropdown.style.width).toBe('320px');
  });

  it('keeps portaled option selection, outside-click dismissal, and scroll repositioning working', () => {
    setViewport(1440, 900);
    const onSelectTag = vi.fn();
    render(
      <div>
        <button type="button" data-testid="outside-btn">
          Outside
        </button>
        <div data-testid="scroll-ancestor">
          <TagPicker
            query=""
            onQueryChange={() => undefined}
            candidates={SAMPLE_TAGS}
            selectedTagId={null}
            onSelectTag={onSelectTag}
            placeholder="Search tags..."
            noMatchText="No matches"
            inputTestId="tp-input"
            dropdownTestId="tp-dropdown"
            optionTestIdPrefix="tp-opt-"
          />
        </div>
      </div>,
    );

    const input = screen.getByTestId('tp-input');
    let currentTop = 300;
    const wrap = input.parentElement!;
    vi.spyOn(wrap, 'getBoundingClientRect').mockImplementation(() =>
      makeDomRect({ top: currentTop, left: 100, width: 300, height: 34 }),
    );

    fireEvent.focus(input);
    const dropdown = screen.getByTestId('tp-dropdown');
    expect(dropdown.style.top).toBe('338px');

    // Scrolling inside the dropdown itself keeps it open.
    fireEvent.scroll(dropdown);
    expect(screen.getByTestId('tp-dropdown')).toBeTruthy();

    // Scrolling an ancestor updates placement coordinates.
    currentTop = 220;
    fireEvent.scroll(screen.getByTestId('scroll-ancestor'));
    expect(screen.getByTestId('tp-dropdown').style.top).toBe('258px');

    // Mousedown + click on a portaled option selects the tag and closes cleanly.
    const option = screen.getByTestId('tp-opt-3');
    fireEvent.mouseDown(option);
    expect(screen.queryByTestId('tp-dropdown')).not.toBeNull();
    fireEvent.click(option);
    expect(onSelectTag).toHaveBeenCalledTimes(1);
    expect(onSelectTag).toHaveBeenCalledWith(SAMPLE_TAGS[2]);
    expect(screen.queryByTestId('tp-dropdown')).toBeNull();

    // Reopen and verify outside mousedown dismisses.
    fireEvent.focus(input);
    expect(screen.getByTestId('tp-dropdown')).toBeTruthy();
    fireEvent.mouseDown(screen.getByTestId('outside-btn'));
    expect(screen.queryByTestId('tp-dropdown')).toBeNull();

    // Reopen and verify scrolling anchor completely offscreen closes the dropdown.
    fireEvent.focus(input);
    expect(screen.getByTestId('tp-dropdown')).toBeTruthy();
    currentTop = -80;
    fireEvent.scroll(screen.getByTestId('scroll-ancestor'));
    expect(screen.queryByTestId('tp-dropdown')).toBeNull();
  });

  it('preserves keyboard navigation and inline create option in portaled dropdown', () => {
    setViewport(1440, 900);
    const onCreateTag = vi.fn();
    const onSelectTag = vi.fn();
    render(
      <TagPicker
        query="BrandNewTag"
        onQueryChange={() => undefined}
        candidates={SAMPLE_TAGS.slice(0, 3)}
        selectedTagId={null}
        onSelectTag={onSelectTag}
        showCreateOption
        createOptionText="+ Create BrandNewTag"
        onCreateTag={onCreateTag}
        placeholder="Search tags..."
        noMatchText="No matches"
        inputTestId="tp-input"
        dropdownTestId="tp-dropdown"
        optionTestIdPrefix="tp-opt-"
        createOptionTestId="tp-create"
      />,
    );

    const input = screen.getByTestId('tp-input');
    mockAnchorRect(input, { top: 200, left: 100, width: 300, height: 34 });

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByTestId('tp-create').getAttribute('data-active')).toBe('true');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByTestId('tp-opt-1').getAttribute('data-active')).toBe('true');

    fireEvent.keyDown(input, { key: 'End' });
    expect(screen.getByTestId('tp-opt-3').getAttribute('data-active')).toBe('true');

    fireEvent.keyDown(input, { key: 'Home' });
    expect(screen.getByTestId('tp-create').getAttribute('data-active')).toBe('true');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCreateTag).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('tp-dropdown')).toBeNull();
  });
});
