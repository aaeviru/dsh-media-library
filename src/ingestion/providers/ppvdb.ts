import {
  cleanMetadataText,
  escapeRegExp,
  parseTableMetadataRows,
  type ProviderLookupResult,
} from './shared.ts';

function stripSiteTitle(candidate: string, videoId: string): string {
  const escapedId = escapeRegExp(videoId);
  let value = candidate.replace(new RegExp(`^.*?FC2[- ]?PPV[- ]?${escapedId}\\s*[-:：]?\\s*`, 'i'), '');
  value = value.split(/\s+(?:ID|販売者|女優)\s*[:：]/)[0] ?? value;
  value = value.replace(/\s*[-|｜]\s*FC2.*$/i, '');
  return cleanMetadataText(value);
}

/**
 * Fallback parser for FC2PPVDB HTML pages (`og:title`, `<title>`, body text).
 */
export function parsePpvdbHtml(html: string, videoId: string, sourceUrl: string): ProviderLookupResult {
  if (html.includes('メールアドレス') || /(?:href|action)=["'][^"']*\/login/i.test(html)) {
    return {
      metadata: null,
      category: 'auth_or_blocked',
      reason: 'Login page returned (requires user session/cookie).',
      sourceUrl,
    };
  }

  const ogMatch =
    /<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']*)["']/i.exec(html) ??
    /<meta\b[^>]*content=["']([^"']*)["'][^>]*property=["']og:title["']/i.exec(html);
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);

  const plainText = cleanMetadataText(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  );

  const candidates: string[] = [];
  if (ogMatch?.[1]) candidates.push(cleanMetadataText(ogMatch[1]));
  if (titleMatch?.[1]) candidates.push(cleanMetadataText(titleMatch[1]));

  const escapedId = escapeRegExp(videoId);
  const bodyMatch = new RegExp(
    `FC2[- ]?PPV[- ]?${escapedId}\\s+(.+?)(?=\\s+(?:ID|販売者|女優)\\s*[:：]|$)`,
    'i',
  ).exec(plainText);
  if (bodyMatch?.[0]) candidates.push(bodyMatch[0]);

  const tableInfo = parseTableMetadataRows(html);
  const idTokenRe = new RegExp(`(?<!\\d)${escapedId}(?!\\d)`);
  for (const candidate of candidates) {
    if (candidate && idTokenRe.test(candidate)) {
      const title = stripSiteTitle(candidate, videoId);
      if (title) {
        const candidateTags = [
          ...new Set([...tableInfo.actresses, ...(tableInfo.writer ? [tableInfo.writer] : []), ...tableInfo.tags]),
        ];
        return {
          metadata: {
            videoId,
            title,
            writer: tableInfo.writer,
            actresses: tableInfo.actresses,
            mediaDate: tableInfo.mediaDate,
            candidateTags,
            sourceUrl,
            provider: 'FC2PPVDB',
          },
          category: 'ok',
          reason: '',
          sourceUrl,
        };
      }
    }
  }

  return {
    metadata: null,
    category: 'parse_error',
    reason: 'Article title not found in fallback page.',
    sourceUrl,
  };
}
