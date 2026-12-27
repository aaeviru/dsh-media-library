import { useEffect, useMemo, useRef, useState } from 'react';
import { normalizeTagName } from '../../domain/normalize.ts';
import type { NormalTagPreviewEntry, TagSummary, TopTagGroup } from '../../types.ts';
import type { MediaLibraryKey } from '../locales.ts';
import type { MediaLibraryNamespace } from '../namespace.ts';
import { parseDraftTagNames, toPickedTagPreviewEntry, type DraftTagPill } from '../tag-draft-preview.ts';
import { FloatingContextMenu } from './FloatingContextMenu.tsx';
import { cx } from './primitives.ts';
import css from './styles.module.css';
import { getTagKindBadgeMeta, getTagSemanticChipClass } from './tag-visuals.ts';
import { TagQuickBrowser } from './TagQuickBrowser.tsx';

type Translate = (key: MediaLibraryKey) => string;

export type DraftTagEditorVariant = 'backfill' | 'ingestion';

export interface LockedTagRef {
  readonly id: number;
  readonly name: string;
}

export interface DraftTagChange {
  readonly tagsText: string;
  readonly tagNames: readonly string[];
  readonly source: 'text' | 'list';
  readonly pickedEntry?: NormalTagPreviewEntry | null | undefined;
  readonly pickedAlreadyPresent?: boolean | undefined;
}

export interface DraftTagEditorProps {
  readonly variant: DraftTagEditorVariant;
  readonly t: Translate;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly scopeKey: string;
  readonly pills: readonly DraftTagPill[];
  readonly onChange: (change: DraftTagChange) => void;
  readonly onError: (message: string | null) => void;
  readonly tagsText?: string | undefined;
  readonly lockedTags?: readonly LockedTagRef[] | undefined;
  readonly editable?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly topGroups?: readonly TopTagGroup[] | undefined;
  readonly refreshToken?: number | undefined;
  readonly onBlacklistChanged?: (() => void) | undefined;
  readonly onMessage?: ((message: string) => void) | undefined;
}

interface VariantPreset {
  readonly testIdPrefix: string;
  readonly containerTestId?: string;
  readonly pillsTestId?: string;
  readonly headingKey: MediaLibraryKey;
  readonly emptyTextKey?: MediaLibraryKey;
  readonly pickerPlaceholderKey: MediaLibraryKey;
  readonly tagsInputAriaLabelKey?: MediaLibraryKey;
  readonly tagsInputPlaceholderKey?: MediaLibraryKey;
  readonly fullWidthInput: boolean;
}

const VARIANT_PRESETS: Record<DraftTagEditorVariant, VariantPreset> = {
  backfill: {
    testIdPrefix: 'backfill',
    containerTestId: 'backfill-candidate-tags',
    headingKey: 'backfillCandidateTagsHeading',
    emptyTextKey: 'backfillCandidateTagsEmpty',
    pickerPlaceholderKey: 'backfillTagPickerPlaceholder',
    tagsInputAriaLabelKey: 'backfillTagsInputLabel',
    tagsInputPlaceholderKey: 'backfillTagsInputPlaceholder',
    fullWidthInput: true,
  },
  ingestion: {
    testIdPrefix: 'ingestion',
    pillsTestId: 'ingestion-tag-preview',
    headingKey: 'ingestionTagsLabel',
    pickerPlaceholderKey: 'ingestionTagPickerPlaceholder',
    fullWidthInput: false,
  },
};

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

function pillToPreviewEntry(pill: DraftTagPill | undefined): NormalTagPreviewEntry | null {
  if (!pill || pill.matchedTagId === null) return null;
  if (pill.matchedVia !== 'name' && pill.matchedVia !== 'alias') return null;
  return {
    rawName: pill.tagName,
    matchedTagId: pill.matchedTagId,
    matchedTagName: pill.matchedTagName,
    matchedVia: pill.matchedVia,
    ...(pill.kind ? { kind: pill.kind } : {}),
  };
}

/**
 * Shared draft tag strip with live preview chips, quick browser, text input, and scoped blacklist undo.
 * Changing `scopeKey` resets internal picker query, undo banner, context menu, and uncontrolled text buffer.
 */
export function DraftTagEditor({
  variant,
  t,
  mediaLibrary,
  scopeKey,
  pills,
  onChange,
  onError,
  tagsText,
  lockedTags,
  editable = true,
  disabled = false,
  topGroups,
  refreshToken = 0,
  onBlacklistChanged,
  onMessage,
}: DraftTagEditorProps) {
  const preset = VARIANT_PRESETS[variant];
  const isControlledText = tagsText !== undefined;

  const orderedPills = useMemo(() => [...pills].sort((a, b) => a.idx - b.idx), [pills]);
  const orderedTagNames = useMemo(() => orderedPills.map((pill) => pill.tagName), [orderedPills]);
  const syncKey = `${scopeKey}\u0001${orderedTagNames.join('\0')}`;

  const [internalText, setInternalText] = useState(() => orderedTagNames.join(', '));
  const lastSyncedKeyRef = useRef(syncKey);
  const [tagPickerQuery, setTagPickerQuery] = useState('');
  const [blacklistUndo, setBlacklistUndo] = useState<BlacklistUndoState | null>(null);
  const [chipContextMenu, setChipContextMenu] = useState<ChipContextMenuState | null>(null);

  useEffect(() => {
    setTagPickerQuery('');
    setBlacklistUndo(null);
    setChipContextMenu(null);
  }, [scopeKey]);

  useEffect(() => {
    if (isControlledText || lastSyncedKeyRef.current === syncKey) return;
    lastSyncedKeyRef.current = syncKey;
    setInternalText(orderedTagNames.join(', '));
  }, [isControlledText, syncKey, orderedTagNames]);

  const displayedText = isControlledText ? tagsText : internalText;
  const canBlacklistTags = typeof mediaLibrary.addTagBlacklistEntries === 'function';
  const hasNewTags = useMemo(() => pills.some((pill) => pill.matchedVia === 'new'), [pills]);

  const lockedTagIds = useMemo(() => new Set((lockedTags ?? []).map((tag) => tag.id)), [lockedTags]);
  const lockedTagNorms = useMemo(() => {
    const norms = new Set<string>();
    for (const tag of lockedTags ?? []) {
      const norm = normalizeTagName(tag.name);
      if (norm) norms.add(norm);
    }
    return norms;
  }, [lockedTags]);

  const activeTagIds = useMemo(() => {
    const ids = new Set<number>(lockedTagIds);
    for (const pill of pills) {
      if (pill.matchedTagId !== null) ids.add(pill.matchedTagId);
    }
    return ids;
  }, [lockedTagIds, pills]);

  const activeTagNamesNormalized = useMemo(() => {
    const names = new Set<string>(lockedTagNorms);
    for (const pill of pills) {
      const rawNorm = normalizeTagName(pill.tagName);
      if (rawNorm) names.add(rawNorm);
      if (pill.matchedTagName) {
        const matchedNorm = normalizeTagName(pill.matchedTagName);
        if (matchedNorm) names.add(matchedNorm);
      }
    }
    return names;
  }, [lockedTagNorms, pills]);

  function emitListChange(
    nextNames: readonly string[],
    options?: {
      readonly nextText?: string;
      readonly pickedEntry?: NormalTagPreviewEntry | null;
      readonly pickedAlreadyPresent?: boolean;
    },
  ) {
    const nextText = options?.nextText ?? nextNames.join(', ');
    if (!isControlledText) {
      lastSyncedKeyRef.current = `${scopeKey}\u0001${nextNames.join('\0')}`;
      setInternalText(nextText);
    }
    onChange({
      tagsText: nextText,
      tagNames: nextNames,
      source: 'list',
      pickedEntry: options?.pickedEntry,
      pickedAlreadyPresent: options?.pickedAlreadyPresent,
    });
  }

  function handleTextChange(rawText: string) {
    const parsed = parseDraftTagNames(rawText);
    let nextNames: string[];
    if (isControlledText) {
      nextNames =
        lockedTagNorms.size === 0
          ? parsed
          : parsed.filter((name) => {
              const norm = normalizeTagName(name);
              return Boolean(norm) && !lockedTagNorms.has(norm);
            });
    } else {
      const seen = new Set<string>();
      nextNames = [];
      for (const part of parsed) {
        const norm = normalizeTagName(part);
        if (!norm || seen.has(norm) || lockedTagNorms.has(norm)) continue;
        seen.add(norm);
        nextNames.push(part);
      }
      lastSyncedKeyRef.current = `${scopeKey}\u0001${nextNames.join('\0')}`;
      setInternalText(rawText);
    }
    onChange({ tagsText: rawText, tagNames: nextNames, source: 'text' });
  }

  function handlePickTag(tag: TagSummary) {
    const trimmed = tag.name.trim();
    const norm = normalizeTagName(trimmed);
    if (!trimmed || !norm) return;
    const pickedEntry = toPickedTagPreviewEntry(tag);
    if (
      (pickedEntry?.matchedTagId != null && lockedTagIds.has(pickedEntry.matchedTagId)) ||
      lockedTagNorms.has(norm)
    ) {
      return;
    }
    if (orderedTagNames.some((name) => normalizeTagName(name) === norm)) {
      if (pickedEntry) {
        emitListChange(orderedTagNames, {
          nextText: displayedText,
          pickedEntry,
          pickedAlreadyPresent: true,
        });
      }
      return;
    }
    emitListChange([...orderedTagNames, trimmed], { pickedEntry });
  }

  function handleCreateTag(rawName: string) {
    const trimmed = rawName.trim();
    const norm = normalizeTagName(trimmed);
    if (!trimmed || !norm || lockedTagNorms.has(norm)) return;
    if (orderedTagNames.some((name) => normalizeTagName(name) === norm)) return;
    emitListChange([...orderedTagNames, trimmed]);
  }

  function handleRemoveIndices(indices: ReadonlySet<number>) {
    if (indices.size === 0) return;
    const nextNames = orderedPills.filter((pill) => !indices.has(pill.idx)).map((pill) => pill.tagName);
    if (nextNames.length === orderedPills.length) return;
    emitListChange(nextNames);
  }

  function handleClearAll() {
    if (orderedTagNames.length === 0 && displayedText === '') return;
    emitListChange([], { nextText: '' });
  }

  function handleUnpickTag(tag: TagSummary) {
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
    if (matchingIndices.size > 0) handleRemoveIndices(matchingIndices);
  }

  async function handleBlacklistTag(tagName: string) {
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
      const pickedEntry = pillToPreviewEntry(
        pills.find((pill) => normalizeTagName(pill.tagName) === norm),
      );
      emitListChange(orderedTagNames.filter((name) => normalizeTagName(name) !== norm));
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
  }

  async function handleUndoBlacklist() {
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
      const norm = normalizeTagName(undo.tagName);
      if (
        norm &&
        !lockedTagNorms.has(norm) &&
        !orderedTagNames.some((name) => normalizeTagName(name) === norm)
      ) {
        emitListChange([...orderedTagNames, undo.tagName], { pickedEntry: undo.pickedEntry });
      }
      setBlacklistUndo(null);
      onMessage?.(t('blacklistUndoneMsg'));
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  }

  const handleClearNew = () => {
    const newIndices = new Set(pills.filter((pill) => pill.matchedVia === 'new').map((pill) => pill.idx));
    if (newIndices.size > 0) handleRemoveIndices(newIndices);
  };

  const emptyText = preset.emptyTextKey ? t(preset.emptyTextKey) : undefined;

  return (
    <div data-testid={preset.containerTestId} className={css.stackSm}>
      <div className={css.rowBetween}>
        <span className={css.fieldLabel}>{t(preset.headingKey)}</span>
        {editable && pills.length > 0 ? (
          <div className={css.rowTight}>
            {hasNewTags ? (
              <button
                type="button"
                data-testid={`${preset.testIdPrefix}-clear-new-tags-btn`}
                disabled={disabled}
                onClick={handleClearNew}
                className={cx(css.btn, css.btnSm)}
              >
                {t('batchClearNewTagsBtn')}
              </button>
            ) : null}
            <button
              type="button"
              data-testid={`${preset.testIdPrefix}-clear-all-tags-btn`}
              disabled={disabled}
              onClick={handleClearAll}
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
          data-testid={`${preset.testIdPrefix}-blacklist-undo-bar`}
          className={cx(css.banner, css.bannerWarn, css.blacklistUndoBar)}
        >
          <span>
            {t('blacklistUndoBannerPrefix')} <strong>{blacklistUndo.tagName}</strong>
          </span>
          <button
            type="button"
            data-testid={`${preset.testIdPrefix}-blacklist-undo-btn`}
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
        <div data-testid={preset.pillsTestId} className={css.rowTight}>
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
                {kindBadge ? <span className={cx(css.kindBadge, kindBadge.className)}>{kindBadge.label}</span> : null}
                <span className={css.mutedSm}>({badgeText})</span>
                {editable ? (
                  <>
                    <button
                      type="button"
                      data-testid={`${preset.testIdPrefix}-remove-tag-${idx}`}
                      disabled={disabled}
                      aria-label={`Remove ${tagName}`}
                      onClick={() => handleRemoveIndices(new Set([idx]))}
                      className={css.chipRemoveBtn}
                    >
                      ×
                    </button>
                    {canBlacklistTags ? (
                      <button
                        type="button"
                        data-testid={`${preset.testIdPrefix}-blacklist-tag-${idx}`}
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
          handlePickTag(tag);
          setTagPickerQuery('');
        }}
        onUnpickTag={handleUnpickTag}
        query={tagPickerQuery}
        onQueryChange={setTagPickerQuery}
        onCreateTag={(name) => {
          handleCreateTag(name);
          setTagPickerQuery('');
        }}
        placeholder={t(preset.pickerPlaceholderKey)}
        noMatchText={t('batchNoMatch')}
        disabled={disabled || !editable}
        testIdPrefix={`${preset.testIdPrefix}-tag-browser`}
        inputTestId={`${preset.testIdPrefix}-tag-picker-input`}
        dropdownTestId={`${preset.testIdPrefix}-tag-picker-dropdown`}
        optionTestIdPrefix={`${preset.testIdPrefix}-tag-picker-option-`}
        createOptionTestId={`${preset.testIdPrefix}-tag-picker-create`}
      />

      <input
        type="text"
        data-testid={`${preset.testIdPrefix}-tags-input`}
        aria-label={preset.tagsInputAriaLabelKey ? t(preset.tagsInputAriaLabelKey) : undefined}
        disabled={disabled}
        value={displayedText}
        onChange={(e) => handleTextChange(e.target.value)}
        placeholder={preset.tagsInputPlaceholderKey ? t(preset.tagsInputPlaceholderKey) : undefined}
        className={cx(css.control, preset.fullWidthInput && css.controlFull)}
      />

      {chipContextMenu ? (
        <FloatingContextMenu
          x={chipContextMenu.x}
          y={chipContextMenu.y}
          testId={`${preset.testIdPrefix}-tag-context-menu`}
          header={chipContextMenu.tagName}
          onClose={() => setChipContextMenu(null)}
        >
          <button
            type="button"
            role="menuitem"
            data-testid={`${preset.testIdPrefix}-ctx-remove-tag`}
            disabled={disabled}
            onClick={() => {
              const targetIdx = chipContextMenu.idx;
              setChipContextMenu(null);
              handleRemoveIndices(new Set([targetIdx]));
            }}
            className={css.contextMenuItem}
          >
            {t('tagChipContextMenuRemove')}
          </button>
          {canBlacklistTags ? (
            <button
              type="button"
              role="menuitem"
              data-testid={`${preset.testIdPrefix}-ctx-blacklist-tag`}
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
