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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TagPicker portal escape and CSS anchor binding (Issue #120)', () => {
  it('portals dropdown to document.body outside clipping ancestors and binds matching anchor custom property', () => {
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
    const wrap = input.parentElement!;
    fireEvent.focus(input);

    const panel = screen.getByTestId('clipping-panel');
    const dropdown = screen.getByTestId('tp-dropdown');
    expect(panel.contains(dropdown)).toBe(false);
    expect(dropdown.parentElement).toBe(document.body);

    const wrapAnchor = wrap.style.getPropertyValue('--tag-picker-anchor');
    const dropdownAnchor = dropdown.style.getPropertyValue('--tag-picker-anchor');
    expect(wrapAnchor).toMatch(/^--dsh-tag-picker-[\w-]+$/);
    expect(dropdownAnchor).toBe(wrapAnchor);
  });

  it('assigns distinct anchor names to simultaneous TagPicker instances', () => {
    render(
      <div>
        <TagPicker
          query=""
          onQueryChange={() => undefined}
          candidates={SAMPLE_TAGS}
          selectedTagId={null}
          onSelectTag={() => undefined}
          placeholder="First..."
          noMatchText="No matches"
          inputTestId="tp-input-1"
          dropdownTestId="tp-dropdown-1"
          optionTestIdPrefix="tp-opt-1-"
        />
        <TagPicker
          query=""
          onQueryChange={() => undefined}
          candidates={SAMPLE_TAGS}
          selectedTagId={null}
          onSelectTag={() => undefined}
          placeholder="Second..."
          noMatchText="No matches"
          inputTestId="tp-input-2"
          dropdownTestId="tp-dropdown-2"
          optionTestIdPrefix="tp-opt-2-"
        />
      </div>,
    );

    const anchor1 = screen.getByTestId('tp-input-1').parentElement!.style.getPropertyValue('--tag-picker-anchor');
    const anchor2 = screen.getByTestId('tp-input-2').parentElement!.style.getPropertyValue('--tag-picker-anchor');
    expect(anchor1).not.toBe('');
    expect(anchor2).not.toBe('');
    expect(anchor1).not.toBe(anchor2);
  });

  it('keeps portaled option selection and outside-click dismissal working', () => {
    const onSelectTag = vi.fn();
    render(
      <div>
        <button type="button" data-testid="outside-btn">
          Outside
        </button>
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
      </div>,
    );

    const input = screen.getByTestId('tp-input');
    fireEvent.focus(input);

    const option = screen.getByTestId('tp-opt-3');
    fireEvent.mouseDown(option);
    expect(screen.queryByTestId('tp-dropdown')).not.toBeNull();
    fireEvent.click(option);
    expect(onSelectTag).toHaveBeenCalledTimes(1);
    expect(onSelectTag).toHaveBeenCalledWith(SAMPLE_TAGS[2]);
    expect(screen.queryByTestId('tp-dropdown')).toBeNull();

    fireEvent.focus(input);
    expect(screen.getByTestId('tp-dropdown')).toBeTruthy();
    fireEvent.mouseDown(screen.getByTestId('outside-btn'));
    expect(screen.queryByTestId('tp-dropdown')).toBeNull();
  });

  it('preserves keyboard navigation and inline create option in portaled dropdown', () => {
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
