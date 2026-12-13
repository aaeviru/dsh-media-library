import {
  cleanMetadataText,
  decodeHtmlEntities,
  extractIsoDateFromText,
  parseTableMetadataRows,
  type ProviderLookupResult,
} from './shared.ts';

function extractAppScriptBlock(html: string): string | null {
  const scriptMatch =
    /<script\b[^>]*data-page=["']app["'][^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/i.exec(html) ??
    /<script\b[^>]*type=["']application\/json["'][^>]*data-page=["']app["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  return scriptMatch ? scriptMatch[1]! : null;
}

function extractEntityNames(raw: unknown, depth = 0): string[] {
  if (depth > 3 || raw === null || raw === undefined) return [];
  if (typeof raw === 'string') {
    const cleaned = cleanMetadataText(raw);
    return cleaned ? [cleaned] : [];
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      out.push(...extractEntityNames(item, depth + 1));
    }
    return out;
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const out: string[] = [];
    for (const key of ['name', 'actress_name', 'label', 'title'] as const) {
      if (typeof obj[key] === 'string') {
        const cleaned = cleanMetadataText(obj[key]);
        if (cleaned) out.push(cleaned);
      }
    }
    if (obj.actress && typeof obj.actress === 'object') {
      out.push(...extractEntityNames(obj.actress, depth + 1));
    }
    return out;
  }
  return [];
}

function extractActressAnchorsFromHtml(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<a\b[^>]*href=["'][^"']*\/actress(?:es)?\/[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const cleaned = cleanMetadataText(m[1]!.replace(/<[^>]+>/g, ''));
    if (cleaned) out.push(cleaned);
  }
  return out;
}

export function extractCmadbActressUrls(html: string, baseUrl: string): string[] {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const seen = new Set<string>();
  const addId = (id: string) => {
    if (!/^\d+$/.test(id)) return;
    seen.add(`${cleanBase}/actresses/${id}`);
  };

  const scriptBlock = extractAppScriptBlock(html);
  if (scriptBlock !== null) {
    try {
      const payload = JSON.parse(decodeHtmlEntities(scriptBlock)) as {
        props?: {
          article?: { comments?: Array<{ body?: unknown }> };
          comments?: { data?: Array<{ body?: unknown }> };
        };
      };
      const commentLists = [payload?.props?.article?.comments, payload?.props?.comments?.data];
      for (const list of commentLists) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (typeof item?.body !== 'string') continue;
          for (const m of item.body.matchAll(/\/actresses\/(\d+)/g)) {
            addId(m[1]!);
          }
        }
      }
    } catch {
      // Ignore malformed JSON; HTML scan below still runs.
    }
  }

  for (const m of html.matchAll(/\/actresses\/(\d+)/g)) {
    addId(m[1]!);
  }
  return [...seen].slice(0, 5);
}

export function parseCmadbActressPageHtml(html: string): string | null {
  const scriptBlock = extractAppScriptBlock(html);
  if (scriptBlock === null) return null;
  try {
    const payload = JSON.parse(decodeHtmlEntities(scriptBlock)) as {
      props?: { actress?: { name?: unknown } };
    };
    const rawName = payload?.props?.actress?.name;
    return typeof rawName === 'string' ? cleanMetadataText(rawName) || null : null;
  } catch {
    return null;
  }
}

export interface CmadbDeferredActressRequest {
  readonly component: string;
  readonly version: string;
  readonly partialKey: string;
}

export function extractCmadbDeferredActressRequest(articleHtml: string): CmadbDeferredActressRequest | null {
  const scriptBlock = extractAppScriptBlock(articleHtml);
  if (scriptBlock === null) return null;

  let component = '';
  let version = '';
  let partialKey = '';
  try {
    const payload = JSON.parse(decodeHtmlEntities(scriptBlock)) as {
      component?: unknown;
      version?: unknown;
      deferredProps?: Record<string, unknown>;
    };
    component = typeof payload.component === 'string' ? payload.component : '';
    version = typeof payload.version === 'string' ? payload.version : '';
    if (payload.deferredProps && typeof payload.deferredProps === 'object') {
      for (const group of Object.values(payload.deferredProps)) {
        if (!Array.isArray(group)) continue;
        const found = group.find((k) => k === 'actresses' || k === 'actress');
        if (typeof found === 'string') {
          partialKey = found;
          break;
        }
      }
    }
  } catch {
    return null;
  }

  if (!component || !version || !partialKey) return null;
  return { component, version, partialKey };
}

export function parseCmadbDeferredActressesResponse(body: string, partialKey: string): string[] {
  try {
    const partial = JSON.parse(body) as { props?: Record<string, unknown> };
    const names = new Set<string>();
    for (const key of [partialKey, 'actresses', 'actress']) {
      for (const name of extractEntityNames(partial.props?.[key])) {
        names.add(name);
      }
    }
    return [...names];
  } catch {
    return [];
  }
}

/**
 * Parse FC2CMADB HTML (`<script data-page="app" type="application/json">` + rendered metadata `<table>`).
 * Does not bypass login pages; reports `auth_or_blocked` cleanly.
 */
export function parseCmadbHtml(html: string, videoId: string, sourceUrl: string): ProviderLookupResult {
  const scriptBlock = extractAppScriptBlock(html);

  if (scriptBlock === null) {
    const lowered = html.toLowerCase();
    if (html.includes('メールアドレス') || lowered.includes('/login')) {
      return {
        metadata: null,
        category: 'auth_or_blocked',
        reason: 'Article JSON missing; login page returned (requires user session/cookie).',
        sourceUrl,
      };
    }
    return {
      metadata: null,
      category: 'parse_error',
      reason: 'data-page="app" application/json block not found.',
      sourceUrl,
    };
  }

  let props: Record<string, unknown> | undefined;
  let article: Record<string, unknown> | undefined;
  try {
    const rawJson = decodeHtmlEntities(scriptBlock);
    const payload = JSON.parse(rawJson) as { props?: Record<string, unknown> };
    props = payload?.props;
    const rawArticle = props?.article;
    article = rawArticle && typeof rawArticle === 'object' ? (rawArticle as Record<string, unknown>) : undefined;
  } catch (err) {
    return {
      metadata: null,
      category: 'parse_error',
      reason: `Invalid data-page JSON: ${err instanceof Error ? err.message : String(err)}`,
      sourceUrl,
    };
  }

  if (!article || typeof article !== 'object') {
    return { metadata: null, category: 'not_found', reason: 'Article object missing.', sourceUrl };
  }

  const returnedId = article.video_id;
  if (returnedId !== undefined && returnedId !== null && String(returnedId) !== videoId) {
    return {
      metadata: null,
      category: 'parse_error',
      reason: `Response video_id ${String(returnedId)} does not match ${videoId}.`,
      sourceUrl,
    };
  }

  const tableInfo = parseTableMetadataRows(html);

  const title = cleanMetadataText(typeof article.title === 'string' ? article.title : '');
  const writerObj = article.writer as Record<string, unknown> | undefined;
  let writer =
    (writerObj && typeof writerObj === 'object' && typeof writerObj.name === 'string'
      ? cleanMetadataText(writerObj.name)
      : '') || tableInfo.writer;
  if (writer.toLowerCase() === 'fc2cmadb') writer = '';

  const actressSet = new Set<string>([...tableInfo.actresses, ...extractActressAnchorsFromHtml(html)]);
  const actressKeys = [
    'actress',
    'actresses',
    'actor',
    'actors',
    'performer',
    'performers',
    'cast',
    'casts',
    'girl',
    'girls',
    'model',
    'models',
    'av_actress',
    'av_actresses',
  ] as const;
  for (const container of [article, props]) {
    if (!container) continue;
    for (const field of actressKeys) {
      for (const name of extractEntityNames(container[field])) {
        actressSet.add(name);
      }
    }
  }

  const mediaDate =
    extractIsoDateFromText(article.release_date) ??
    extractIsoDateFromText(article.published_at) ??
    extractIsoDateFromText(article.sale_date) ??
    extractIsoDateFromText(article.date) ??
    tableInfo.mediaDate;

  const candidateTags = new Set<string>();
  for (const actress of actressSet) candidateTags.add(actress);
  if (writer) candidateTags.add(writer);
  for (const tag of tableInfo.tags) candidateTags.add(tag);

  const rawTags = article.tags;
  if (Array.isArray(rawTags)) {
    for (const entry of rawTags) {
      if (typeof entry === 'string') {
        const cleaned = cleanMetadataText(entry);
        if (cleaned) candidateTags.add(cleaned);
      } else if (entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string') {
        const cleaned = cleanMetadataText((entry as { name: string }).name);
        if (cleaned) candidateTags.add(cleaned);
      }
    }
  }

  if (!title) {
    return { metadata: null, category: 'parse_error', reason: 'Article title is empty.', sourceUrl };
  }

  return {
    metadata: {
      videoId,
      title,
      writer,
      actresses: [...actressSet],
      mediaDate,
      candidateTags: [...candidateTags],
      sourceUrl,
      provider: 'FC2CMADB',
    },
    category: 'ok',
    reason: '',
    sourceUrl,
  };
}
