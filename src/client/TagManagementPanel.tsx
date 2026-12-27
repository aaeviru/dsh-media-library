import { type MouseEvent as ReactMouseEvent, useCallback, useEffect, useRef, useState } from 'react';
import type { MutationError, TagRelationRef, TagSummary, TopTagGroup } from '../types.ts';
import { BulkTagKindBackfillPanel, type TagManagementStatusPatch } from './BulkTagKindBackfillPanel.tsx';
import { TagDetailEditor, type ArchiveBlacklistRequest, type RunTagAction } from './TagDetailEditor.tsx';
import type { MediaLibraryKey } from './locales.ts';
import { describeMutationError } from './mutation-errors.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { FloatingContextMenu } from './ui/FloatingContextMenu.tsx';
import { TagBlacklistManager } from './ui/TagBlacklistManager.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import {
  getTagBadgeMeta,
  getTopGroupBadgeClass,
  getTopGroupDotClass,
  getTopGroupLabel,
} from './ui/tag-visuals.ts';

export { describeMutationError } from './mutation-errors.ts';

type Translate = (key: MediaLibraryKey) => string;

interface TagRowContextMenu {
  readonly tag: TagSummary;
  readonly x: number;
  readonly y: number;
}

export interface TagManagementFocusRequest {
  readonly tagId: number;
  readonly seq: number;
}

export function TagManagementPanel({
  t,
  mediaLibrary,
  onChanged,
  focusRequest,
  refreshToken = 0,
  blacklistRefreshToken = 0,
  degraded = false,
  onBlacklistChanged,
}: {
  t: Translate;
  mediaLibrary: MediaLibraryNamespace;
  onChanged: () => Promise<void> | void;
  focusRequest?: TagManagementFocusRequest | null | undefined;
  refreshToken?: number | undefined;
  blacklistRefreshToken?: number | undefined;
  degraded?: boolean | undefined;
  onBlacklistChanged?: (() => void) | undefined;
}) {
  const [activeSubtab, setActiveSubtab] = useState<'tags' | 'blacklist'>('tags');
  const [blacklistCount, setBlacklistCount] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [activeGroupKey, setActiveGroupKey] = useState<string>('all');
  const [showArchived, setShowArchived] = useState(false);
  const [tags, setTags] = useState<readonly TagSummary[]>([]);
  const [topGroups, setTopGroups] = useState<readonly TopTagGroup[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detachedSelected, setDetachedSelected] = useState<TagSummary | null>(null);
  const [rowContextMenu, setRowContextMenu] = useState<TagRowContextMenu | null>(null);
  const [createName, setCreateName] = useState('');
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkInvalidateToken, setBulkInvalidateToken] = useState(0);
  const [archiveBlacklistRequest, setArchiveBlacklistRequest] = useState<ArchiveBlacklistRequest | null>(null);
  const archiveBlacklistSeqRef = useRef(0);
  const reloadSeqRef = useRef(0);
  const prevRefreshTokenRef = useRef(refreshToken);

  const invalidateBulkPreview = useCallback(() => {
    setBulkInvalidateToken((n) => n + 1);
  }, []);

  const applyStatus = useCallback((patch: TagManagementStatusPatch) => {
    if (patch.message !== undefined) setMessage(patch.message);
    if (patch.error !== undefined) setError(patch.error);
  }, []);

  useEffect(() => {
    if (typeof mediaLibrary.listTagBlacklist !== 'function') return;
    let active = true;
    void mediaLibrary
      .listTagBlacklist()
      .then((res) => {
        if (active && res.ok) {
          setBlacklistCount(res.value.length);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [mediaLibrary, blacklistRefreshToken]);

  const selectedInPage = tags.find((tag) => tag.id === selectedId) ?? null;
  const selected = selectedInPage ?? (detachedSelected?.id === selectedId ? detachedSelected : null);

  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    try {
      const [res, groupsRes] = await Promise.all([
        mediaLibrary.listTags({
          query: query.trim() || undefined,
          topGroupKey: activeGroupKey === 'all' ? undefined : activeGroupKey,
          limit: 200,
          includeArchived: showArchived,
        }),
        typeof mediaLibrary.listTopTagGroups === 'function'
          ? mediaLibrary.listTopTagGroups().catch(() => null)
          : Promise.resolve(null),
      ]);
      if (seq !== reloadSeqRef.current) return;
      if (groupsRes && groupsRes.ok) {
        setTopGroups(groupsRes.value);
        if (
          activeGroupKey.startsWith('cat:') &&
          !groupsRes.value.some((g) => g.groupKey === activeGroupKey)
        ) {
          setActiveGroupKey('all');
        }
      }
      if (res.ok) {
        const nextTags = res.value.tags;
        setTags(nextTags);
        if (selectedId !== null && !nextTags.some((tag) => tag.id === selectedId)) {
          const singleRes = await mediaLibrary.listTags({
            tagIds: [selectedId],
            limit: 1,
            includeArchived: true,
          });
          if (seq !== reloadSeqRef.current) return;
          if (singleRes.ok) {
            setDetachedSelected(singleRes.value.tags[0] ?? null);
          }
        } else {
          setDetachedSelected(null);
        }
      } else {
        setError(res.error.message || t('rpcError'));
      }
    } catch (err) {
      if (seq !== reloadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reloadSeqRef.current) {
        setLoaded(true);
      }
    }
  }, [mediaLibrary, query, activeGroupKey, showArchived, selectedId, t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (prevRefreshTokenRef.current === refreshToken) return;
    prevRefreshTokenRef.current = refreshToken;
    invalidateBulkPreview();
    void reload();
  }, [refreshToken, reload, invalidateBulkPreview]);

  useEffect(() => {
    if (!focusRequest) return;
    if (selectedId === focusRequest.tagId) {
      void reload();
    } else {
      setSelectedId(focusRequest.tagId);
    }
  }, [focusRequest]);

  useEffect(() => {
    if (selectedId === null || selectedInPage) {
      setDetachedSelected(null);
      return;
    }
    let cancelled = false;
    void mediaLibrary
      .listTags({ tagIds: [selectedId], limit: 1, includeArchived: true })
      .then((res) => {
        if (!cancelled && res.ok) {
          setDetachedSelected(res.value.tags[0] ?? null);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [mediaLibrary, selectedId, selectedInPage]);

  const handleRefresh = useCallback(
    async (notifyExternal: boolean) => {
      await reload();
      if (notifyExternal) {
        await Promise.resolve(onChanged());
      }
    },
    [reload, onChanged],
  );

  const runAction: RunTagAction = useCallback(
    async (call, successMessage, after, options) => {
      const shouldRefresh = options?.refresh !== false;
      setBusy(true);
      setMessage(null);
      setError(null);
      try {
        const res = await call();
        if (!res.ok) {
          setError(res.error.message || t('rpcError'));
          return;
        }
        const value = res.value;
        if (value.ok) {
          const payload = value as unknown as Record<string, unknown>;
          if (shouldRefresh) invalidateBulkPreview();
          const nextMsg = typeof successMessage === 'function' ? successMessage(payload) : successMessage;
          if (nextMsg !== null) setMessage(nextMsg);
          after?.(payload);
          if (shouldRefresh) {
            await Promise.resolve(onChanged());
          }
        } else if ('code' in value && 'failures' in value) {
          setError(describeMutationError(t, value as MutationError));
        } else if ('code' in value) {
          setError(
            'message' in value && typeof value.message === 'string' && !shouldRefresh
              ? value.message
              : describeMutationError(t, value as MutationError),
          );
        } else {
          setError(value.message);
        }
        if (shouldRefresh) {
          await reload();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [onChanged, reload, t, invalidateBulkPreview],
  );

  const handleCreate = () =>
    runAction(
      () => mediaLibrary.createTag({ name: createName }),
      t('tagMgmtSaved'),
      (value) => {
        setCreateName('');
        if (typeof value.tagId === 'number') setSelectedId(value.tagId);
      },
    );

  const handleToggleTopGroup = (tag: TagSummary, nextPinned: boolean) => {
    setRowContextMenu(null);
    return runAction(
      () =>
        mediaLibrary.setTagTopGroup({
          tagId: tag.id,
          pinned: nextPinned,
          expectedRevision: tag.revision,
        }),
      t('tagMgmtSaved'),
    );
  };

  const handleJumpToTag = useCallback(
    (ref: TagRelationRef) => {
      if (ref.archived && !showArchived) setShowArchived(true);
      setSelectedId(ref.id);
    },
    [showArchived],
  );

  const handleBlacklistUpdated = useCallback(
    (count: number) => {
      setBlacklistCount(count);
      onBlacklistChanged?.();
    },
    [onBlacklistChanged],
  );

  const handleRowContextMenu = (ev: ReactMouseEvent<HTMLButtonElement>, tag: TagSummary) => {
    ev.preventDefault();
    setRowContextMenu({ tag, x: ev.clientX, y: ev.clientY });
  };

  return (
    <section data-testid="tag-management-panel" className={css.panel}>
      <div className={css.rowBetween}>
        <div className={css.rowTight}>
          <h3 className={css.sectionTitle}>{t('tagMgmtHeading')}</h3>
          <div className={css.sortSegmented} role="tablist" aria-label={t('tagMgmtHeading')}>
            <button
              type="button"
              role="tab"
              aria-selected={activeSubtab === 'tags'}
              data-testid="tagmgmt-subtab-tags"
              onClick={() => setActiveSubtab('tags')}
              className={cx(css.sortSegBtn, activeSubtab === 'tags' && css.sortSegBtnActive)}
            >
              {t('tagMgmtSubtabTags')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeSubtab === 'blacklist'}
              data-testid="tagmgmt-subtab-blacklist"
              onClick={() => setActiveSubtab('blacklist')}
              className={cx(css.sortSegBtn, activeSubtab === 'blacklist' && css.sortSegBtnActive)}
            >
              {t('tagMgmtSubtabBlacklist')}
              {blacklistCount !== null ? ` (${blacklistCount})` : ''}
            </button>
          </div>
        </div>
        {activeSubtab === 'tags' ? (
          <button
            type="button"
            data-testid="tagmgmt-bulk-backfill-toggle"
            aria-expanded={bulkOpen}
            disabled={busy}
            onClick={() => {
              setBulkOpen((prev) => !prev);
              invalidateBulkPreview();
            }}
            className={cx(css.btn, css.btnSm, bulkOpen && css.btnPrimary)}
          >
            {t('tagMgmtBulkBackfillToggle')}
          </button>
        ) : null}
      </div>

      {activeSubtab === 'blacklist' ? (
        <TagBlacklistManager
          t={t}
          mediaLibrary={mediaLibrary}
          degraded={degraded}
          refreshToken={blacklistRefreshToken}
          testIdPrefix="tagmgmt-blacklist"
          onChanged={(nextEntries) => handleBlacklistUpdated(nextEntries.length)}
        />
      ) : (
        <>
          {bulkOpen ? (
            <BulkTagKindBackfillPanel
              t={t}
              mediaLibrary={mediaLibrary}
              tags={tags}
              busy={busy}
              invalidateToken={bulkInvalidateToken}
              onBusyChange={setBusy}
              onStatus={applyStatus}
              onRefresh={handleRefresh}
            />
          ) : null}

          <div className={css.row}>
            <input
              type="text"
              data-testid="tagmgmt-create-input"
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !busy) void handleCreate();
              }}
              placeholder={t('tagMgmtCreatePlaceholder')}
              className={cx(css.control, css.controlFlex)}
            />
            <button
              type="button"
              data-testid="tagmgmt-create-btn"
              disabled={busy || !createName.trim()}
              onClick={() => void handleCreate()}
              className={cx(css.btn, css.btnPrimary)}
            >
              {t('tagMgmtCreateBtn')}
            </button>
          </div>

          {busy ? (
            <div data-testid="tagmgmt-busy" className={css.muted}>
              {t('tagMgmtBusy')}
            </div>
          ) : null}
          {message ? (
            <div role="status" data-testid="tagmgmt-message" className={cx(css.banner, css.bannerSuccess)}>
              {message}
            </div>
          ) : null}
          {error ? (
            <div role="alert" data-testid="tagmgmt-error" className={cx(css.banner, css.bannerDanger)}>
              {error}
            </div>
          ) : null}

          <div className={css.row}>
            <input
              type="text"
              data-testid="tagmgmt-filter-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('tagMgmtFilterPlaceholder')}
              className={cx(css.control, css.controlFlex)}
            />
            <label className={css.checkboxLabel}>
              <input
                type="checkbox"
                data-testid="tagmgmt-show-archived"
                checked={showArchived}
                onChange={(e) => setShowArchived(e.target.checked)}
              />
              {t('tagMgmtShowArchived')}
            </label>
          </div>

          <div className={css.row}>
            <div data-testid="tagmgmt-group-bar" className={css.sortSegmented}>
              <button
                type="button"
                data-testid="tagmgmt-group-all"
                onClick={() => setActiveGroupKey('all')}
                className={cx(css.sortSegBtn, activeGroupKey === 'all' && css.sortSegBtnActive)}
              >
                {t('tagGroupAll')}
              </button>
              {topGroups.map((group) => (
                <button
                  key={group.groupKey}
                  type="button"
                  data-testid={`tagmgmt-group-${group.groupKey}`}
                  onClick={() => setActiveGroupKey(group.groupKey)}
                  className={cx(
                    css.sortSegBtn,
                    css.topGroupTab,
                    activeGroupKey === group.groupKey && css.sortSegBtnActive,
                  )}
                >
                  <span className={cx(css.groupDot, getTopGroupDotClass(group))} />
                  {getTopGroupLabel(group, t)}
                </button>
              ))}
              <button
                type="button"
                data-testid="tagmgmt-group-other"
                onClick={() => setActiveGroupKey('other')}
                className={cx(css.sortSegBtn, activeGroupKey === 'other' && css.sortSegBtnActive)}
              >
                {t('tagGroupGeneral')}
              </button>
            </div>
          </div>

          {!loaded ? (
            <div data-testid="tagmgmt-loading" className={css.muted}>
              {t('tagMgmtLoading')}
            </div>
          ) : tags.length === 0 ? (
            <div data-testid="tagmgmt-empty" className={css.emptyBox}>
              {t('tagMgmtEmpty')}
            </div>
          ) : (
            <ul data-testid="tagmgmt-list" className={css.scrollList}>
              {tags.map((tag) => {
                const pinnedGroup = topGroups.find((g) => g.type === 'category' && g.tagId === tag.id);
                const badge = pinnedGroup
                  ? { label: t('tagMgmtPinnedBadge'), className: getTopGroupBadgeClass(pinnedGroup.colorSlot) }
                  : getTagBadgeMeta(tag, t);
                return (
                  <li key={tag.id}>
                    <button
                      type="button"
                      data-testid={`tagmgmt-row-${tag.id}`}
                      aria-pressed={tag.id === selectedId}
                      onClick={() => setSelectedId(tag.id)}
                      onContextMenu={(ev) => handleRowContextMenu(ev, tag)}
                      className={cx(
                        css.listRowBtn,
                        tag.id === selectedId && css.listRowBtnSelected,
                        tag.archived && css.listRowArchived,
                      )}
                    >
                      <strong>{tag.name}</strong>
                      {tag.aliases.length > 0 ? <span> ({tag.aliases.join(', ')})</span> : null}{' '}
                      <span className={css.mutedSm}>
                        [{tag.mediaCount}] · r{tag.revision}
                      </span>{' '}
                      {badge ? (
                        <span
                          data-testid={`tagmgmt-kind-badge-${tag.id}`}
                          className={cx(css.kindBadge, badge.className)}
                        >
                          {badge.label}
                        </span>
                      ) : null}
                      {(tag.parentIds?.length ?? 0) > 0 || (tag.childIds?.length ?? 0) > 0 ? (
                        <span data-testid={`tagmgmt-rel-badge-${tag.id}`} className={css.subCountBadge}>
                          {[
                            (tag.parentIds?.length ?? 0) > 0 ? `↑${tag.parentIds?.length}` : '',
                            (tag.childIds?.length ?? 0) > 0 ? `↓${tag.childIds?.length}` : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                        </span>
                      ) : null}
                      {tag.archived ? (
                        <span data-testid={`tagmgmt-archived-badge-${tag.id}`} className={css.mutedSm}>
                          {' '}
                          {t('tagMgmtArchivedBadge')}
                        </span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {selected ? (
            <TagDetailEditor
              t={t}
              mediaLibrary={mediaLibrary}
              selected={selected}
              tags={tags}
              topGroups={topGroups}
              busy={busy}
              degraded={degraded}
              archiveBlacklistRequest={archiveBlacklistRequest}
              runAction={runAction}
              onBlacklistUpdated={handleBlacklistUpdated}
              onJumpToTag={handleJumpToTag}
            />
          ) : tags.length > 0 ? (
            <div className={css.muted}>{t('tagMgmtNoSelection')}</div>
          ) : null}

          {rowContextMenu ? (() => {
            const ctxTag = rowContextMenu.tag;
            const isStructural =
              ctxTag.kind === 'performer' || ctxTag.kind === 'seller' || ctxTag.kind === 'studio';
            const isPinned = topGroups.some((g) => g.type === 'category' && g.tagId === ctxTag.id);
            return (
              <FloatingContextMenu
                x={rowContextMenu.x}
                y={rowContextMenu.y}
                testId="tagmgmt-tag-context-menu"
                header={ctxTag.name}
                onClose={() => setRowContextMenu(null)}
              >
                {ctxTag.archived ? (
                  <button type="button" role="menuitem" disabled className={css.contextMenuItem}>
                    {t('errTagArchived')}
                  </button>
                ) : isStructural ? (
                  <button type="button" role="menuitem" disabled className={css.contextMenuItem}>
                    {t('tagCtxStructuralHint')}
                  </button>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="tagmgmt-ctx-toggle-topgroup"
                    disabled={busy}
                    onClick={() => void handleToggleTopGroup(ctxTag, !isPinned)}
                    className={cx(css.contextMenuItem, isPinned && css.contextMenuItemDanger)}
                  >
                    {isPinned ? t('tagCtxUnpinTop') : t('tagCtxPinTop')}
                  </button>
                )}
                {!ctxTag.archived && typeof mediaLibrary.archiveAndBlacklistTag === 'function' ? (
                  <>
                    <div className={css.contextMenuDivider} />
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="tagmgmt-ctx-archive-blacklist"
                      disabled={busy || degraded}
                      onClick={() => {
                        setRowContextMenu(null);
                        setSelectedId(ctxTag.id);
                        archiveBlacklistSeqRef.current += 1;
                        setArchiveBlacklistRequest({
                          tagId: ctxTag.id,
                          seq: archiveBlacklistSeqRef.current,
                        });
                      }}
                      className={cx(css.contextMenuItem, css.contextMenuItemDanger)}
                    >
                      {t('tagCtxArchiveBlacklist')}
                    </button>
                  </>
                ) : null}
              </FloatingContextMenu>
            );
          })() : null}
        </>
      )}
    </section>
  );
}
