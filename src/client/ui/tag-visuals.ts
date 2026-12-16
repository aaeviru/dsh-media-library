import type { TagKind, TopTagGroup } from '../../types.ts';
import type { MediaLibraryKey } from '../locales.ts';
import css from './styles.module.css';

type Translate = (key: MediaLibraryKey) => string;

export interface TagVisualInput {
  readonly kind?: TagKind | undefined;
  readonly topGroupColorSlot?: number | null | undefined;
  readonly topGroupNames?: readonly string[] | undefined;
}

export interface TagBadgeMeta {
  readonly label: string;
  readonly className: string;
}

const TOP_CAT_CHIP_CLASSES = [
  css.chipTopCat0,
  css.chipTopCat1,
  css.chipTopCat2,
  css.chipTopCat3,
  css.chipTopCat4,
] as const;

const TOP_CAT_BADGE_CLASSES = [
  css.kindBadgeTopCat0,
  css.kindBadgeTopCat1,
  css.kindBadgeTopCat2,
  css.kindBadgeTopCat3,
  css.kindBadgeTopCat4,
] as const;

const TOP_CAT_DOT_CLASSES = [
  css.dotTopCat0,
  css.dotTopCat1,
  css.dotTopCat2,
  css.dotTopCat3,
  css.dotTopCat4,
] as const;

export function formatTagKindLabel(kind: TagKind | undefined, t: Translate): string {
  switch (kind) {
    case 'performer':
      return t('tagKindPerformer');
    case 'seller':
      return t('tagKindSeller');
    case 'studio':
      return t('tagKindStudio');
    case 'series':
      return t('tagKindSeries');
    case 'builtin':
      return t('tagKindBuiltin');
    default:
      return t('tagKindCustom');
  }
}

export function getTagSemanticChipClass(tag: TagVisualInput): string | undefined {
  if (tag.kind === 'performer') return css.chipKindPerformer;
  if (tag.kind === 'seller') return css.chipKindSeller;
  if (tag.kind === 'studio') return css.chipKindStudio;
  if (typeof tag.topGroupColorSlot === 'number' && tag.topGroupColorSlot >= 0) {
    return TOP_CAT_CHIP_CLASSES[tag.topGroupColorSlot % TOP_CAT_CHIP_CLASSES.length];
  }
  return undefined;
}

export function getTagKindBadgeMeta(kind: TagKind | undefined, t: Translate): TagBadgeMeta | null {
  if (kind === 'performer') {
    return { label: t('tagKindPerformer'), className: css.kindBadgePerformer ?? '' };
  }
  if (kind === 'seller') {
    return { label: t('tagKindSeller'), className: css.kindBadgeSeller ?? '' };
  }
  if (kind === 'studio') {
    return { label: t('tagKindStudio'), className: css.kindBadgeStudio ?? '' };
  }
  if (kind === 'series') {
    return { label: t('tagKindSeries'), className: css.kindBadgeNeutral ?? '' };
  }
  return null;
}

export function getTagBadgeMeta(tag: TagVisualInput, t: Translate): TagBadgeMeta | null {
  const kindBadge = getTagKindBadgeMeta(tag.kind, t);
  if (kindBadge) return kindBadge;
  const topName = tag.topGroupNames?.[0];
  if (topName && typeof tag.topGroupColorSlot === 'number' && tag.topGroupColorSlot >= 0) {
    return {
      label: topName,
      className: TOP_CAT_BADGE_CLASSES[tag.topGroupColorSlot % TOP_CAT_BADGE_CLASSES.length] ?? '',
    };
  }
  return null;
}

export function getTopGroupBadgeClass(colorSlot: number): string {
  return (
    TOP_CAT_BADGE_CLASSES[
      ((colorSlot % TOP_CAT_BADGE_CLASSES.length) + TOP_CAT_BADGE_CLASSES.length) %
        TOP_CAT_BADGE_CLASSES.length
    ] ?? ''
  );
}

export function getTopGroupDotClass(group: TopTagGroup): string {
  if (group.type === 'category') {
    return (
      TOP_CAT_DOT_CLASSES[
        ((group.colorSlot % TOP_CAT_DOT_CLASSES.length) + TOP_CAT_DOT_CLASSES.length) %
          TOP_CAT_DOT_CLASSES.length
      ] ?? ''
    );
  }
  return (group.kindGroup === 'performer' ? css.dotPerformer : css.dotSeller) ?? '';
}

export function getTopGroupLabel(group: TopTagGroup, t: Translate): string {
  if (group.type === 'category') {
    return group.tagName ?? group.groupKey;
  }
  return group.kindGroup === 'performer' ? t('tagGroupPerformers') : t('tagGroupSellersStudios');
}

export function buildTagVisualTooltip(
  tagName: string,
  tag: TagVisualInput,
  t: Translate,
): string | undefined {
  const parts: string[] = [];
  if (tag.kind && tag.kind !== 'custom') {
    parts.push(formatTagKindLabel(tag.kind, t));
  }
  if (tag.topGroupNames && tag.topGroupNames.length > 0) {
    parts.push(`${t('tagTopGroupTooltipPrefix')}: ${tag.topGroupNames.join(' · ')}`);
  }
  return parts.length > 0 ? `${tagName} (${parts.join(' · ')})` : undefined;
}
