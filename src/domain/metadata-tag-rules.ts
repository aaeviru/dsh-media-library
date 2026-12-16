/**
 * Pure per-site default tag and global scraped-tag blacklist rule helpers shared across Host and Client.
 * Contains zero `node:*` imports.
 */

import { normalizePerformerName } from './normalize.ts';

export type MetadataSourceSite = 'fc2' | 'avwiki';

export interface MetadataTagRules {
  readonly defaultTagsBySite: Readonly<Record<MetadataSourceSite, readonly string[]>>;
  readonly blacklistNormalized: ReadonlySet<string>;
}

export interface RawMetadataTagRulesConfig {
  readonly fc2DefaultTags?: string | undefined;
  readonly avWikiDefaultTags?: string | undefined;
  readonly metadataTagBlacklist?: string | undefined;
}

export const PROVIDER_TO_SOURCE_SITE: Readonly<Record<string, MetadataSourceSite>> = {
  fc2cmadb: 'fc2',
  fc2ppvdb: 'fc2',
  avwiki: 'avwiki',
};

export const MAX_TAG_RULE_ENTRY_LENGTH = 200;

export function resolveMetadataSourceSite(provider: string | null | undefined): MetadataSourceSite | null {
  const key = (provider ?? '').trim().toLowerCase();
  if (!key || !Object.prototype.hasOwnProperty.call(PROVIDER_TO_SOURCE_SITE, key)) {
    return null;
  }
  return PROVIDER_TO_SOURCE_SITE[key] ?? null;
}

export function normalizeTagRuleKey(raw: string): string {
  return normalizePerformerName(raw);
}

export function parseTagListConfig(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string') return [];
  const parts = raw.split(/[\r\n,，、;；]+/);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of parts) {
    const cleaned = part
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/[\s\u3000]+/g, ' ')
      .trim();
    if (!cleaned) continue;
    const key = normalizeTagRuleKey(cleaned);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}

export function buildMetadataTagRules(raw?: RawMetadataTagRulesConfig): MetadataTagRules {
  const fc2 = parseTagListConfig(raw?.fc2DefaultTags);
  const avwiki = parseTagListConfig(raw?.avWikiDefaultTags);
  const blacklistEntries = parseTagListConfig(raw?.metadataTagBlacklist);
  const blacklistNormalized = new Set<string>();
  for (const entry of blacklistEntries) {
    const key = normalizeTagRuleKey(entry);
    if (key) blacklistNormalized.add(key);
  }
  return {
    defaultTagsBySite: {
      fc2,
      avwiki,
    },
    blacklistNormalized,
  };
}

export function isTagBlacklisted(tagName: string, rules?: MetadataTagRules): boolean {
  if (!rules || rules.blacklistNormalized.size === 0) return false;
  const key = normalizeTagRuleKey(tagName);
  return key.length > 0 && rules.blacklistNormalized.has(key);
}

export function applyMetadataTagRules(
  candidateTags: readonly string[],
  provider: string | null | undefined,
  rules?: MetadataTagRules,
): {
  readonly filteredRemoteTags: string[];
  readonly defaultTags: string[];
  readonly effectiveTags: string[];
  readonly filteredCount: number;
} {
  const filteredRemoteTags: string[] = [];
  const retainedKeys = new Set<string>();
  let filteredCount = 0;

  for (const rawTag of candidateTags) {
    if (typeof rawTag !== 'string') continue;
    if (isTagBlacklisted(rawTag, rules)) {
      filteredCount += 1;
      continue;
    }
    filteredRemoteTags.push(rawTag);
    const key = normalizeTagRuleKey(rawTag);
    if (key) retainedKeys.add(key);
  }

  const site = resolveMetadataSourceSite(provider);
  const siteDefaults = site && rules ? rules.defaultTagsBySite[site] : [];
  const defaultTags: string[] = [];
  const seenDefaultKeys = new Set<string>();

  for (const defaultTag of siteDefaults) {
    const key = normalizeTagRuleKey(defaultTag);
    if (!key || retainedKeys.has(key) || seenDefaultKeys.has(key)) continue;
    seenDefaultKeys.add(key);
    defaultTags.push(defaultTag);
  }

  return {
    filteredRemoteTags,
    defaultTags,
    effectiveTags: [...filteredRemoteTags, ...defaultTags],
    filteredCount,
  };
}
