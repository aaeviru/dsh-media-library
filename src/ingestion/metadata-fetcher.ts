import {
  IGNORED_CATALOG_PREFIXES,
  parseFc2Code,
  parseStandardProductCode,
  resolveMetadataLookupRoute,
  UNCENSORED_STUDIO_PREFIXES,
  UNCENSORED_STUDIO_REGEX,
  type MetadataLookupRoute,
  type ParsedFc2Code,
  type ParsedStandardProductCode,
} from '../domain/catalog-codes.ts';
import type { FetchedMetadataCandidate } from '../types.ts';
import { parseAvWikiHtml } from './providers/avwiki.ts';
import {
  extractCmadbActressUrls,
  extractCmadbDeferredActressRequest,
  parseCmadbActressPageHtml,
  parseCmadbDeferredActressesResponse,
  parseCmadbHtml,
} from './providers/cmadb.ts';
import { parsePpvdbHtml } from './providers/ppvdb.ts';
import {
  cleanMetadataText,
  type ProviderLookupResult,
  type ProviderMetadata,
} from './providers/shared.ts';

export {
  cleanMetadataText,
  extractCmadbActressUrls,
  IGNORED_CATALOG_PREFIXES,
  parseAvWikiHtml,
  parseCmadbActressPageHtml,
  parseCmadbHtml,
  parseFc2Code,
  parsePpvdbHtml,
  parseStandardProductCode,
  resolveMetadataLookupRoute,
  UNCENSORED_STUDIO_PREFIXES,
  UNCENSORED_STUDIO_REGEX,
  type MetadataLookupRoute,
  type ParsedFc2Code,
  type ParsedStandardProductCode,
  type ProviderLookupResult,
  type ProviderMetadata,
};

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{ status: number; ok: boolean; text: () => Promise<string> }>;

export interface MetadataFetcherOptions {
  readonly cmadbBaseUrl?: string | undefined;
  readonly ppvdbBaseUrl?: string | undefined;
  readonly avWikiBaseUrl?: string | (() => string) | undefined;
  readonly cmadbCookie?: string | undefined;
  readonly ppvdbCookie?: string | undefined;
  readonly retries?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly retryDelayMs?: number | undefined;
  readonly requestDelayMs?: number | undefined;
  readonly fetchImpl?: FetchLike | undefined;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522, 524, 526]);

function classifyHttpStatus(status: number): FetchedMetadataCandidate['category'] {
  if (status === 404) return 'not_found';
  if (status === 401 || status === 403) return 'auth_or_blocked';
  if (status === 429) return 'rate_limited';
  if (RETRYABLE_STATUS.has(status) || (status >= 500 && status <= 599)) return 'transient_http';
  return 'client_error';
}

export class MetadataFetcher {
  private readonly cmadbBaseUrl: string;
  private readonly ppvdbBaseUrl: string;
  private readonly avWikiBaseUrlOption: string | (() => string) | undefined;
  private readonly cmadbCookie: string;
  private readonly ppvdbCookie: string;
  private readonly retries: number;
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly requestDelayMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: MetadataFetcherOptions = {}) {
    this.cmadbBaseUrl = (options.cmadbBaseUrl ?? 'https://fc2cmadb.com').replace(/\/+$/, '');
    this.ppvdbBaseUrl = (options.ppvdbBaseUrl ?? 'https://fc2ppvdb.com').replace(/\/+$/, '');
    this.avWikiBaseUrlOption = options.avWikiBaseUrl;
    this.cmadbCookie = (options.cmadbCookie ?? '').trim();
    this.ppvdbCookie = (options.ppvdbCookie ?? '').trim();
    this.retries = Math.max(1, options.retries ?? 2);
    this.timeoutMs = Math.max(500, options.timeoutMs ?? 15000);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? 500);
    this.requestDelayMs = Math.max(0, options.requestDelayMs ?? 250);
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  private resolveAvWikiBaseUrl(): string {
    const raw =
      typeof this.avWikiBaseUrlOption === 'function' ? this.avWikiBaseUrlOption() : this.avWikiBaseUrlOption;
    return (raw?.trim() || 'https://av-wiki.net').replace(/\/+$/, '');
  }

  private async fetchTextWithHeaders(
    url: string,
    cookieHeader: string,
    extraHeaders?: Record<string, string>,
  ): Promise<
    { ok: true; status: number; body: string } | { ok: false; status: number | null; category: ProviderLookupResult['category']; reason: string }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ja,en-US;q=0.8,en;q=0.6',
        ...extraHeaders,
      };
      if (cookieHeader) headers.Cookie = cookieHeader;

      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          category: classifyHttpStatus(res.status),
          reason: `HTTP ${res.status}`,
        };
      }
      return { ok: true, status: res.status, body: await res.text() };
    } catch (err) {
      return {
        ok: false,
        status: null,
        category: 'transient_network',
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolveCmadbDeferredActresses(sourceUrl: string, articleHtml: string): Promise<string[]> {
    const req = extractCmadbDeferredActressRequest(articleHtml);
    if (!req) return [];

    if (this.requestDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.requestDelayMs));
    }

    const res = await this.fetchTextWithHeaders(sourceUrl, this.cmadbCookie, {
      Accept: 'application/json',
      'X-Inertia': 'true',
      'X-Inertia-Version': req.version,
      'X-Inertia-Partial-Component': req.component,
      'X-Inertia-Partial-Data': req.partialKey,
    });
    if (!res.ok) return [];

    return parseCmadbDeferredActressesResponse(res.body, req.partialKey);
  }

  private async resolveCmadbCommentActresses(articleHtml: string): Promise<string[]> {
    if (!this.cmadbCookie) return [];
    const urls = extractCmadbActressUrls(articleHtml, this.cmadbBaseUrl);
    if (urls.length === 0) return [];
    const names: string[] = [];
    for (const url of urls) {
      if (this.requestDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.requestDelayMs));
      }
      const res = await this.fetchTextWithHeaders(url, this.cmadbCookie);
      if (!res.ok) continue;
      const name = parseCmadbActressPageHtml(res.body);
      if (name && !names.includes(name)) names.push(name);
    }
    return names;
  }

  private async fetchAndParseWithRetry(
    resolveUrl: string | (() => string),
    cookieHeader: string,
    parser: (html: string, sourceUrl: string) => ProviderLookupResult,
  ): Promise<ProviderLookupResult & { rawHtml?: string }> {
    const getUrl = typeof resolveUrl === 'function' ? resolveUrl : () => resolveUrl;
    let last: ProviderLookupResult & { rawHtml?: string } = {
      metadata: null,
      category: 'transient_network',
      reason: 'No request made.',
      sourceUrl: '',
    };

    for (let attempt = 1; attempt <= this.retries; attempt++) {
      const sourceUrl = getUrl();
      const res = await this.fetchTextWithHeaders(sourceUrl, cookieHeader);
      const status = res.status;
      if (!res.ok) {
        last = { metadata: null, category: res.category, reason: res.reason, sourceUrl };
      } else {
        try {
          const parsed = parser(res.body, sourceUrl);
          last = parsed.metadata ? { ...parsed, rawHtml: res.body } : parsed;
        } catch (err) {
          last = {
            metadata: null,
            category: 'parse_error',
            reason: err instanceof Error ? err.message : String(err),
            sourceUrl,
          };
        }
      }

      if (last.metadata) break;
      const shouldRetry =
        last.category === 'transient_network' ||
        last.category === 'transient_http' ||
        last.category === 'rate_limited' ||
        (status !== null && RETRYABLE_STATUS.has(status));

      if (!shouldRetry || attempt >= this.retries) break;
      const retryWaitMs = Math.max(this.requestDelayMs, this.retryDelayMs * attempt);
      if (retryWaitMs > 0) {
        await new Promise((r) => setTimeout(r, retryWaitMs));
      }
    }

    if (this.requestDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.requestDelayMs));
    }
    return last;
  }

  private async lookupProvider(
    baseUrl: string,
    cookieHeader: string,
    parser: (html: string, videoId: string, sourceUrl: string) => ProviderLookupResult,
    videoId: string,
  ): Promise<ProviderLookupResult & { rawHtml?: string }> {
    const sourceUrl = `${baseUrl}/articles/${videoId}`;
    return this.fetchAndParseWithRetry(sourceUrl, cookieHeader, (html, url) => parser(html, videoId, url));
  }

  async lookupAvWiki(codeOrParsed: ParsedStandardProductCode | string): Promise<ProviderLookupResult> {
    const parsed = typeof codeOrParsed === 'string' ? parseStandardProductCode(codeOrParsed) : codeOrParsed;
    if (!parsed) {
      return {
        metadata: null,
        category: 'no_code',
        reason: 'No standard product code found.',
        sourceUrl: '',
      };
    }

    const candidates: Array<{ readonly code: string; readonly slug: string }> = [];
    const seenSlugs = new Set<string>();
    const pushCandidate = (code: string, slug: string) => {
      if (seenSlugs.has(slug)) return;
      seenSlugs.add(slug);
      candidates.push({ code, slug });
    };

    pushCandidate(parsed.code, parsed.slug);
    if (parsed.letterSuffix) {
      const letterCode = `${parsed.baseCode}${parsed.letterSuffix}`;
      pushCandidate(letterCode, letterCode.toLowerCase());
    }
    pushCandidate(parsed.baseCode, parsed.baseSlug);

    let last: ProviderLookupResult = {
      metadata: null,
      category: 'not_found',
      reason: 'No candidate slugs available.',
      sourceUrl: '',
    };

    for (const candidate of candidates) {
      const res = await this.fetchAndParseWithRetry(
        () => `${this.resolveAvWikiBaseUrl()}/${candidate.slug}/`,
        '',
        (html, url) => parseAvWikiHtml(html, candidate.code, url),
      );
      last = {
        metadata: res.metadata,
        category: res.category,
        reason: res.reason,
        sourceUrl: res.sourceUrl,
      };
      if (res.metadata || res.category !== 'not_found') {
        return last;
      }
    }

    return last;
  }

  async lookupByText(text: string): Promise<ProviderLookupResult> {
    const route = resolveMetadataLookupRoute(text);
    if (!route) {
      return {
        metadata: null,
        category: 'no_code',
        reason: 'No supported FC2-PPV or standard product code found.',
        sourceUrl: '',
      };
    }
    if (route.kind === 'fc2') {
      return this.lookup(route.parsed.videoId);
    }
    return this.lookupAvWiki(route.parsed);
  }

  async lookup(videoId: string): Promise<ProviderLookupResult> {
    const primary = await this.lookupProvider(this.cmadbBaseUrl, this.cmadbCookie, parseCmadbHtml, videoId);
    if (primary.metadata) {
      let metadata = primary.metadata;
      if (metadata.actresses.length === 0 && primary.rawHtml) {
        let resolvedActresses = await this.resolveCmadbDeferredActresses(primary.sourceUrl, primary.rawHtml);
        if (resolvedActresses.length === 0) {
          resolvedActresses = await this.resolveCmadbCommentActresses(primary.rawHtml);
        }
        if (resolvedActresses.length > 0) {
          const mergedTags = [...new Set([...resolvedActresses, ...metadata.candidateTags])];
          metadata = {
            ...metadata,
            actresses: resolvedActresses,
            candidateTags: mergedTags,
          };
        }
      }
      return {
        metadata,
        category: primary.category,
        reason: primary.reason,
        sourceUrl: primary.sourceUrl,
      };
    }

    const fallback = await this.lookupProvider(this.ppvdbBaseUrl, this.ppvdbCookie, parsePpvdbHtml, videoId);
    if (fallback.metadata) {
      return {
        metadata: fallback.metadata,
        category: fallback.category,
        reason: fallback.reason,
        sourceUrl: fallback.sourceUrl,
      };
    }

    return {
      metadata: null,
      category: fallback.category,
      reason: `FC2CMADB: ${primary.reason} | FC2PPVDB: ${fallback.reason}`,
      sourceUrl: fallback.sourceUrl,
    };
  }
}
