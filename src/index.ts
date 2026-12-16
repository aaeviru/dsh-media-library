import type { Context } from '@deepseek-ai/cordis';
import type { Config } from './config.ts';
import { MediaLibraryRemote } from './remote.ts';

export { Config } from './config.ts';
export { MediaLibraryRemote } from './remote.ts';
export { MediaLibrarySpikeService } from './spike-service.ts';
export { moveIndexedMediaFile, softDeleteIndexedMediaFile } from './mutations/index.ts';
export {
  applyMediaBackfill,
  buildBackfillDraftFromMetadata,
  createBackfillMetadataProvider,
  extractBackfillRouteFromMedia,
  extractBackfillRouteFromText,
  extractFc2CodeFromMedia,
  extractFc2CodeFromText,
  extractStandardCodeFromText,
  parseManualBackfillRoute,
  parseManualFc2Code,
  prepareBackfillLookup,
  type BackfillLookupRoute,
  type BackfillLookupTarget,
  type BackfillMetadataProvider,
  type BackfillStandardCode,
  type ExtractedFc2Code,
  type PrepareBackfillLookupResult,
} from './backfill/index.ts';
export * from './types.ts';
export * from './domain/paths.ts';
export * from './domain/normalize.ts';
export * from './domain/catalog-codes.ts';
export * from './domain/metadata-tag-rules.ts';

export const name = 'dsh-media-library';
export const inject = ['typert'];

export function apply(ctx: Context, config: Config): void {
  new MediaLibraryRemote(ctx, config);
}
