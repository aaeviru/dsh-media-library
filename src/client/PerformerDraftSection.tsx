import { useEffect, useMemo, useState } from 'react';
import type {
  PerformerAliasPolicy,
  PerformerCandidateTag,
  PerformerReviewReason,
  TagSummary,
} from '../types.ts';
import type { BackfillPerformerDraft, BackfillPerformerResolution } from './backfill-draft.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { TagPicker } from './ui/TagPicker.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import { getTagBadgeMeta } from './ui/tag-visuals.ts';

type TranslateFn = (key: MediaLibraryKey) => string;

export interface PerformerDraftSectionProps {
  readonly t: TranslateFn;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly performers: readonly BackfillPerformerDraft[];
  readonly disabled: boolean;
  readonly scopeKey: string;
  readonly onResolve: (normalizedName: string, resolution: BackfillPerformerResolution) => void;
}

interface PerformerDraftEditorProps {
  readonly t: TranslateFn;
  readonly performer: BackfillPerformerDraft;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly disabled: boolean;
  readonly onResolve: (resolution: BackfillPerformerResolution) => void;
  readonly onCancelEdit?: (() => void) | undefined;
}

function performerReasonLabel(t: TranslateFn, reason: PerformerReviewReason): string {
  if (reason === 'ambiguous') return t('performerPendingReasonAmbiguous');
  if (reason === 'archived_target') return t('performerPendingReasonArchived');
  return t('performerPendingReasonUnknown');
}

function getInitialCandidateTags(performer: BackfillPerformerDraft): readonly PerformerCandidateTag[] {
  if (performer.status === 'pending') return performer.candidateTags;
  if (performer.status === 'auto') {
    return [{ id: performer.tagId, name: performer.tagName, kind: 'performer' }];
  }
  if (performer.originalCandidates && performer.originalCandidates.length > 0) {
    return performer.originalCandidates;
  }
  if (performer.origin === 'auto' && performer.originalAutoTagId && performer.originalAutoTagName) {
    return [{ id: performer.originalAutoTagId, name: performer.originalAutoTagName, kind: 'performer' }];
  }
  return [];
}

function getInitialReason(performer: BackfillPerformerDraft): PerformerReviewReason | null {
  if (performer.status === 'pending') return performer.reason;
  if (performer.status !== 'auto' && performer.origin === 'pending') {
    return performer.originalReason ?? 'unknown';
  }
  return null;
}

function PerformerDraftEditor({
  t,
  performer,
  mediaLibrary,
  disabled,
  onResolve,
  onCancelEdit,
}: PerformerDraftEditorProps) {
  const candidateTags = useMemo(() => getInitialCandidateTags(performer), [performer]);
  const reason = getInitialReason(performer);

  const initialSelectedTag = useMemo<{ readonly id: number; readonly name: string } | null>(() => {
    if (performer.status === 'bound' || performer.status === 'auto') {
      return { id: performer.tagId, name: performer.tagName };
    }
    return candidateTags.length > 0 ? { id: candidateTags[0]!.id, name: candidateTags[0]!.name } : null;
  }, [performer, candidateTags]);

  const [pickerQuery, setPickerQuery] = useState(initialSelectedTag?.name ?? '');
  const [tagOptions, setTagOptions] = useState<readonly TagSummary[]>([]);
  const [selectedTag, setSelectedTag] = useState<{ readonly id: number; readonly name: string } | null>(
    initialSelectedTag,
  );
  const [newTagName, setNewTagName] = useState(
    performer.status === 'created' ? performer.newTagName : performer.rawName,
  );
  const [rememberRule, setRememberRule] = useState<boolean>(
    performer.status === 'bound' || performer.status === 'created' ? performer.rememberRule : true,
  );
  const [rulePolicy, setRulePolicy] = useState<PerformerAliasPolicy>(
    performer.status === 'bound' || performer.status === 'created'
      ? performer.rulePolicy
      : reason === 'ambiguous'
        ? 'always_ask'
        : 'auto',
  );

  useEffect(() => {
    let active = true;
    const trimmed = pickerQuery.trim();
    const timer = setTimeout(() => {
      void mediaLibrary
        .listTags({ query: trimmed || undefined, limit: 20 })
        .then((res) => {
          if (active && res.ok) setTagOptions(res.value.tags.filter((tag) => !tag.archived));
        })
        .catch(() => undefined);
    }, 80);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [mediaLibrary, pickerQuery]);

  const normKey = performer.normalizedName;

  return (
    <div data-testid={`backfill-performer-editor-${normKey}`} className={css.performerPickerCard}>
      <div className={css.rowBetween}>
        <span>
          <strong>{performer.rawName}</strong>
          {reason ? <span className={css.warnText}>({performerReasonLabel(t, reason)})</span> : null}
        </span>
        {onCancelEdit ? (
          <button type="button" disabled={disabled} onClick={onCancelEdit} className={cx(css.btn, css.btnXs)}>
            {t('performerCancelEditBtn')}
          </button>
        ) : null}
      </div>

      {candidateTags.length > 0 ? (
        <div className={css.rowTight}>
          <span className={css.mutedSm}>{t('backfillPerformerQuickCandidates')}</span>
          {candidateTags.map((cand) => {
            const isSelected = selectedTag?.id === cand.id;
            return (
              <button
                key={cand.id}
                type="button"
                data-testid={`backfill-perf-candidate-${normKey}-${cand.id}`}
                disabled={disabled}
                onClick={() => {
                  setSelectedTag({ id: cand.id, name: cand.name });
                  setPickerQuery(cand.name);
                }}
                className={cx(css.pillChip, isSelected ? css.pillChipActive : css.pillChipWarn)}
              >
                {isSelected ? '✓ ' : ''}#{cand.id} {cand.name}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className={css.row}>
        <TagPicker
          query={pickerQuery}
          onQueryChange={(next) => {
            setPickerQuery(next);
            if (selectedTag && next.trim() !== selectedTag.name) setSelectedTag(null);
          }}
          candidates={tagOptions}
          selectedTagId={selectedTag?.id ?? null}
          getTagBadge={(tag) => getTagBadgeMeta(tag, t)}
          onSelectTag={(tag) => {
            setSelectedTag({ id: tag.id, name: tag.name });
            setPickerQuery(tag.name);
          }}
          placeholder={t('performerSearchTagPlaceholder')}
          noMatchText={t('performerNoMatchingTags')}
          disabled={disabled}
          inputTestId={`backfill-perf-picker-input-${normKey}`}
          dropdownTestId={`backfill-perf-picker-dropdown-${normKey}`}
          optionTestIdPrefix={`backfill-perf-picker-option-${normKey}-`}
          ariaLabel={`${t('performerSearchTagPlaceholder')} (${performer.rawName})`}
        />
        <button
          type="button"
          data-testid={`backfill-perf-bind-btn-${normKey}`}
          disabled={disabled || !selectedTag}
          onClick={() => {
            if (!selectedTag) return;
            onResolve({
              mode: 'bind_existing',
              tagId: selectedTag.id,
              tagName: selectedTag.name,
              rememberRule,
              rulePolicy,
            });
          }}
          className={cx(css.btn, css.btnPrimary)}
        >
          {t('performerBindBtn')}
        </button>
      </div>

      <div className={css.row}>
        <input
          type="text"
          aria-label={t('backfillPerformerNewNameLabel')}
          data-testid={`backfill-perf-new-name-${normKey}`}
          value={newTagName}
          disabled={disabled}
          onChange={(e) => setNewTagName(e.target.value)}
          placeholder={performer.rawName}
          className={cx(css.control, css.controlFlex)}
        />
        <button
          type="button"
          data-testid={`backfill-perf-create-btn-${normKey}`}
          disabled={disabled || !newTagName.trim()}
          onClick={() =>
            onResolve({
              mode: 'create_performer_tag',
              newTagName: newTagName.trim(),
              rememberRule,
              rulePolicy,
            })
          }
          className={css.btn}
        >
          {t('performerCreateBtn')}
        </button>
        <button
          type="button"
          data-testid={`backfill-perf-skip-btn-${normKey}`}
          disabled={disabled}
          onClick={() => onResolve({ mode: 'skip' })}
          className={css.btn}
        >
          {t('performerSkipBtn')}
        </button>
      </div>

      <div className={css.row}>
        <label className={css.checkboxLabel}>
          <input
            type="checkbox"
            data-testid={`backfill-perf-remember-${normKey}`}
            checked={rememberRule}
            disabled={disabled}
            onChange={(e) => setRememberRule(e.target.checked)}
          />
          <span>{t('performerRememberRule')}</span>
        </label>

        {rememberRule ? (
          <div className={css.rowTight}>
            <span className={css.mutedSm}>{t('backfillPerformerPolicyLabel')}</span>
            <div role="group" aria-label={t('backfillPerformerPolicyLabel')} className={css.sortSegmented}>
              <button
                type="button"
                data-testid={`backfill-perf-policy-auto-${normKey}`}
                aria-pressed={rulePolicy === 'auto'}
                disabled={disabled}
                onClick={() => setRulePolicy('auto')}
                className={cx(css.sortSegBtn, rulePolicy === 'auto' && css.sortSegBtnActive)}
              >
                {t('backfillPerformerPolicyAuto')}
              </button>
              <button
                type="button"
                data-testid={`backfill-perf-policy-always_ask-${normKey}`}
                aria-pressed={rulePolicy === 'always_ask'}
                disabled={disabled}
                onClick={() => setRulePolicy('always_ask')}
                className={cx(css.sortSegBtn, rulePolicy === 'always_ask' && css.sortSegBtnActive)}
              >
                {t('backfillPerformerPolicyAlwaysAsk')}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Renders resolved performer chips and inline resolution editors for a backfill draft.
 * Automatically clears the open edit state whenever `scopeKey` changes.
 */
export function PerformerDraftSection({
  t,
  mediaLibrary,
  performers,
  disabled,
  scopeKey,
  onResolve,
}: PerformerDraftSectionProps) {
  const [editingPerformerKey, setEditingPerformerKey] = useState<string | null>(null);

  useEffect(() => {
    setEditingPerformerKey(null);
  }, [scopeKey]);

  if (performers.length === 0) return null;

  const editingTarget = editingPerformerKey
    ? performers.find((p) => p.normalizedName === editingPerformerKey && p.status !== 'pending') ?? null
    : null;

  return (
    <div data-testid="backfill-performer-section" className={css.performerCard}>
      <strong>{t('backfillPerformerHeading')}</strong>
      {performers.some((p) => p.status !== 'pending') ? (
        <div className={css.rowTight}>
          {performers.map((p) => {
            if (p.status === 'pending') return null;
            const isEditing = editingPerformerKey === p.normalizedName;
            const chipTone =
              p.status === 'auto'
                ? css.pillChipSuccess
                : p.status === 'bound' || p.status === 'created'
                  ? css.pillChipActive
                  : undefined;
            const label =
              p.status === 'auto'
                ? `✓ ${p.rawName} → #${p.tagId} ${p.tagName} (${t('performerAutoMatched')})`
                : p.status === 'bound'
                  ? `✓ ${p.rawName} → #${p.tagId} ${p.tagName} (${t('backfillPerformerBound')})`
                  : p.status === 'created'
                    ? `+ ${p.rawName} → ${p.newTagName} (${t('backfillPerformerCreated')})`
                    : `${t('performerSkipped')}: ${p.rawName}`;

            return (
              <span
                key={p.normalizedName}
                data-testid={`backfill-performer-chip-${p.normalizedName}`}
                data-performer-status={p.status}
                className={cx(css.pillChip, css.pillChipStatic, chipTone)}
              >
                <span>{label}</span>
                {!disabled ? (
                  <>
                    <button
                      type="button"
                      data-testid={`backfill-performer-edit-${p.normalizedName}`}
                      onClick={() => setEditingPerformerKey(isEditing ? null : p.normalizedName)}
                      className={css.inlineLinkBtn}
                    >
                      {t('performerEditBtn')}
                    </button>
                    {p.status !== 'auto' ? (
                      <button
                        type="button"
                        data-testid={`backfill-performer-reset-${p.normalizedName}`}
                        onClick={() => {
                          setEditingPerformerKey(null);
                          onResolve(p.normalizedName, { mode: 'reset' });
                        }}
                        className={css.inlineLinkBtn}
                      >
                        {t('backfillPerformerResetBtn')}
                      </button>
                    ) : null}
                  </>
                ) : null}
              </span>
            );
          })}
        </div>
      ) : null}

      {editingTarget ? (
        <PerformerDraftEditor
          key={`edit-${editingTarget.normalizedName}`}
          t={t}
          performer={editingTarget}
          mediaLibrary={mediaLibrary}
          disabled={disabled}
          onCancelEdit={() => setEditingPerformerKey(null)}
          onResolve={(resolution) => {
            setEditingPerformerKey(null);
            onResolve(editingTarget.normalizedName, resolution);
          }}
        />
      ) : null}

      {performers.map((p) =>
        p.status === 'pending' ? (
          <PerformerDraftEditor
            key={`pending-${p.normalizedName}`}
            t={t}
            performer={p}
            mediaLibrary={mediaLibrary}
            disabled={disabled}
            onResolve={(resolution) => onResolve(p.normalizedName, resolution)}
          />
        ) : null,
      )}
    </div>
  );
}
