import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import type { TagSummary } from '../../types.ts';
import { cx } from './primitives.ts';
import css from './styles.module.css';

const DROPDOWN_GAP_PX = 4;
const VIEWPORT_MARGIN_PX = 8;
const DROPDOWN_MAX_HEIGHT_PX = 240;

interface AnchorRectLike {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

interface DropdownPlacement {
  readonly placement: 'bottom' | 'top';
  readonly top?: number | undefined;
  readonly bottom?: number | undefined;
  readonly left: number;
  readonly width: number;
  readonly maxHeight: number;
}

function computeDropdownPlacement(
  anchorRect: AnchorRectLike,
  viewportWidth: number,
  viewportHeight: number,
): DropdownPlacement {
  const safeViewportWidth = Math.max(0, viewportWidth);
  const safeViewportHeight = Math.max(0, viewportHeight);
  const maxAllowedWidth = Math.max(0, safeViewportWidth - VIEWPORT_MARGIN_PX * 2);
  const width = anchorRect.width > 0 ? Math.min(anchorRect.width, maxAllowedWidth) : maxAllowedWidth;
  const maxLeft = Math.max(0, safeViewportWidth - width - VIEWPORT_MARGIN_PX);
  const minLeft = Math.min(VIEWPORT_MARGIN_PX, maxLeft);
  const left = Math.max(minLeft, Math.min(anchorRect.left, maxLeft));
  const spaceBelow = Math.max(
    0,
    safeViewportHeight - anchorRect.bottom - DROPDOWN_GAP_PX - VIEWPORT_MARGIN_PX,
  );
  const spaceAbove = Math.max(0, anchorRect.top - DROPDOWN_GAP_PX - VIEWPORT_MARGIN_PX);
  const flipToTop = spaceBelow < DROPDOWN_MAX_HEIGHT_PX && spaceAbove > spaceBelow;
  if (flipToTop) {
    return {
      placement: 'top',
      bottom: Math.max(VIEWPORT_MARGIN_PX, safeViewportHeight - anchorRect.top + DROPDOWN_GAP_PX),
      left,
      width,
      maxHeight: Math.min(DROPDOWN_MAX_HEIGHT_PX, spaceAbove),
    };
  }
  return {
    placement: 'bottom',
    top: Math.max(VIEWPORT_MARGIN_PX, anchorRect.bottom + DROPDOWN_GAP_PX),
    left,
    width,
    maxHeight: Math.min(DROPDOWN_MAX_HEIGHT_PX, spaceBelow),
  };
}

function isSamePlacement(a: DropdownPlacement | null, b: DropdownPlacement): boolean {
  return (
    a !== null &&
    a.placement === b.placement &&
    a.top === b.top &&
    a.bottom === b.bottom &&
    a.left === b.left &&
    a.width === b.width &&
    a.maxHeight === b.maxHeight
  );
}

export interface TagPickerProps {
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly candidates: readonly TagSummary[];
  readonly selectedTagId: number | null;
  readonly onSelectTag: (tag: TagSummary) => void;
  readonly showCreateOption?: boolean | undefined;
  readonly createOptionText?: string | undefined;
  readonly onCreateTag?: (() => void) | undefined;
  readonly placeholder: string;
  readonly noMatchText: string;
  readonly disabled?: boolean | undefined;
  readonly inputTestId: string;
  readonly dropdownTestId: string;
  readonly optionTestIdPrefix: string;
  readonly createOptionTestId?: string | undefined;
  readonly ariaLabel?: string | undefined;
}

/**
 * Searchable, keyboard-accessible tag combobox (Issue #28 / #47 B2).
 * Supports ArrowUp/ArrowDown/Home/End navigation, Enter selection, Escape/outside-click dismissal,
 * IME composition guard, alias display, and optional inline "+ Create & add" row.
 */
export function TagPicker({
  query,
  onQueryChange,
  candidates,
  selectedTagId,
  onSelectTag,
  showCreateOption = false,
  createOptionText,
  onCreateTag,
  placeholder,
  noMatchText,
  disabled = false,
  inputTestId,
  dropdownTestId,
  optionTestIdPrefix,
  createOptionTestId = 'tag-picker-create-option',
  ariaLabel,
}: TagPickerProps) {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [placement, setPlacement] = useState<DropdownPlacement | null>(null);
  const comboboxRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const hadNonZeroAnchorRef = useRef(false);

  const hasCreate = Boolean(showCreateOption && onCreateTag && createOptionText);
  const totalOptions = (hasCreate ? 1 : 0) + candidates.length;

  useEffect(() => {
    setActiveIndex((prev) => {
      if (totalOptions <= 0) return 0;
      return prev >= totalOptions ? 0 : prev;
    });
  }, [totalOptions, query]);

  useLayoutEffect(() => {
    if (!dropdownOpen || disabled) {
      hadNonZeroAnchorRef.current = false;
      setPlacement(null);
      return;
    }

    const updatePosition = () => {
      const wrap = comboboxRef.current;
      if (!wrap) return;
      const rect = wrap.getBoundingClientRect();
      const hasSize = rect.width > 0 || rect.height > 0;
      if (hasSize) {
        hadNonZeroAnchorRef.current = true;
      } else if (hadNonZeroAnchorRef.current) {
        setDropdownOpen(false);
        return;
      }

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (hasSize && (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw)) {
        setDropdownOpen(false);
        return;
      }

      const next = computeDropdownPlacement(rect, vw, vh);
      setPlacement((prev) => (isSamePlacement(prev, next) ? prev : next));
    };

    const handleScroll = (ev: Event) => {
      const target = ev.target;
      if (target instanceof Node && dropdownRef.current?.contains(target)) {
        return;
      }
      updatePosition();
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', handleScroll, true);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && comboboxRef.current) {
      ro = new ResizeObserver(updatePosition);
      ro.observe(comboboxRef.current);
    }

    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', handleScroll, true);
      ro?.disconnect();
    };
  }, [dropdownOpen, disabled]);

  useEffect(() => {
    if (!dropdownOpen) return;
    const handleOutsideClick = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (target && (comboboxRef.current?.contains(target) || dropdownRef.current?.contains(target))) {
        return;
      }
      setDropdownOpen(false);
    };
    window.addEventListener('mousedown', handleOutsideClick);
    return () => window.removeEventListener('mousedown', handleOutsideClick);
  }, [dropdownOpen]);

  const activateOptionAt = (index: number) => {
    if (disabled || totalOptions <= 0) return;
    if (hasCreate) {
      if (index === 0) {
        setDropdownOpen(false);
        onCreateTag?.();
        return;
      }
      const tag = candidates[index - 1];
      if (tag) {
        setDropdownOpen(false);
        onSelectTag(tag);
      }
    } else {
      const tag = candidates[index];
      if (tag) {
        setDropdownOpen(false);
        onSelectTag(tag);
      }
    }
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      if (dropdownOpen) {
        e.preventDefault();
        setDropdownOpen(false);
      }
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!dropdownOpen) {
        setDropdownOpen(true);
        setActiveIndex(0);
      } else if (totalOptions > 0) {
        setActiveIndex((prev) => (prev + 1) % totalOptions);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!dropdownOpen) {
        setDropdownOpen(true);
        setActiveIndex(Math.max(0, totalOptions - 1));
      } else if (totalOptions > 0) {
        setActiveIndex((prev) => (prev - 1 + totalOptions) % totalOptions);
      }
      return;
    }
    if (e.key === 'Home' && dropdownOpen && totalOptions > 0) {
      e.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (e.key === 'End' && dropdownOpen && totalOptions > 0) {
      e.preventDefault();
      setActiveIndex(totalOptions - 1);
      return;
    }
    if (e.key === 'Enter' && dropdownOpen && totalOptions > 0) {
      e.preventDefault();
      activateOptionAt(activeIndex);
    }
  };

  const dropdownStyle: CSSProperties | undefined = placement
    ? {
        ...(placement.top !== undefined ? { top: `${placement.top}px` } : {}),
        ...(placement.bottom !== undefined ? { bottom: `${placement.bottom}px` } : {}),
        left: `${placement.left}px`,
        width: `${placement.width}px`,
        maxHeight: `${placement.maxHeight}px`,
      }
    : undefined;

  const dropdownNode =
    dropdownOpen && !disabled ? (
      <div
        ref={dropdownRef}
        role="listbox"
        data-testid={dropdownTestId}
        data-placement={placement?.placement}
        style={dropdownStyle}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) e.preventDefault();
        }}
        className={css.dropdownMenu}
      >
        {hasCreate ? (
          <button
            type="button"
            role="option"
            aria-selected={activeIndex === 0}
            data-active={activeIndex === 0 ? 'true' : undefined}
            data-testid={createOptionTestId}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setActiveIndex(0)}
            onClick={() => activateOptionAt(0)}
            className={cx(css.dropdownCreateItem, activeIndex === 0 && css.dropdownItemActive)}
          >
            {createOptionText}
          </button>
        ) : null}

        {candidates.length === 0 && !hasCreate ? (
          <div className={css.mutedSm}>{noMatchText}</div>
        ) : (
          candidates.map((tag, idx) => {
            const optionIndex = hasCreate ? idx + 1 : idx;
            const isSelected = tag.id === selectedTagId;
            const isActive = optionIndex === activeIndex;
            return (
              <button
                key={tag.id}
                type="button"
                role="option"
                aria-selected={isSelected || isActive}
                data-active={isActive ? 'true' : undefined}
                data-testid={`${optionTestIdPrefix}${tag.id}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActiveIndex(optionIndex)}
                onClick={() => activateOptionAt(optionIndex)}
                className={cx(
                  css.dropdownItem,
                  isSelected && css.dropdownItemSelected,
                  isActive && css.dropdownItemActive,
                )}
              >
                <span>
                  {tag.name}
                  {tag.aliases.length > 0 ? (
                    <span className={css.mutedSm}> ({tag.aliases.join(', ')})</span>
                  ) : null}
                </span>
                <span className={cx(css.mutedSm, css.tdNowrap)}>[{tag.mediaCount}]</span>
              </button>
            );
          })
        )}
      </div>
    ) : null;

  return (
    <div ref={comboboxRef} className={css.comboboxWrap}>
      <input
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={dropdownOpen}
        aria-autocomplete="list"
        data-testid={inputTestId}
        disabled={disabled}
        value={query}
        onFocus={() => {
          if (!disabled) setDropdownOpen(true);
        }}
        onChange={(e) => {
          onQueryChange(e.target.value);
          setDropdownOpen(true);
          setActiveIndex(0);
        }}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        className={cx(css.control, css.controlFull)}
      />
      {dropdownNode
        ? typeof document !== 'undefined' && document.body
          ? createPortal(dropdownNode, document.body)
          : dropdownNode
        : null}
    </div>
  );
}
