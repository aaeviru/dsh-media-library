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
  createFc2BackfillMetadataProvider,
  extractFc2CodeFromMedia,
  extractFc2CodeFromText,
  parseManualFc2Code,
  prepareBackfillLookup,
  type BackfillMetadataProvider,
  type ExtractedFc2Code,
  type PrepareBackfillLookupResult,
} from './backfill/index.ts';
export * from './types.ts';
export * from './paths.ts';

export const name = 'dsh-media-library';
export const inject = ['typert'];

export function apply(ctx: Context, config: Config): void {
  new MediaLibraryRemote(ctx, config);
}
