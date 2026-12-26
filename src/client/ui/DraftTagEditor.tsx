import { useCallback, useEffect, useMemo, useState } from 'react';
import { normalizeTagName } from '../../domain/normalize.ts';
import type {
  NormalTagPreviewEntry,
  TagSummary,
  TopTagGroup,
} from '../../types.ts';
import type { MediaLibraryKey } from '../locales.ts';
import type { MediaLibraryNamespace } from '../namespace.ts';
import type { DraftTagPill } from '../tag-draft-preview.ts';
import { FloatingContextMenu } from './FloatingContextMenu.tsx';
import { cx } from './primitives.ts';
import css from './styles.module.css';
import { getTagKindBadgeMeta, getTagSemanticChipClass } from './tag-visuals.ts';
import { TagQuickBrowser } from './TagQuickBrowser.tsx';

type Translate = (key: MediaLibraryKey) => string;

export interface LockedTagRef {
  readonly id: number;
  readonly name: string;
}

export interface DraftTagEditorProps {
  readonly t: Translate;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly topGroups?: readonly TopTagGroup[] | undefined;
  readonly refreshToken?: number | undefined;
  readonly scopeKey: string;
  readonly testIdPrefix: string;
  readonly containerTestId?: string | undefined;
  readonly pillsTestId?: string | undefined;
  readonly heading: string;
  readonly emptyText?: string | undefined;
  readonly pills: readonly DraftTagPill[];
  readonly lockedTags?: readonly LockedTagRef[] | undefined;
  readonly editable: boolean;
  readonly disabled: boolean;
  readonly pickerPlaceholder: string;
  readonly tagsText: string;
  readonly onTagsTextChange: (nextText: string) => void;
  readonly tagsInputAriaLabel?: string | undefined;
  readonly tagsInputPlaceholder?: string | undefined;
  readonly fullWidthInput?: boolean | undefined;
  readonly onPickTag: (tag: TagSummary) => void;
  readonly onCreateTag: (trimmedName: string) => void;
  readonly onRemoveIndices: (indices: ReadonlySet<number>) => void;
  readonly onClearAll: () => void;
  readonly onBlacklistRemoveTag: (tagName: string, normalizedName: string) => NormalTagPreviewEntry | null;
  readonly onBlacklistRestoreTag: (tagName: string, pickedEntry: NormalTagPreviewEntry | null) => void;
  readonly onBlacklistChanged?: (() => void) | undefined;
  readonly onError: (message: string | null) => void;
  readonly onMessage?: ((message: string) => void) | undefined;
}

interface BlacklistUndoState {
  readonly scopeKey: string;
  readonly tagName: string;
  readonly pickedEntry: NormalTagPreviewEntry | null;
  readonly addedToBlacklist: boolean;
}

interface ChipContextMenuState {
  readonly tagName: string;
  readonly idx: number;
  readonly x: number;
  readonly y: number;
}

/**
 * Shared draft tag strip with live preview chips, Clear New / Clear All, scoped blacklist + Undo,
 * TagQuickBrowser integration, text input, and floating chip context menu.
 * Changing `scopeKey` automatically resets internal query, Undo banner, and open context menu state.
 */
export function DraftTagEditor({
  t,
  mediaLibrary,
  topGroups,
  refreshToken = 0,
  scopeKey,
  testIdPrefix,
  containerTestId,
  pillsTestId,
  heading,
  emptyText,
  pills,
  lockedTags,
  editable,
  disabled,
  pickerPlaceholder,
  tagsText,
  onTagsTextChange,
  tagsInputAriaLabel,
  tagsInputPlaceholder,
  fullWidthInput = false,
  onPickTag,
  onCreateTag,
  onRemoveIndices,
  onClearAll,
  onBlacklistRemoveTag,
  onBlacklistRestoreTag,
  onBlacklistChanged,
  onError,
  onMessage,
}: DraftTagEditorProps) {
  const [tagPickerQuery, setTagPickerQuery] = useState('');
  const [blacklistUndo, setBlacklistUndo] = useState<BlacklistUndoState | null>(null);
  const [chipContextMenu, setChipContextMenu] = useState<ChipContextMenuState | null>(null);

  useEffect(() => {
    setTagPickerQuery('');
    setBlacklistUndo(null);
    setChipContextMenu(null);
  }, [scopeKey]);

  const canBlacklistTags = typeof mediaLibrary.addTagBlacklistEntries === 'function';
  const hasNewTags = useMemo(
    () => pills.some((pill) => pill.matchedVia === 'new'),
    [pills],
  );

  const lockedTagIds = useMemo(
    () => new Set((lockedTags ?? []).map((tag) => tag.id)),
    [lockedTags],
  );

  const activeTagIds = useMemo(() => {
    const ids = new Set<number>(lockedTagIds);
    for (const pill of pills) {
      if (pill.matchedTagId !== null) ids.add(pill.matchedTagId);
    }
    return ids;
  }, [lockedTagIds, pills]);

  const activeTagNamesNormalized = useMemo(() => {
    const names = new Set<string>();
    for (const tag of lockedTags ?? []) {
      const norm = normalizeTagName(tag.name);
      if (norm) names.add(norm);
    }
    for (const pill of pills) {
      const rawNorm = normalizeTagName(pill.tagName);
      if (rawNorm) names.add(rawNorm);
      if (pill.matchedTagName) {
        const matchedNorm = normalizeTagName(pill.matchedTagName);
        if (matchedNorm) names.add(matchedNorm);
      }
    }
    return names;
  }, [lockedTags, pills]);

  const handleUnpickTag = useCallback(
    (tag: TagSummary) => {
      if (lockedTagIds.has(tag.id)) return;
      const targetNorm = normalizeTagName(tag.name);
      const matchingIndices = new Set<number>();
      for (const pill of pills) {
        const matches =
          normalizeTagName(pill.tagName) === targetNorm ||
          pill.matchedTagId === tag.id ||
          (pill.matchedTagName ? normalizeTagName(pill.matchedTagName) === targetNorm : false);
        if (matches) matchingIndices.add(pill.idx);
      }
      if (matchingIndices.size > 0) {
        onRemoveIndices(matchingIndices);
      }
    },
    [lockedTagIds, pills, onRemoveIndices],
  );

  const handleBlacklistTag = useCallback(
    async (tagName: string) => {
      if (!editable || disabled || !mediaLibrary.addTagBlacklistEntries) return;
      setChipContextMenu(null);
      onError(null);
      const norm = normalizeTagName(tagName);
      try {
        const res = await mediaLibrary.addTagBlacklistEntries({ names: [tagName] });
        if (!res.ok) {
          onError(res.error.message || t('rpcError'));
          return;
        }
        if (!res.value.ok) {
          onError(res.value.message);
          return;
        }
        const pickedEntry = onBlacklistRemoveTag(tagName, norm);
        setBlacklistUndo({
          scopeKey,
          tagName,
          pickedEntry,
          addedToBlacklist: res.value.addedCount > 0,
        });
        onBlacklistChanged?.();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [editable, disabled, mediaLibrary, onError, t, onBlacklistRemoveTag, scopeKey, onBlacklistChanged],
  );

  const handleUndoBlacklist = useCallback(async () => {
    if (!blacklistUndo || blacklistUndo.scopeKey !== scopeKey) return;
    const undo = blacklistUndo;
    onError(null);
    try {
      if (undo.addedToBlacklist && typeof mediaLibrary.removeTagBlacklistEntry === 'function') {
        const res = await mediaLibrary.removeTagBlacklistEntry({ rawName: undo.tagName });
        if (!res.ok) {
          onError(res.error.message || t('rpcError'));
          return;
        }
        if (!res.value.ok) {
          onError(res.value.message);
          return;
        }
        onBlacklistChanged?.();
      }
      onBlacklistRestoreTag(undo.tagName, undo.pickedEntry);
      setBlacklistUndo(null);
      onMessage?.(t('blacklistUndoneMsg'));
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  }, [blacklistUndo, scopeKey, onError, mediaLibrary, t, onBlacklistChanged, onBlacklistRestoreTag, onMessage]);

  const handleClearNew = () => {
    const newIndices = new Set(pills.filter((pill) => pill.matchedVia === 'new').map((pill) => pill.idx));
    if (newIndices.size > 0) onRemoveIndices(newIndices);
  };

  return (
    <div data-testid={containerTestId} className={css.stackSm}>
      <div className={css.rowBetween}>
        <span className={css.fieldLabel}>{heading}</span>
        {editable && pills.length > 0 ? (
          <div className={css.rowTight}>
            {hasNewTags ? (
              <button
                type="button"
                data-testid={`${testIdPrefix}-clear-new-tags-btn`}
                disabled={disabled}
                onClick={handleClearNew}
                className={cx(css.btn, css.btnSm)}
              >
                {t('batchClearNewTagsBtn')}
              </button>
            ) : null}
            <button
              type="button"
              data-testid={`${testIdPrefix}-clear-all-tags-btn`}
              disabled={disabled}
              onClick={onClearAll}
              className={cx(css.btn, css.btnSm)}
            >
              {t('batchClearAllTagsBtn')}
            </button>
          </div>
        ) : null}
      </div>

      {blacklistUndo && blacklistUndo.scopeKey === scopeKey ? (
        <div
          role="status"
          data-testid={`${testIdPrefix}-blacklist-undo-bar`}
          className={cx(css.banner, css.bannerWarn, css.blacklistUndoBar)}
        >
          <span>
            {t('blacklistUndoBannerPrefix')} <strong>{blacklistUndo.tagName}</strong>
          </span>
          <button
            type="button"
            data-testid={`${testIdPrefix}-blacklist-undo-btn`}
            disabled={disabled}
            onClick={() => void handleUndoBlacklist()}
            className={cx(css.btn, css.btnSm)}
          >
            {t('blacklistUndoBtn')}
          </button>
        </div>
      ) : null}

      {pills.length === 0 ? (
        emptyText ? <span className={css.mutedSm}>{emptyText}</span> : null
      ) : (
        <div data-testid={pillsTestId} className={css.rowTight}>
          {pills.map(({ tagName, idx, matchedVia, matchedTagName, kind }) => {
            const kindBadge = getTagKindBadgeMeta(kind, t);
            const badgeText =
              matchedVia === 'name'
                ? t('tagPreviewExisting')
                : matchedVia === 'alias'
                  ? `${t('tagPreviewAlias')}→${matchedTagName ?? ''}`
                  : matchedVia === 'new'
                    ? `+ ${t('tagPreviewNew')}`
                    : matchedVia === 'unavailable'
                      ? t('tagPreviewUnavailable')
                      : t('tagPreviewPending');
            const pillToneClass =
              matchedVia === 'name' || matchedVia === 'alias'
                ? (getTagSemanticChipClass({ kind }) ?? css.pillChipSuccess)
                : matchedVia === 'new'
                  ? css.pillChipWarnDashed
                  : undefined;
            return (
              <span
                key={`${tagName}-${idx}`}
                data-tag-name={tagName}
                data-match-state={matchedVia}
                onContextMenu={(ev) => {
                  if (!editable || disabled) return;
                  ev.preventDefault();
                  ev.stopPropagation();
                  setChipContextMenu({ tagName, idx, x: ev.clientX, y: ev.clientY });
                }}
                className={cx(css.pillChip, css.pillChipStatic, pillToneClass)}
              >
                <span>{tagName}</span>
                {kindBadge ? (
                  <span className={cx(css.kindBadge, kindBadge.className)}>{kindBadge.label}</span>
                ) : null}
                <span className={css.mutedSm}>({badgeText})</span>
                {editable ? (
                  <>
                    <button
                      type="button"
                      data-testid={`${testIdPrefix}-remove-tag-${idx}`}
                      disabled={disabled}
                      aria-label={`Remove ${tagName}`}
                      onClick={() => onRemoveIndices(new Set([idx]))}
                      className={css.chipRemoveBtn}
                    >
                      ×
                    </button>
                    {canBlacklistTags ? (
                      <button
                        type="button"
                        data-testid={`${testIdPrefix}-blacklist-tag-${idx}`}
                        disabled={disabled}
                        title={t('blacklistQuickActionTitle')}
                        aria-label={`${t('blacklistQuickActionAriaPrefix')} ${tagName}`}
                        onClick={() => void handleBlacklistTag(tagName)}
                        className={cx(css.chipRemoveBtn, css.chipBlacklistBtn)}
                      >
                        ⊘
                      </button>
                    ) : null}
                  </>
                ) : null}
              </span>
            );
          })}
        </div>
      )}

      <TagQuickBrowser
        t={t}
        mediaLibrary={mediaLibrary}
        topGroups={topGroups}
        refreshToken={refreshToken}
        lockedTagIds={lockedTags ? lockedTagIds : undefined}
        activeTagIds={activeTagIds}
        activeTagNamesNormalized={activeTagNamesNormalized}
        selectedTagId={null}
        onPickTag={(tag) => {
          onPickTag(tag);
          setTagPickerQuery('');
        }}
        onUnpickTag={handleUnpickTag}
        query={tagPickerQuery}
        onQueryChange={setTagPickerQuery}
        onCreateTag={(name) => {
          onCreateTag(name);
          setTagPickerQuery('');
        }}
        placeholder={pickerPlaceholder}
        noMatchText={t('batchNoMatch')}
        disabled={disabled || !editable}
        testIdPrefix={`${testIdPrefix}-tag-browser`}
        inputTestId={`${testIdPrefix}-tag-picker-input`}
        dropdownTestId={`${testIdPrefix}-tag-picker-dropdown`}
        optionTestIdPrefix={`${testIdPrefix}-tag-picker-option-`}
        createOptionTestId={`${testIdPrefix}-tag-picker-create`}
      />

      <input
        type="text"
        data-testid={`${testIdPrefix}-tags-input`}
        aria-label={tagsInputAriaLabel}
        disabled={disabled}
        value={tagsText}
        onChange={(e) => onTagsTextChange(e.target.value)}
        placeholder={tagsInputPlaceholder}
        className={cx(css.control, fullWidthInput && css.controlFull)}
      />

      {chipContextMenu ? (
        <FloatingContextMenu
          x={chipContextMenu.x}
          y={chipContextMenu.y}
          testId={`${testIdPrefix}-tag-context-menu`}
          header={chipContextMenu.tagName}
          onClose={() => setChipContextMenu(null)}
        >
          <button
            type="button"
            role="menuitem"
            data-testid={`${testIdPrefix}-ctx-remove-tag`}
            disabled={disabled}
            onClick={() => {
              const targetIdx = chipContextMenu.idx;
              setChipContextMenu(null);
              onRemoveIndices(new Set([targetIdx]));
            }}
            className={css.contextMenuItem}
          >
            {t('tagChipContextMenuRemove')}
          </button>
          {canBlacklistTags ? (
            <button
              type="button"
              role="menuitem"
              data-testid={`${testIdPrefix}-ctx-blacklist-tag`}
              disabled={disabled}
              onClick={() => void handleBlacklistTag(chipContextMenu.tagName)}
              className={cx(css.contextMenuItem, css.contextMenuItemDanger)}
            >
              {t('tagChipContextMenuBlacklist')}
            </button>
          ) : null}
        </FloatingContextMenu>
      ) : null}
    </div>
  );
}
