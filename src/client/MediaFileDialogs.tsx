import { useCallback, useEffect, useState } from 'react';
import { normalizePath } from '../domain/paths.ts';
import type { MediaSearchItem } from '../types.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';

const WINDOWS_ILLEGAL_DIR_CHARS_RE = /[<>:"|?*\u0000-\u001f\u007f]/;

function extractParentSubdir(relativePath: string): string {
  const norm = normalizePath(relativePath);
  const p = norm.ok ? norm.path : relativePath;
  const lastSlash = p.lastIndexOf('/');
  return lastSlash > 0 ? p.slice(0, lastSlash) : '';
}

function extractLeafFilename(relativePath: string, fallback: string): string {
  const norm = normalizePath(relativePath);
  const p = norm.ok ? norm.path : relativePath;
  const idx = p.lastIndexOf('/');
  return idx >= 0 ? p.slice(idx + 1) : p || fallback;
}

export interface MediaFileDialogsProps {
  readonly t: (key: MediaLibraryKey) => string;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly moveTarget: MediaSearchItem | null;
  readonly deleteTarget: MediaSearchItem | null;
  readonly isDegraded: boolean;
  readonly onCloseMove: () => void;
  readonly onCloseDelete: () => void;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onRevisionConflict: () => void;
  readonly onMoveSuccess: (relativePath: string) => Promise<void>;
  readonly onDeleteSuccess: (mediaId: string, trashRelativePath: string) => Promise<void>;
}

interface MoveMediaDialogProps {
  readonly t: (key: MediaLibraryKey) => string;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly target: MediaSearchItem;
  readonly isDegraded: boolean;
  readonly onClose: () => void;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onRevisionConflict: () => void;
  readonly onMoveSuccess: (relativePath: string) => Promise<void>;
}

function MoveMediaDialog({
  t,
  mediaLibrary,
  target,
  isDegraded,
  onClose,
  onBusyChange,
  onRevisionConflict,
  onMoveSuccess,
}: MoveMediaDialogProps) {
  const [subdirInput, setSubdirInput] = useState(() => extractParentSubdir(target.relativePath));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleClose = useCallback(() => {
    if (submitting) return;
    onClose();
  }, [submitting, onClose]);

  useEffect(() => {
    const handleKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [submitting, onClose]);

  const moveNorm = normalizePath(subdirInput.trim());
  const moveHasRootOrDrive =
    moveNorm.ok && (moveNorm.path.startsWith('/') || /^[A-Za-z]:/.test(moveNorm.path));
  const moveSegments = moveNorm.ok && moveNorm.path ? moveNorm.path.split('/') : [];
  const moveHasHiddenSeg = moveSegments.some((seg) => seg.startsWith('.'));
  const moveHasIllegalSeg = moveSegments.some(
    (seg) => WINDOWS_ILLEGAL_DIR_CHARS_RE.test(seg) || seg.endsWith('.'),
  );
  const moveSubdirValid =
    moveNorm.ok &&
    moveNorm.path.length > 0 &&
    !moveHasRootOrDrive &&
    !moveHasHiddenSeg &&
    !moveHasIllegalSeg;
  const moveNormalizedSubdir = moveSubdirValid ? moveNorm.path : '';
  const moveCurrentParent = extractParentSubdir(target.relativePath);
  const moveIsSameTarget = Boolean(moveSubdirValid && moveNormalizedSubdir === moveCurrentParent);
  const moveInlineError = !moveSubdirValid
    ? (!moveNorm.ok && moveNorm.code === 'PATH_TRAVERSAL_REJECTED') ||
      moveHasRootOrDrive ||
      moveHasHiddenSeg
      ? t('moveMediaErrTraversal')
      : t('moveMediaErrInvalidSubdir')
    : moveIsSameTarget
      ? t('moveMediaErrSameTarget')
      : null;
  const moveTargetPreview = moveSubdirValid
    ? `${moveNormalizedSubdir}/${extractLeafFilename(target.relativePath, target.filename)}`
    : null;
  const canConfirmMove = Boolean(moveSubdirValid && !moveIsSameTarget && !submitting && !isDegraded);

  const handleConfirmMove = useCallback(async () => {
    if (!moveSubdirValid || moveIsSameTarget || submitting || isDegraded) return;
    setSubmitting(true);
    onBusyChange(true);
    setError(null);
    try {
      const res = await mediaLibrary.moveMedia({
        mediaId: target.mediaId,
        targetSubdir: moveNormalizedSubdir,
        expectedRevision: target.revision,
      });
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
        return;
      }
      const val = res.value;
      if (!val.ok) {
        if (val.code === 'REVISION_CONFLICT') {
          setError(t('errRevisionConflict'));
          onRevisionConflict();
        } else if (val.code === 'TARGET_EXISTS') {
          setError(val.message || t('moveMediaErrTargetExists'));
        } else if (val.code === 'READ_ONLY_DEGRADED') {
          setError(t('errReadOnlyDegraded'));
        } else {
          setError(val.message || t('errGeneric'));
        }
        return;
      }
      await onMoveSuccess(val.relativePath ?? moveNormalizedSubdir);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
      onBusyChange(false);
    }
  }, [
    moveSubdirValid,
    moveIsSameTarget,
    submitting,
    isDegraded,
    mediaLibrary,
    target.mediaId,
    target.revision,
    moveNormalizedSubdir,
    t,
    onBusyChange,
    onRevisionConflict,
    onMoveSuccess,
  ]);

  return (
    <div className={css.modalBackdrop} onClick={handleClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="media-move-dialog-title"
        data-testid="media-move-dialog"
        className={css.modalDialog}
        onClick={(ev) => ev.stopPropagation()}
      >
        <h3 id="media-move-dialog-title" className={css.sectionTitle}>
          {t('moveMediaDialogTitle')}
        </h3>
        <div className={css.modalMetaBox}>
          <div>
            <strong>{target.filename}</strong>
          </div>
          <div className={css.muted}>
            {t('moveMediaCurrentPath')}: <code className={css.pathCode}>{target.relativePath}</code>
          </div>
          <div className={css.muted}>
            {t('moveMediaTagsPreserved')}: <strong>{target.tags.length}</strong>
          </div>
        </div>

        <div className={css.stackSm}>
          <label htmlFor="media-move-subdir-input" className={css.fieldLabel}>
            {t('moveMediaSubdirLabel')}
          </label>
          <input
            id="media-move-subdir-input"
            type="text"
            autoFocus
            data-testid="media-move-subdir-input"
            value={subdirInput}
            disabled={submitting}
            onChange={(ev) => {
              setSubdirInput(ev.target.value);
              setError(null);
            }}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && canConfirmMove) {
                ev.preventDefault();
                void handleConfirmMove();
              }
            }}
            placeholder={t('moveMediaSubdirPlaceholder')}
            className={cx(css.control, css.controlFull, moveInlineError && css.settingsInputError)}
          />
          {moveInlineError ? (
            <p role="alert" data-testid="media-move-validation-error" className={css.settingsError}>
              {moveInlineError}
            </p>
          ) : null}
          {moveTargetPreview ? (
            <div data-testid="media-move-target-preview" className={css.mutedSm}>
              {t('moveMediaTargetPreview')}: <code className={css.pathCode}>{moveTargetPreview}</code>
            </div>
          ) : null}
        </div>

        {error ? (
          <div role="alert" data-testid="media-move-error" className={cx(css.banner, css.bannerDanger)}>
            {error}
          </div>
        ) : null}

        <div className={css.modalFooter}>
          <button
            type="button"
            data-testid="media-move-cancel-btn"
            disabled={submitting}
            onClick={handleClose}
            className={css.btn}
          >
            {t('moveMediaCancelBtn')}
          </button>
          <button
            type="button"
            data-testid="media-move-confirm-btn"
            disabled={!canConfirmMove}
            onClick={() => void handleConfirmMove()}
            className={cx(css.btn, css.btnPrimary)}
          >
            {submitting ? t('moveMediaMovingBtn') : t('moveMediaConfirmBtn')}
          </button>
        </div>
      </div>
    </div>
  );
}

interface DeleteMediaDialogProps {
  readonly t: (key: MediaLibraryKey) => string;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly target: MediaSearchItem;
  readonly isDegraded: boolean;
  readonly onClose: () => void;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onRevisionConflict: () => void;
  readonly onDeleteSuccess: (mediaId: string, trashRelativePath: string) => Promise<void>;
}

function DeleteMediaDialog({
  t,
  mediaLibrary,
  target,
  isDegraded,
  onClose,
  onBusyChange,
  onRevisionConflict,
  onDeleteSuccess,
}: DeleteMediaDialogProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleClose = useCallback(() => {
    if (submitting) return;
    onClose();
  }, [submitting, onClose]);

  useEffect(() => {
    const handleKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [submitting, onClose]);

  const handleConfirmDelete = useCallback(async () => {
    if (submitting || isDegraded) return;
    setSubmitting(true);
    onBusyChange(true);
    setError(null);
    try {
      const res = await mediaLibrary.deleteMedia({
        mediaId: target.mediaId,
        expectedRevision: target.revision,
      });
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
        return;
      }
      const val = res.value;
      if (!val.ok) {
        if (val.code === 'REVISION_CONFLICT') {
          setError(t('errRevisionConflict'));
          onRevisionConflict();
        } else if (val.code === 'READ_ONLY_DEGRADED') {
          setError(t('errReadOnlyDegraded'));
        } else {
          setError(val.message || t('errGeneric'));
        }
        return;
      }
      await onDeleteSuccess(target.mediaId, val.trashRelativePath ?? '.trash');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
      onBusyChange(false);
    }
  }, [
    submitting,
    isDegraded,
    mediaLibrary,
    target.mediaId,
    target.revision,
    t,
    onBusyChange,
    onRevisionConflict,
    onDeleteSuccess,
  ]);

  return (
    <div className={css.modalBackdrop} onClick={handleClose}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="media-delete-dialog-title"
        data-testid="media-delete-dialog"
        className={css.modalDialog}
        onClick={(ev) => ev.stopPropagation()}
      >
        <h3 id="media-delete-dialog-title" className={css.sectionTitle}>
          {t('deleteMediaDialogTitle')}
        </h3>
        <div className={css.modalMetaBox}>
          <div>
            <strong>{target.filename}</strong>
          </div>
          <div className={css.muted}>
            {t('deleteMediaCurrentPath')}: <code className={css.pathCode}>{target.relativePath}</code>
          </div>
          <div className={css.muted}>
            {t('deleteMediaBoundTags')}: <strong>{target.tags.length}</strong>
          </div>
        </div>
        <div className={cx(css.banner, css.bannerWarn)}>
          {t('deleteMediaDialogWarning')}
        </div>

        {error ? (
          <div role="alert" data-testid="media-delete-error" className={cx(css.banner, css.bannerDanger)}>
            {error}
          </div>
        ) : null}

        <div className={css.modalFooter}>
          <button
            type="button"
            data-testid="media-delete-cancel-btn"
            disabled={submitting}
            onClick={handleClose}
            className={css.btn}
          >
            {t('deleteMediaCancelBtn')}
          </button>
          <button
            type="button"
            data-testid="media-delete-confirm-btn"
            disabled={submitting || isDegraded}
            onClick={() => void handleConfirmDelete()}
            className={cx(css.btn, css.btnDanger)}
          >
            {submitting ? t('deleteMediaDeletingBtn') : t('deleteMediaConfirmBtn')}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Indexed media move and soft-delete confirmation modals (Issue #83).
 */
export function MediaFileDialogs({
  t,
  mediaLibrary,
  moveTarget,
  deleteTarget,
  isDegraded,
  onCloseMove,
  onCloseDelete,
  onBusyChange,
  onRevisionConflict,
  onMoveSuccess,
  onDeleteSuccess,
}: MediaFileDialogsProps) {
  return (
    <>
      {moveTarget ? (
        <MoveMediaDialog
          key={moveTarget.mediaId}
          t={t}
          mediaLibrary={mediaLibrary}
          target={moveTarget}
          isDegraded={isDegraded}
          onClose={onCloseMove}
          onBusyChange={onBusyChange}
          onRevisionConflict={onRevisionConflict}
          onMoveSuccess={onMoveSuccess}
        />
      ) : null}
      {deleteTarget ? (
        <DeleteMediaDialog
          key={deleteTarget.mediaId}
          t={t}
          mediaLibrary={mediaLibrary}
          target={deleteTarget}
          isDegraded={isDegraded}
          onClose={onCloseDelete}
          onBusyChange={onBusyChange}
          onRevisionConflict={onRevisionConflict}
          onDeleteSuccess={onDeleteSuccess}
        />
      ) : null}
    </>
  );
}
