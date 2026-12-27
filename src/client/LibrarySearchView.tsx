import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useState,
} from 'react';
import type { MediaFileStatus, MediaSearchItem, TagKind, TopTagGroup } from '../types.ts';
import { BatchTagBar } from './BatchTagBar.tsx';
import { MediaFileDialogs } from './MediaFileDialogs.tsx';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { FloatingContextMenu } from './ui/FloatingContextMenu.tsx';
import { MediaSortControls } from './ui/MediaSortControls.tsx';
import { Tag, cx, type TagTone } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import {
  buildTagVisualTooltip,
  getTagSemanticChipClass,
  getTopGroupDotClass,
  getTopGroupLabel,
} from './ui/tag-visuals.ts';
import type { MediaLibrarySearchState } from './useMediaLibrarySearch.ts';

type Translate = (key: MediaLibraryKey) => string;

interface ContextMenuState {
  readonly item: MediaSearchItem;
  readonly mediaId: string;
  readonly filename: string;
  readonly x: number;
  readonly y: number;
}

type TagContextMenuState =
  | {
      readonly kind: 'group';
      readonly group: TopTagGroup;
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly kind: 'tag';
      readonly tagId: number;
      readonly tagName: string;
      readonly tagKind?: TagKind | undefined;
      readonly revision?: number | undefined;
      readonly x: number;
      readonly y: number;
    };

export interface LibrarySearchViewProps {
  readonly t: Translate;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly hidden: boolean;
  readonly search: MediaLibrarySearchState;
  readonly emptyLibrary: boolean;
  readonly isDegraded: boolean;
  readonly pendingMediaId: string | null;
  readonly tagCatalogRefreshToken: number;
  readonly onAction: (action: 'open' | 'reveal', mediaId: string) => Promise<void>;
  readonly onOpenBackfill: (mediaId: string) => void;
  readonly onOpenTagManagement: (tagId: number) => void;
  readonly onExternalTagsChanged: () => Promise<void>;
  readonly onMediaFileOpSuccess: (message: string) => Promise<void>;
}

export function LibrarySearchView({
  t,
  mediaLibrary,
  hidden,
  search,
  emptyLibrary,
  isDegraded,
  pendingMediaId,
  tagCatalogRefreshToken,
  onAction,
  onOpenBackfill,
  onOpenTagManagement,
  onExternalTagsChanged,
  onMediaFileOpSuccess,
}: LibrarySearchViewProps) {
  const [selectedMediaIds, setSelectedMediaIds] = useState<ReadonlySet<string>>(new Set());
  const [draggingGroupKey, setDraggingGroupKey] = useState<string | null>(null);
  const [dragOverGroupKey, setDragOverGroupKey] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [tagContextMenu, setTagContextMenu] = useState<TagContextMenuState | null>(null);
  const [moveTarget, setMoveTarget] = useState<MediaSearchItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MediaSearchItem | null>(null);
  const [fileOpBusy, setFileOpBusy] = useState(false);

  useEffect(() => {
    setSelectedMediaIds((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(search.items.map((item) => item.mediaId));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [search.items]);

  useEffect(() => {
    if (!hidden) return;
    setContextMenu(null);
    setTagContextMenu(null);
  }, [hidden]);

  const toggleMediaSelected = useCallback((mediaId: string) => {
    setSelectedMediaIds((prev) => {
      const next = new Set(prev);
      if (next.has(mediaId)) next.delete(mediaId);
      else next.add(mediaId);
      return next;
    });
  }, []);

  const runMediaAction = useCallback(
    async (action: 'open' | 'reveal', mediaId: string) => {
      setContextMenu(null);
      await onAction(action, mediaId);
    },
    [onAction],
  );

  const handleReorderTopGroups = useCallback(
    async (sourceKey: string, targetKey: string) => {
      if (!sourceKey || !targetKey || sourceKey === targetKey) return;
      const keys = search.topGroups.map((g) => g.groupKey);
      const fromIdx = keys.indexOf(sourceKey);
      const toIdx = keys.indexOf(targetKey);
      if (fromIdx < 0 || toIdx < 0) return;
      const [moved] = keys.splice(fromIdx, 1);
      keys.splice(toIdx, 0, moved!);
      try {
        const res = await mediaLibrary.reorderTopTagGroups({ groupKeys: keys });
        if (res.ok && res.value.ok) {
          search.setTopGroups(res.value.groups);
          await onExternalTagsChanged();
        } else if (res.ok && !res.value.ok) {
          search.setLoadError(res.value.message);
        }
      } catch (err) {
        search.setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [search.topGroups, search.setTopGroups, search.setLoadError, mediaLibrary, onExternalTagsChanged],
  );

  const handleMoveTopGroupStep = useCallback(
    async (groupKey: string, delta: -1 | 1) => {
      setTagContextMenu(null);
      const idx = search.topGroups.findIndex((g) => g.groupKey === groupKey);
      const target = search.topGroups[idx + delta];
      if (!target) return;
      await handleReorderTopGroups(groupKey, target.groupKey);
    },
    [search.topGroups, handleReorderTopGroups],
  );

  const handleSetTagTopGroupFromLibrary = useCallback(
    async (tagId: number, pinned: boolean, knownRevision?: number) => {
      setTagContextMenu(null);
      try {
        let revision = knownRevision;
        if (revision === undefined) {
          const singleRes = await mediaLibrary.listTags({
            tagIds: [tagId],
            limit: 1,
            includeArchived: true,
          });
          if (!singleRes.ok || !singleRes.value.tags[0]) return;
          revision = singleRes.value.tags[0].revision;
        }
        const res = await mediaLibrary.setTagTopGroup({
          tagId,
          pinned,
          expectedRevision: revision,
        });
        if (res.ok && res.value.ok) {
          await onExternalTagsChanged();
        } else if (res.ok && !res.value.ok) {
          search.setLoadError(res.value.message);
        }
      } catch (err) {
        search.setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [mediaLibrary, onExternalTagsChanged, search.setLoadError],
  );

  const handleRowContextMenu = useCallback(
    (ev: ReactMouseEvent<HTMLTableRowElement>, item: MediaSearchItem) => {
      ev.preventDefault();
      setContextMenu({
        item,
        mediaId: item.mediaId,
        filename: item.filename,
        x: ev.clientX,
        y: ev.clientY,
      });
    },
    [],
  );

  const openMoveDialog = useCallback((item: MediaSearchItem) => {
    setContextMenu(null);
    setDeleteTarget(null);
    setMoveTarget(item);
  }, []);

  const closeMoveDialog = useCallback(() => {
    setMoveTarget(null);
  }, []);

  const openDeleteDialog = useCallback((item: MediaSearchItem) => {
    setContextMenu(null);
    setMoveTarget(null);
    setDeleteTarget(item);
  }, []);

  const closeDeleteDialog = useCallback(() => {
    setDeleteTarget(null);
  }, []);

  const handleFileOpRevisionConflict = useCallback(() => {
    void search.executeSearch({ preserveAppliedFilters: true });
  }, [search.executeSearch]);

  const handleMoveSuccess = useCallback(
    async (relativePath: string) => {
      setMoveTarget(null);
      await Promise.all([
        search.executeSearch({ preserveAppliedFilters: true }),
        onMediaFileOpSuccess(`${t('moveMediaSuccessPrefix')} ${relativePath}`),
      ]);
    },
    [search.executeSearch, onMediaFileOpSuccess, t],
  );

  const handleDeleteSuccess = useCallback(
    async (deletedId: string, trashRelativePath: string | null, purgedMissing?: boolean) => {
      setDeleteTarget(null);
      setSelectedMediaIds((prev) => {
        if (!prev.has(deletedId)) return prev;
        const next = new Set(prev);
        next.delete(deletedId);
        return next;
      });
      const statusText = purgedMissing
        ? t('deleteMediaPurgedSuccess')
        : `${t('deleteMediaSuccessPrefix')} ${trashRelativePath ?? '.trash'}`;
      await Promise.all([
        search.executeSearch({ preserveAppliedFilters: true }),
        onMediaFileOpSuccess(statusText),
        search.reloadCurrentTags(),
      ]);
    },
    [search.executeSearch, search.reloadCurrentTags, onMediaFileOpSuccess, t],
  );

  const handleProbeRecovered = useCallback(
    (mediaId: string) => {
      search.updateItemStatus(mediaId, 'indexed');
      setDeleteTarget((prev) =>
        prev && prev.mediaId === mediaId ? { ...prev, status: 'indexed' } : prev,
      );
    },
    [search.updateItemStatus],
  );

  const handleRowKeyDown = useCallback(
    (ev: ReactKeyboardEvent<HTMLTableRowElement>, item: MediaSearchItem) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void runMediaAction('open', item.mediaId);
      } else if (ev.key === 'r' || ev.key === 'R') {
        ev.preventDefault();
        void runMediaAction('reveal', item.mediaId);
      } else if (ev.key === 'Escape') {
        setContextMenu(null);
      }
    },
    [runMediaAction],
  );

  const renderStatusBadge = (st: MediaFileStatus) => {
    let label = t('statusIndexed');
    let tone: TagTone = 'success';
    if (st === 'missing') {
      label = t('statusMissing');
      tone = 'danger';
    } else if (st === 'offline') {
      label = t('statusOffline');
      tone = 'warning';
    } else if (st === 'unmapped') {
      label = t('statusUnmapped');
      tone = 'warning';
    } else if (st === 'permission_denied') {
      label = t('statusPermission');
      tone = 'danger';
    }
    return (
      <span data-testid={`media-status-${st}`}>
        <Tag tone={tone}>{label}</Tag>
      </span>
    );
  };

  return (
    <>
      <div
        data-testid="library-main-view"
        hidden={hidden}
        className={cx(css.stackMd, hidden && css.hiddenTab)}
      >
        <section className={css.panel}>
          <div className={css.filterGrid}>
            <div className={css.stackSm}>
              <label className={css.fieldLabel}>{t('searchKeywordLabel')}</label>
              <input
                type="text"
                data-testid="search-keyword-input"
                value={search.keyword}
                onChange={(e) => search.setKeyword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void search.executeSearch();
                }}
                placeholder={t('searchKeywordPlaceholder')}
                className={css.control}
              />
            </div>

            <div className={css.stackSm}>
              <div className={css.rowBetween}>
                <label className={css.fieldLabel}>{t('catalogLabel')}</label>
                <div className={css.rowTight}>
                  <button
                    type="button"
                    data-testid="catalog-mode-exact"
                    onClick={() => search.setCatalogMatchMode('exact')}
                    className={cx(
                      css.btn,
                      css.btnXs,
                      search.catalogMatchMode === 'exact' && css.btnActive,
                    )}
                  >
                    {t('catalogExact')}
                  </button>
                  <button
                    type="button"
                    data-testid="catalog-mode-prefix"
                    onClick={() => search.setCatalogMatchMode('prefix')}
                    className={cx(
                      css.btn,
                      css.btnXs,
                      search.catalogMatchMode === 'prefix' && css.btnActive,
                    )}
                  >
                    {t('catalogPrefix')}
                  </button>
                </div>
              </div>
              <input
                type="text"
                data-testid="search-catalog-input"
                value={search.catalogNumber}
                onChange={(e) => search.setCatalogNumber(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void search.executeSearch();
                }}
                placeholder={t('catalogPlaceholder')}
                className={css.control}
              />
            </div>

            <div className={css.stackSm}>
              <label className={css.fieldLabel}>{t('dateFromLabel')}</label>
              <input
                type="text"
                data-testid="search-date-from-input"
                value={search.dateFrom}
                onChange={(e) => search.setDateFrom(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void search.executeSearch();
                }}
                placeholder="YYYY-MM-DD"
                className={css.control}
              />
            </div>

            <div className={css.stackSm}>
              <label className={css.fieldLabel}>{t('dateToLabel')}</label>
              <input
                type="text"
                data-testid="search-date-to-input"
                value={search.dateTo}
                onChange={(e) => search.setDateTo(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void search.executeSearch();
                }}
                placeholder="YYYY-MM-DD"
                className={css.control}
              />
            </div>
          </div>

          <div className={css.stack}>
            <div className={css.row}>
              <label className={css.fieldLabel}>{t('tagFilterLabel')}</label>
              <input
                type="text"
                data-testid="tag-search-input"
                value={search.tagSearchInput}
                onChange={(e) => search.setTagSearchInput(e.target.value)}
                placeholder={t('tagSearchPlaceholder')}
                className={cx(css.control, css.controlFlex)}
              />
              <button
                type="button"
                data-testid="untagged-only-toggle-btn"
                aria-pressed={search.untaggedOnly}
                onClick={search.handleToggleUntaggedOnly}
                className={cx(css.btn, search.untaggedOnly && css.btnActive)}
              >
                {t('untaggedOnlyToggle')}
              </button>
              <button
                type="button"
                data-testid="search-submit-btn"
                disabled={search.searching}
                onClick={() => void search.executeSearch()}
                className={cx(css.btn, css.btnPrimary)}
              >
                {search.searching ? t('searchingBtn') : t('searchBtn')}
              </button>
              <button
                type="button"
                data-testid="search-reset-btn"
                onClick={search.handleResetFilters}
                className={css.btn}
              >
                {t('clearFiltersBtn')}
              </button>
            </div>

            {search.topGroups.length > 0 ? (
              <div className={css.rowBetween}>
                <div data-testid="tag-top-groups-bar" className={css.sortSegmented}>
                  <button
                    type="button"
                    data-testid="tag-group-tab-all"
                    onClick={() => search.setActiveTopGroupKey('all')}
                    className={cx(
                      css.sortSegBtn,
                      search.activeTopGroupKey === 'all' && css.sortSegBtnActive,
                    )}
                  >
                    {t('tagGroupAll')}
                  </button>
                  {search.topGroups.map((group) => {
                    const isActive = search.activeTopGroupKey === group.groupKey;
                    const isDragging = draggingGroupKey === group.groupKey;
                    const isDragOver =
                      dragOverGroupKey === group.groupKey && draggingGroupKey !== group.groupKey;
                    return (
                      <button
                        key={group.groupKey}
                        type="button"
                        draggable={!isDegraded}
                        data-testid={`tag-group-tab-${group.groupKey}`}
                        onClick={() => search.setActiveTopGroupKey(group.groupKey)}
                        onContextMenu={(ev) => {
                          ev.preventDefault();
                          setContextMenu(null);
                          setTagContextMenu({ kind: 'group', group, x: ev.clientX, y: ev.clientY });
                        }}
                        onDragStart={(ev) => {
                          if (isDegraded) return;
                          setDraggingGroupKey(group.groupKey);
                          ev.dataTransfer.effectAllowed = 'move';
                          ev.dataTransfer.setData('text/plain', group.groupKey);
                        }}
                        onDragOver={(ev) => {
                          if (!draggingGroupKey || draggingGroupKey === group.groupKey) return;
                          ev.preventDefault();
                          setDragOverGroupKey(group.groupKey);
                        }}
                        onDragLeave={() => {
                          setDragOverGroupKey((prev) => (prev === group.groupKey ? null : prev));
                        }}
                        onDrop={(ev) => {
                          if (isDegraded) return;
                          ev.preventDefault();
                          const sourceKey = draggingGroupKey ?? ev.dataTransfer.getData('text/plain');
                          setDraggingGroupKey(null);
                          setDragOverGroupKey(null);
                          void handleReorderTopGroups(sourceKey, group.groupKey);
                        }}
                        onDragEnd={() => {
                          setDraggingGroupKey(null);
                          setDragOverGroupKey(null);
                        }}
                        className={cx(
                          css.sortSegBtn,
                          css.topGroupTab,
                          !isDegraded && css.topGroupTabDraggable,
                          isActive && css.sortSegBtnActive,
                          isDragging && css.topGroupTabDragging,
                          isDragOver && css.topGroupTabDragOver,
                        )}
                      >
                        {!isDegraded ? <span className={css.dragGrip}>⋮⋮</span> : null}
                        <span className={cx(css.groupDot, getTopGroupDotClass(group))} />
                        {getTopGroupLabel(group, t)} ({group.tagCount})
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    data-testid="tag-group-tab-other"
                    onClick={() => search.setActiveTopGroupKey('other')}
                    className={cx(
                      css.sortSegBtn,
                      search.activeTopGroupKey === 'other' && css.sortSegBtnActive,
                    )}
                  >
                    {t('tagGroupGeneral')}
                  </button>
                </div>
                <span className={css.mutedSm}>{t('tagTopGroupsHint')}</span>
              </div>
            ) : null}

            {search.selectedTags.length > 0 ? (
              <div data-testid="active-tag-filters" className={css.rowTight}>
                <span className={css.muted}>{t('activeTagFilters')}</span>
                {search.selectedTags.map((tag) => {
                  const live = search.availableTags.find((item) => item.id === tag.id);
                  const descCount = live?.activeDescendantCount ?? tag.activeDescendantCount ?? 0;
                  const visualSource = live ?? tag;
                  return (
                    <button
                      key={tag.id}
                      type="button"
                      data-testid={`active-tag-chip-${tag.id}`}
                      title={buildTagVisualTooltip(tag.name, visualSource, t)}
                      onClick={() => search.toggleTagSelection(tag)}
                      className={cx(
                        css.pillChip,
                        getTagSemanticChipClass(visualSource),
                        css.pillChipActive,
                      )}
                    >
                      {tag.name}
                      {descCount > 0 ? (
                        <span className={css.mutedSm}>
                          ({t('tagFilterIncludesDescendants').replace('{count}', String(descCount))})
                        </span>
                      ) : null}{' '}
                      ×
                    </button>
                  );
                })}
              </div>
            ) : null}

            {search.availableTags.length > 0 ? (
              <div data-testid="tag-suggestions-list" className={css.suggestionsList}>
                {search.availableTags.slice(0, 24).map((tag) => {
                  const isSelected = search.selectedTags.some((item) => item.id === tag.id);
                  const isPinned = search.topGroups.some(
                    (g) => g.type === 'category' && g.tagId === tag.id,
                  );
                  const aliasLabel =
                    tag.aliases.length > 0 ? ` (${tag.aliases.slice(0, 2).join(', ')})` : '';
                  return (
                    <button
                      key={tag.id}
                      type="button"
                      data-testid={`tag-option-${tag.id}`}
                      title={buildTagVisualTooltip(tag.name, tag, t)}
                      onClick={() =>
                        search.toggleTagSelection({
                          id: tag.id,
                          name: tag.name,
                          activeDescendantCount: tag.activeDescendantCount,
                          kind: tag.kind,
                          topGroupColorSlot: tag.topGroupColorSlot,
                          topGroupNames: tag.topGroupNames,
                        })
                      }
                      onContextMenu={(ev) => {
                        ev.preventDefault();
                        setContextMenu(null);
                        setTagContextMenu({
                          kind: 'tag',
                          tagId: tag.id,
                          tagName: tag.name,
                          tagKind: tag.kind,
                          revision: tag.revision,
                          x: ev.clientX,
                          y: ev.clientY,
                        });
                      }}
                      className={cx(
                        css.pillChip,
                        getTagSemanticChipClass(tag),
                        isSelected && css.pillChipActive,
                      )}
                    >
                      {isPinned ? <span className={css.mutedSm}>★</span> : null}
                      {tag.name}
                      {aliasLabel}
                      {(tag.activeDescendantCount ?? 0) > 0 ? (
                        <span
                          data-testid={`tag-descendant-badge-${tag.id}`}
                          className={css.subCountBadge}
                        >
                          {t('tagDescendantCountHint').replace(
                            '{count}',
                            String(tag.activeDescendantCount ?? 0),
                          )}
                        </span>
                      ) : null}{' '}
                      <span className={css.mutedSm}>[{tag.mediaCount}]</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {search.tagAmbiguousAliases.length > 0 ? (
              <div data-testid="ambiguous-alias-warning" className={cx(css.banner, css.bannerWarn)}>
                {search.tagAmbiguousAliases.map((amb) => (
                  <div key={amb.normalizedAlias}>
                    Shared alias <code>{amb.normalizedAlias}</code> maps to multiple tags:{' '}
                    {amb.matchingTags.map((m) => `${m.name} (#${m.id})`).join(', ')}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </section>

        <section className={css.stackMd}>
          <div className={css.rowBetween}>
            <h3 className={css.resultsTitle}>
              {t('resultsHeading')}{' '}
              <code data-testid="search-results-summary" className={css.muted}>
                ({search.items.length} / {search.totalMatching} · {search.searchElapsedMs} ms)
              </code>
            </h3>
            <MediaSortControls
              t={t}
              sortBy={search.sortBy}
              sortOrder={search.sortOrder}
              onSortByChange={search.handleSortFieldChange}
              onSortOrderToggle={search.handleSortOrderToggle}
            />
          </div>

          {search.items.length > 0 ? (
            <BatchTagBar
              t={t}
              mediaLibrary={mediaLibrary}
              selectedItems={search.items.filter((item) => selectedMediaIds.has(item.mediaId))}
              topGroups={search.topGroups}
              refreshToken={tagCatalogRefreshToken}
              onClearSelection={() => setSelectedMediaIds(new Set())}
              onApplied={onExternalTagsChanged}
            />
          ) : null}

          {search.items.length === 0 && !search.searching ? (
            <div data-testid="empty-results-state" className={css.emptyBox}>
              {emptyLibrary ? t('emptyLibraryState') : t('emptySearchState')}
            </div>
          ) : (
            <div className={css.tableWrap}>
              <table data-testid="media-results-table" className={css.table}>
                <thead>
                  <tr className={css.tableHeadRow}>
                    <th className={css.thCheck}>
                      <input
                        type="checkbox"
                        aria-label="Select all visible rows"
                        data-testid="select-all-media-checkbox"
                        checked={
                          search.items.length > 0 &&
                          search.items.every((item) => selectedMediaIds.has(item.mediaId))
                        }
                        onChange={(ev) => {
                          if (ev.target.checked) {
                            setSelectedMediaIds(new Set(search.items.map((item) => item.mediaId)));
                          } else {
                            setSelectedMediaIds(new Set());
                          }
                        }}
                      />
                    </th>
                    <th className={cx(css.th, css.thNowrap)}>{t('colCatalogDate')}</th>
                    <th className={css.th}>{t('colFileAndTitle')}</th>
                    <th className={css.th}>{t('colTags')}</th>
                    <th className={cx(css.th, css.thNowrap)}>{t('colStatus')}</th>
                    <th className={cx(css.th, css.thNowrap)}>{t('colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {search.items.map((item) => {
                    const isOpening = pendingMediaId === `open:${item.mediaId}`;
                    const isRevealing = pendingMediaId === `reveal:${item.mediaId}`;
                    return (
                      <tr
                        key={item.mediaId}
                        tabIndex={0}
                        data-testid={`media-row-${item.mediaId}`}
                        onClick={(ev) => {
                          const target = ev.target as HTMLElement | null;
                          if (target?.closest('button, input, a, select, textarea')) return;
                          if (window.getSelection()?.toString()) return;
                          toggleMediaSelected(item.mediaId);
                        }}
                        onContextMenu={(ev) => handleRowContextMenu(ev, item)}
                        onKeyDown={(ev) => handleRowKeyDown(ev, item)}
                        className={cx(
                          css.tableRow,
                          selectedMediaIds.has(item.mediaId) && css.tableRowSelected,
                        )}
                      >
                        <td className={css.tdCheck}>
                          <input
                            type="checkbox"
                            aria-label={`Select ${item.filename}`}
                            data-testid={`select-media-checkbox-${item.mediaId}`}
                            checked={selectedMediaIds.has(item.mediaId)}
                            onChange={() => toggleMediaSelected(item.mediaId)}
                            onClick={(ev) => ev.stopPropagation()}
                          />
                        </td>
                        <td className={cx(css.td, css.tdCatalog)}>
                          <div>
                            <strong>{item.catalogNumber ? <code>{item.catalogNumber}</code> : '—'}</strong>
                          </div>
                          <div className={css.mutedSm}>{item.mediaDate ?? '—'}</div>
                        </td>
                        <td className={css.td}>
                          <div>
                            <strong>
                              {item.title ? `${item.title} (${item.filename})` : item.filename}
                            </strong>
                          </div>
                          <code className={css.pathCode}>{item.relativePath}</code>
                        </td>
                        <td className={cx(css.td, css.tdTags)}>
                          <div className={css.rowTight}>
                            {item.tags.map((tag) => {
                              const live = search.availableTags.find((entry) => entry.id === tag.id);
                              const descCount = live?.activeDescendantCount ?? tag.activeDescendantCount ?? 0;
                              const visualSource = {
                                kind: tag.kind ?? live?.kind,
                                topGroupColorSlot:
                                  tag.topGroupColorSlot !== undefined
                                    ? tag.topGroupColorSlot
                                    : live?.topGroupColorSlot,
                                topGroupNames:
                                  tag.topGroupNames && tag.topGroupNames.length > 0
                                    ? tag.topGroupNames
                                    : live?.topGroupNames,
                              };
                              return (
                                <button
                                  key={tag.id}
                                  type="button"
                                  data-testid={`media-row-tag-${item.mediaId}-${tag.id}`}
                                  title={buildTagVisualTooltip(tag.name, visualSource, t)}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    search.toggleTagSelection({
                                      id: tag.id,
                                      name: tag.name,
                                      activeDescendantCount: descCount,
                                      kind: visualSource.kind,
                                      topGroupColorSlot: visualSource.topGroupColorSlot,
                                      topGroupNames: visualSource.topGroupNames,
                                    });
                                  }}
                                  onContextMenu={(ev) => {
                                    ev.preventDefault();
                                    ev.stopPropagation();
                                    setContextMenu(null);
                                    setTagContextMenu({
                                      kind: 'tag',
                                      tagId: tag.id,
                                      tagName: tag.name,
                                      tagKind: visualSource.kind,
                                      revision: live?.revision,
                                      x: ev.clientX,
                                      y: ev.clientY,
                                    });
                                  }}
                                  className={cx(css.pillChip, getTagSemanticChipClass(visualSource))}
                                >
                                  {tag.name}
                                  {descCount > 0 ? (
                                    <span
                                      data-testid={`media-row-tag-descendant-badge-${item.mediaId}-${tag.id}`}
                                      className={css.subCountBadge}
                                    >
                                      {t('tagDescendantCountHint').replace('{count}', String(descCount))}
                                    </span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        </td>
                        <td className={cx(css.td, css.tdNowrap)}>{renderStatusBadge(item.status)}</td>
                        <td className={cx(css.td, css.tdActions)}>
                          <div className={css.rowActionGroup}>
                            <button
                              type="button"
                              data-testid={`open-media-btn-${item.mediaId}`}
                              title={t('openBtn')}
                              disabled={isOpening || isRevealing}
                              onClick={() => void runMediaAction('open', item.mediaId)}
                              className={cx(css.btn, css.btnSm)}
                            >
                              {t('openShortBtn')}
                            </button>
                            <button
                              type="button"
                              data-testid={`reveal-media-btn-${item.mediaId}`}
                              title={t('revealBtn')}
                              disabled={isOpening || isRevealing}
                              onClick={() => void runMediaAction('reveal', item.mediaId)}
                              className={cx(css.btn, css.btnSm)}
                            >
                              {t('revealShortBtn')}
                            </button>
                            <button
                              type="button"
                              data-testid={`backfill-media-btn-${item.mediaId}`}
                              title={t('toggleBackfillPanel')}
                              disabled={isOpening || isRevealing}
                              onClick={() => {
                                setContextMenu(null);
                                onOpenBackfill(item.mediaId);
                              }}
                              className={cx(css.btn, css.btnSm)}
                            >
                              {t('backfillBtn')}
                            </button>
                            <button
                              type="button"
                              data-testid={`move-media-btn-${item.mediaId}`}
                              title={t('moveBtn')}
                              disabled={isDegraded || isOpening || isRevealing || fileOpBusy}
                              onClick={() => openMoveDialog(item)}
                              className={cx(css.btn, css.btnSm)}
                            >
                              {t('moveBtn')}
                            </button>
                            <button
                              type="button"
                              data-testid={`delete-media-btn-${item.mediaId}`}
                              title={t('deleteBtn')}
                              disabled={isDegraded || isOpening || isRevealing || fileOpBusy}
                              onClick={() => openDeleteDialog(item)}
                              className={cx(css.btn, css.btnSm, css.btnDanger)}
                            >
                              {t('deleteBtn')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {search.nextCursor ? (
            <div className={css.loadMoreWrap}>
              <button
                type="button"
                data-testid="load-more-btn"
                disabled={search.loadingMore || search.searching}
                onClick={() =>
                  void search.executeSearch({
                    cursor: search.nextCursor ?? undefined,
                    append: true,
                  })
                }
                className={css.btn}
              >
                {search.loadingMore ? t('loadingMoreBtn') : t('loadMoreBtn')}
              </button>
            </div>
          ) : null}
        </section>
      </div>

      {contextMenu ? (
        <FloatingContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          testId="media-row-context-menu"
          header={`${contextMenu.filename} (#${contextMenu.mediaId})`}
          onClose={() => setContextMenu(null)}
        >
          <button
            type="button"
            role="menuitem"
            data-testid="context-menu-open-btn"
            onClick={() => void runMediaAction('open', contextMenu.mediaId)}
            className={css.contextMenuItem}
          >
            {t('contextMenuOpen')}
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="context-menu-reveal-btn"
            onClick={() => void runMediaAction('reveal', contextMenu.mediaId)}
            className={css.contextMenuItem}
          >
            {t('contextMenuReveal')}
          </button>
          <div className={css.contextMenuDivider} />
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-backfill-media"
            onClick={() => {
              setContextMenu(null);
              onOpenBackfill(contextMenu.mediaId);
            }}
            className={css.contextMenuItem}
          >
            {t('contextMenuBackfill')}
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-move-media"
            disabled={isDegraded || fileOpBusy}
            onClick={() => openMoveDialog(contextMenu.item)}
            className={css.contextMenuItem}
          >
            {t('contextMenuMove')}
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-delete-media"
            disabled={isDegraded || fileOpBusy}
            onClick={() => openDeleteDialog(contextMenu.item)}
            className={cx(css.contextMenuItem, css.contextMenuItemDanger)}
          >
            {t('contextMenuDelete')}
          </button>
        </FloatingContextMenu>
      ) : null}

      {tagContextMenu ? (() => {
        if (tagContextMenu.kind === 'group') {
          const g = tagContextMenu.group;
          const idx = search.topGroups.findIndex((item) => item.groupKey === g.groupKey);
          return (
            <FloatingContextMenu
              x={tagContextMenu.x}
              y={tagContextMenu.y}
              testId="tag-context-menu"
              header={getTopGroupLabel(g, t)}
              onClose={() => setTagContextMenu(null)}
            >
              {g.type === 'category' && g.tagId !== null ? (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="tag-ctx-filter-group"
                  onClick={() => {
                    setTagContextMenu(null);
                    search.toggleTagSelection({
                      id: g.tagId!,
                      name: g.tagName ?? g.groupKey,
                      topGroupColorSlot: g.colorSlot,
                    });
                  }}
                  className={css.contextMenuItem}
                >
                  {t('tagCtxFilterByGroup')}
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                data-testid="tag-ctx-move-left"
                disabled={isDegraded || idx <= 0}
                onClick={() => void handleMoveTopGroupStep(g.groupKey, -1)}
                className={css.contextMenuItem}
              >
                {t('tagCtxMoveLeft')}
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="tag-ctx-move-right"
                disabled={isDegraded || idx < 0 || idx >= search.topGroups.length - 1}
                onClick={() => void handleMoveTopGroupStep(g.groupKey, 1)}
                className={css.contextMenuItem}
              >
                {t('tagCtxMoveRight')}
              </button>
              {g.type === 'category' && g.tagId !== null ? (
                <>
                  <div className={css.contextMenuDivider} />
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="tag-ctx-unpin-group"
                    disabled={isDegraded}
                    onClick={() => void handleSetTagTopGroupFromLibrary(g.tagId!, false)}
                    className={cx(css.contextMenuItem, css.contextMenuItemDanger)}
                  >
                    {t('tagCtxUnpinTop')}
                  </button>
                </>
              ) : null}
            </FloatingContextMenu>
          );
        }

        const isStructural =
          tagContextMenu.tagKind === 'performer' ||
          tagContextMenu.tagKind === 'seller' ||
          tagContextMenu.tagKind === 'studio';
        const isPinned = search.topGroups.some(
          (g) => g.type === 'category' && g.tagId === tagContextMenu.tagId,
        );
        return (
          <FloatingContextMenu
            x={tagContextMenu.x}
            y={tagContextMenu.y}
            testId="tag-context-menu"
            header={tagContextMenu.tagName}
            onClose={() => setTagContextMenu(null)}
          >
            {isStructural ? (
              <button type="button" role="menuitem" disabled className={css.contextMenuItem}>
                {t('tagCtxStructuralHint')}
              </button>
            ) : (
              <button
                type="button"
                role="menuitem"
                data-testid="tag-ctx-toggle-pin"
                disabled={isDegraded}
                onClick={() =>
                  void handleSetTagTopGroupFromLibrary(
                    tagContextMenu.tagId,
                    !isPinned,
                    tagContextMenu.revision,
                  )
                }
                className={cx(css.contextMenuItem, isPinned && css.contextMenuItemDanger)}
              >
                {isPinned ? t('tagCtxUnpinTop') : t('tagCtxPinTop')}
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              data-testid="tag-ctx-manage-tag"
              onClick={() => {
                setTagContextMenu(null);
                onOpenTagManagement(tagContextMenu.tagId);
              }}
              className={css.contextMenuItem}
            >
              {t('tagCtxManageTag')}
            </button>
          </FloatingContextMenu>
        );
      })() : null}

      <MediaFileDialogs
        t={t}
        mediaLibrary={mediaLibrary}
        moveTarget={moveTarget}
        deleteTarget={deleteTarget}
        isDegraded={isDegraded}
        onCloseMove={closeMoveDialog}
        onCloseDelete={closeDeleteDialog}
        onBusyChange={setFileOpBusy}
        onRevisionConflict={handleFileOpRevisionConflict}
        onMoveSuccess={handleMoveSuccess}
        onDeleteSuccess={handleDeleteSuccess}
        onProbeRecovered={handleProbeRecovered}
      />
    </>
  );
}
