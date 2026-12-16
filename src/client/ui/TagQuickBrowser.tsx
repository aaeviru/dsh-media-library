import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { normalizeTagName } from '../../domain/normalize.ts';
import type { TagSummary, TopTagGroup } from '../../types.ts';
import type { MediaLibraryKey } from '../locales.ts';
import type { MediaLibraryNamespace } from '../namespace.ts';
import { TagPicker } from './TagPicker.tsx';
import { cx } from './primitives.ts';
import css from './styles.module.css';
import {
  buildTagVisualTooltip,
  getTagBadgeMeta,
  getTagSemanticChipClass,
  getTopGroupDotClass,
  getTopGroupLabel,
} from './tag-visuals.ts';

type Translate = (key: MediaLibraryKey) => string;

export interface TagQuickBrowserProps {
  readonly t: Translate;
  readonly mediaLibrary: Pick<MediaLibraryNamespace, 'listTags'> &
    Partial<Pick<MediaLibraryNamespace, 'listTopTagGroups'>>;
  readonly topGroups?: readonly TopTagGroup[] | undefined;
  readonly refreshToken?: number | undefined;
  readonly activeTagIds?: ReadonlySet<number> | undefined;
  readonly activeTagNamesNormalized?: ReadonlySet<string> | undefined;
  readonly lockedTagIds?: ReadonlySet<number> | undefined;
  readonly selectedTagId?: number | null | undefined;
  readonly onPickTag: (tag: TagSummary) => void;
  readonly onSelectDropdownTag?: ((tag: TagSummary) => void) | undefined;
  readonly onUnpickTag?: ((tag: TagSummary) => void) | undefined;
  readonly query?: string | undefined;
  readonly onQueryChange?: ((next: string) => void) | undefined;
  readonly onCreateTag?: ((trimmedName: string) => void) | undefined;
  readonly createOptionText?: ((trimmedName: string) => string) | undefined;
  readonly placeholder: string;
  readonly noMatchText: string;
  readonly disabled?: boolean | undefined;
  readonly quickLabel?: string | undefined;
  readonly testIdPrefix: string;
  readonly inputTestId?: string | undefined;
  readonly dropdownTestId?: string | undefined;
  readonly optionTestIdPrefix?: string | undefined;
  readonly createOptionTestId?: string | undefined;
  readonly quickTagTestIdPrefix?: string | undefined;
  readonly maxQuickPills?: number | undefined;
  readonly pickerLeading?: ReactNode | undefined;
  readonly pickerTrailing?: ReactNode | undefined;
}

/**
 * Unified Variant A+ grouped quick-tag browser + searchable TagPicker.
 * Shared across IngestionPanel, MetadataBackfillPanel, and BatchTagBar.
 */
export function TagQuickBrowser({
  t,
  mediaLibrary,
  topGroups,
  refreshToken = 0,
  activeTagIds,
  activeTagNamesNormalized,
  lockedTagIds,
  selectedTagId = null,
  onPickTag,
  onSelectDropdownTag,
  onUnpickTag,
  query,
  onQueryChange,
  onCreateTag,
  createOptionText,
  placeholder,
  noMatchText,
  disabled = false,
  quickLabel,
  testIdPrefix,
  inputTestId,
  dropdownTestId,
  optionTestIdPrefix,
  createOptionTestId,
  quickTagTestIdPrefix,
  maxQuickPills = 24,
  pickerLeading,
  pickerTrailing,
}: TagQuickBrowserProps) {
  const [internalQuery, setInternalQuery] = useState('');
  const [internalTopGroups, setInternalTopGroups] = useState<readonly TopTagGroup[]>([]);
  const [activeGroupKey, setActiveGroupKey] = useState<string>('all');
  const [dropdownState, setDropdownState] = useState<{
    query: string;
    tags: readonly TagSummary[];
  }>({ query: '', tags: [] });
  const [quickTags, setQuickTags] = useState<readonly TagSummary[]>([]);

  const topGroupsReqSeqRef = useRef(0);
  const dropdownReqSeqRef = useRef(0);
  const quickReqSeqRef = useRef(0);

  const effectiveQuery = query !== undefined ? query : internalQuery;
  const effectiveTopGroups = topGroups !== undefined ? topGroups : internalTopGroups;

  const handleQueryChange = (next: string) => {
    if (query === undefined) {
      setInternalQuery(next);
    }
    onQueryChange?.(next);
  };

  useEffect(() => {
    if (topGroups !== undefined) return;
    if (typeof mediaLibrary.listTopTagGroups !== 'function') return;
    const reqSeq = ++topGroupsReqSeqRef.current;
    let active = true;
    void mediaLibrary
      .listTopTagGroups()
      .then((res) => {
        if (!active || reqSeq !== topGroupsReqSeqRef.current) return;
        if (res.ok) {
          setInternalTopGroups(res.value);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [topGroups, mediaLibrary, refreshToken]);

  useEffect(() => {
    if (
      activeGroupKey.startsWith('cat:') &&
      !effectiveTopGroups.some((group) => group.groupKey === activeGroupKey)
    ) {
      setActiveGroupKey('all');
    }
  }, [activeGroupKey, effectiveTopGroups]);

  const trimmedQuery = effectiveQuery.trim();

  useEffect(() => {
    const reqSeq = ++dropdownReqSeqRef.current;
    const shareQuick = activeGroupKey === 'all' && !trimmedQuery;
    const quickSeq = shareQuick ? ++quickReqSeqRef.current : 0;
    let active = true;

    void mediaLibrary
      .listTags({
        query: trimmedQuery || undefined,
        limit: 40,
      })
      .then((res) => {
        if (!active || reqSeq !== dropdownReqSeqRef.current) return;
        if (res.ok) {
          const activeTags = res.value.tags.filter((tag) => !tag.archived);
          setDropdownState({ query: trimmedQuery, tags: activeTags });
          if (shareQuick && quickSeq === quickReqSeqRef.current) {
            setQuickTags(activeTags);
          }
        } else {
          setDropdownState((prev) => ({
            query: trimmedQuery,
            tags: prev.query === trimmedQuery ? prev.tags : [],
          }));
        }
      })
      .catch(() => {
        if (!active || reqSeq !== dropdownReqSeqRef.current) return;
        // Non-fatal dropdown candidate load failure
        setDropdownState((prev) => ({
          query: trimmedQuery,
          tags: prev.query === trimmedQuery ? prev.tags : [],
        }));
      });

    return () => {
      active = false;
    };
  }, [mediaLibrary, trimmedQuery, activeGroupKey, refreshToken]);

  useEffect(() => {
    if (activeGroupKey === 'all' && !trimmedQuery) return;
    const reqSeq = ++quickReqSeqRef.current;
    let active = true;

    void mediaLibrary
      .listTags({
        topGroupKey: activeGroupKey === 'all' ? undefined : activeGroupKey,
        limit: 40,
      })
      .then((res) => {
        if (!active || reqSeq !== quickReqSeqRef.current) return;
        if (res.ok) {
          setQuickTags(res.value.tags.filter((tag) => !tag.archived));
        }
      })
      .catch(() => {
        // Non-fatal quick-tag browse load failure
      });

    return () => {
      active = false;
    };
  }, [mediaLibrary, activeGroupKey, refreshToken]);

  const dropdownQuerySettled = dropdownState.query === trimmedQuery;
  const dropdownCandidates = useMemo(() => {
    if (dropdownQuerySettled || !trimmedQuery) return dropdownState.tags;
    const norm = normalizeTagName(trimmedQuery);
    return dropdownState.tags.filter(
      (tag) =>
        normalizeTagName(tag.name).includes(norm) ||
        tag.aliases.some((alias) => normalizeTagName(alias).includes(norm)),
    );
  }, [dropdownQuerySettled, dropdownState.tags, trimmedQuery]);

  const hasExactMatch = useMemo(() => {
    if (!trimmedQuery) return true;
    const norm = normalizeTagName(trimmedQuery);
    return dropdownCandidates.some(
      (tag) =>
        normalizeTagName(tag.name) === norm ||
        tag.aliases.some((alias) => normalizeTagName(alias) === norm),
    );
  }, [dropdownCandidates, trimmedQuery]);

  const pinnedCategoryIds = useMemo(() => {
    const ids = new Set<number>();
    for (const group of effectiveTopGroups) {
      if (group.type === 'category' && group.tagId !== null) {
        ids.add(group.tagId);
      }
    }
    return ids;
  }, [effectiveTopGroups]);

  const visibleQuickTags = useMemo(
    () => quickTags.slice(0, maxQuickPills),
    [quickTags, maxQuickPills],
  );

  const resolvedCreateText =
    trimmedQuery
      ? createOptionText
        ? createOptionText(trimmedQuery)
        : `+ ${t('batchCreateAndAdd')} “${trimmedQuery}”`
      : undefined;

  const tagPickerEl = (
    <TagPicker
      query={effectiveQuery}
      onQueryChange={handleQueryChange}
      candidates={dropdownCandidates}
      selectedTagId={selectedTagId}
      onSelectTag={(tag) => {
        if (query === undefined) {
          setInternalQuery('');
        }
        (onSelectDropdownTag ?? onPickTag)(tag);
      }}
      getTagBadge={(tag) => getTagBadgeMeta(tag, t)}
      showCreateOption={Boolean(
        onCreateTag && trimmedQuery && dropdownQuerySettled && !hasExactMatch,
      )}
      createOptionText={resolvedCreateText}
      onCreateTag={
        onCreateTag
          ? () => {
              const nextName = trimmedQuery;
              if (query === undefined) {
                setInternalQuery('');
              }
              onCreateTag(nextName);
            }
          : undefined
      }
      placeholder={placeholder}
      noMatchText={noMatchText}
      disabled={disabled}
      inputTestId={inputTestId ?? `${testIdPrefix}-input`}
      dropdownTestId={dropdownTestId ?? `${testIdPrefix}-dropdown`}
      optionTestIdPrefix={optionTestIdPrefix ?? `${testIdPrefix}-option-`}
      createOptionTestId={createOptionTestId ?? `${testIdPrefix}-create`}
    />
  );

  return (
    <div data-testid={testIdPrefix} className={css.stackSm}>
      {pickerLeading || pickerTrailing ? (
        <div className={css.row}>
          {pickerLeading}
          {tagPickerEl}
          {pickerTrailing}
        </div>
      ) : (
        tagPickerEl
      )}

      {effectiveTopGroups.length > 0 ? (
        <div
          role="toolbar"
          aria-label={t('tagGroupToolbarLabel')}
          data-testid={`${testIdPrefix}-group-bar`}
          className={css.sortSegmented}
        >
          <button
            type="button"
            data-testid={`${testIdPrefix}-group-all`}
            aria-pressed={activeGroupKey === 'all'}
            disabled={disabled}
            onClick={() => setActiveGroupKey('all')}
            className={cx(css.sortSegBtn, activeGroupKey === 'all' && css.sortSegBtnActive)}
          >
            {t('tagGroupAll')}
          </button>
          {effectiveTopGroups.map((group) => {
            const isActive = activeGroupKey === group.groupKey;
            return (
              <button
                key={group.groupKey}
                type="button"
                data-testid={`${testIdPrefix}-group-${group.groupKey}`}
                aria-pressed={isActive}
                disabled={disabled}
                onClick={() => setActiveGroupKey(group.groupKey)}
                className={cx(
                  css.sortSegBtn,
                  css.topGroupTab,
                  isActive && css.sortSegBtnActive,
                )}
              >
                <span className={cx(css.groupDot, getTopGroupDotClass(group))} />
                {getTopGroupLabel(group, t)} ({group.tagCount})
              </button>
            );
          })}
          <button
            type="button"
            data-testid={`${testIdPrefix}-group-other`}
            aria-pressed={activeGroupKey === 'other'}
            disabled={disabled}
            onClick={() => setActiveGroupKey('other')}
            className={cx(css.sortSegBtn, activeGroupKey === 'other' && css.sortSegBtnActive)}
          >
            {t('tagGroupGeneral')}
          </button>
        </div>
      ) : null}

      {visibleQuickTags.length > 0 || activeGroupKey !== 'all' ? (
        <div data-testid={`${testIdPrefix}-quick-list`} className={css.suggestionsList}>
          {quickLabel && visibleQuickTags.length > 0 ? (
            <span className={css.mutedSm}>{quickLabel}</span>
          ) : null}
          {visibleQuickTags.length === 0 ? (
            <span className={css.mutedSm}>{noMatchText}</span>
          ) : (
            visibleQuickTags.map((tag) => {
              const isLocked = Boolean(lockedTagIds?.has(tag.id));
              const isActive =
                isLocked ||
                Boolean(activeTagIds?.has(tag.id)) ||
                Boolean(activeTagNamesNormalized?.has(normalizeTagName(tag.name)));
              const isPinned = pinnedCategoryIds.has(tag.id);
              return (
                <button
                  key={tag.id}
                  type="button"
                  data-testid={`${quickTagTestIdPrefix ?? `${testIdPrefix}-quick-`}${tag.id}`}
                  aria-pressed={isActive}
                  data-locked={isLocked ? 'true' : undefined}
                  title={buildTagVisualTooltip(tag.name, tag, t)}
                  disabled={disabled || isLocked}
                  onClick={() => {
                    if (disabled || isLocked) return;
                    if (isActive && onUnpickTag) {
                      onUnpickTag(tag);
                    } else {
                      onPickTag(tag);
                    }
                  }}
                  className={cx(
                    css.pillChip,
                    getTagSemanticChipClass(tag),
                    isActive && css.pillChipActive,
                    isLocked && css.pillChipLocked,
                  )}
                >
                  {isPinned ? <span className={css.mutedSm}>★</span> : null}
                  <span>{tag.name}</span>
                  {(tag.activeDescendantCount ?? 0) > 0 ? (
                    <span className={css.subCountBadge}>
                      {t('tagDescendantCountHint').replace(
                        '{count}',
                        String(tag.activeDescendantCount ?? 0),
                      )}
                    </span>
                  ) : null}{' '}
                  <span className={css.mutedSm}>[{tag.mediaCount}]</span>
                </button>
              );
            })
          )}
        </div>
      ) : null}
    </div>
  );
}
