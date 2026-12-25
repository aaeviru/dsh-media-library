export {
  createTag,
  renameTag,
  addAlias,
  removeAlias,
  archiveTag,
  restoreTag,
  requestTagDeletion,
} from './tag-mutations.ts'
export {
  setMediaTags,
  removeAutomatedMediaTags,
  type AutomatedActor,
  type RemoveAutomatedMediaTagsInput,
} from './media-tag-mutations.ts'
export { previewMerge, mergeTags } from './merge.ts'
export {
  addTagParent,
  removeTagParent,
  loadParentEdges,
  wouldFormCycle,
  type ParentEdge,
} from './tag-hierarchy.ts'
export {
  listTopTagGroups,
  updateTagKind,
  setTagTopGroup,
  reorderTopTagGroups,
  hasTopTagGroupsTable,
  isStructuralTagKind,
  isNormalTagKind,
  VALID_TAG_KINDS,
} from './tag-groups.ts'
export {
  previewBulkTagKindBackfill,
  applyBulkTagKindBackfill,
} from './tag-kind-backfill.ts'
export {
  listTagBlacklist,
  readDegradedTagBlacklist,
  resolveEffectiveMetadataTagRules,
  addTagBlacklistEntries,
  removeTagBlacklistEntry,
  clearTagBlacklist,
  archiveAndBlacklistTag,
  syncLegacyConfigBlacklist,
  LEGACY_BLACKLIST_META_KEY,
} from './tag-blacklist.ts'
export { moveIndexedMediaFile, softDeleteIndexedMediaFile } from './media-file-ops.ts'
export {
  MAX_BATCH_MEDIA,
  runMutation,
  MutationAbort,
  requireMedia,
  assertMediaRevision,
  bumpMediaRevision,
  parseTagIds,
  unpinTopTagGroupIfPresent,
  type MediaRow,
} from './transaction.ts'
export {
  attachHumanConfirmedPerformerTag,
  findActiveTagByNameOrAlias,
  resolveOrCreateCustomTag,
  resolveOrCreatePerformerTag,
  upsertPerformerAliasRow,
  type ActiveTagMatch,
  type ResolveOrCreateCustomTagOptions,
  type ResolvedCustomTag,
  type ResolveOrCreatePerformerTagOptions,
  type ResolvedPerformerTag,
  type UpsertPerformerAliasRowParams,
} from './tag-write-helpers.ts'
