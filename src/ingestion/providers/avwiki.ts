import { parseStandardProductCode } from '../../domain/catalog-codes.ts';
import {
  cleanMetadataText,
  cleanPreservingPunctuation,
  escapeRegExp,
  extractIsoDateFromText,
  type ProviderLookupResult,
} from './shared.ts';

function extractOgTitle(html: string): string {
  const patterns = [
    /<meta\b[^>]*property=["']og:title["'][^>]*content="([^"]*)"/i,
    /<meta\b[^>]*property=["']og:title["'][^>]*content='([^']*)'/i,
    /<meta\b[^>]*content="([^"]*)"[^>]*property=["']og:title["']/i,
    /<meta\b[^>]*content='([^']*)'[^>]*property=["']og:title["']/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) return m[1];
  }
  return '';
}

function buildAvWikiCodePattern(productCode: string): string {
  const normalized = cleanMetadataText(productCode).toUpperCase();
  const parsed = /^([A-Z0-9]+)-([A-Z]{0,2})(\d+)([A-Z])?(?:-(\d+))?$/.exec(normalized);
  if (!parsed) {
    return escapeRegExp(normalized);
  }
  const prefix = escapeRegExp(parsed[1]!);
  const numPrefix = escapeRegExp(parsed[2] ?? '');
  const unpaddedDigits = parsed[3]!.replace(/^0+/, '') || '0';
  const letterSuffix = parsed[4] ? `${escapeRegExp(parsed[4])}?` : '';
  const suffix = parsed[5] ? `(?:[-_ ]?${escapeRegExp(parsed[5])})?` : '';
  return `${prefix}[-_ ]?${numPrefix}0*${escapeRegExp(unpaddedDigits)}${letterSuffix}${suffix}`;
}

function stripAvWikiTitle(raw: string, productCode: string): string {
  let value = cleanPreservingPunctuation(raw);
  if (!value) return '';

  value = value.replace(/\s*に出てるAV女優[\s\S]*$/i, '').trim();
  value = value.replace(/\s*[|｜\-–—]\s*AV[- ]?WIKI(?:\s*[|｜\-–—][\s\S]*)?$/i, '').trim();

  const codePattern = buildAvWikiCodePattern(productCode);
  if (codePattern) {
    value = value.replace(new RegExp(`^(?:【\\s*)?${codePattern}(?:\\s*】)?\\s*[:：]\\s*`, 'i'), '');
    value = value.replace(new RegExp(`^【\\s*${codePattern}\\s*】\\s*`, 'i'), '');
  }

  value = value.replace(/[ \t\r\n\f]+/g, ' ').trim();
  if (!value || /^AV[- ]?WIKI$/i.test(value)) {
    return '';
  }
  if (codePattern && new RegExp(`^(?:【\\s*)?${codePattern}(?:\\s*】)?$`, 'i').test(value)) {
    return '';
  }
  return value;
}

function extractAvWikiIsoDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const strict = extractIsoDateFromText(raw);
  if (strict) return strict;

  const cleaned = cleanMetadataText(raw);
  const flexible = /(?<!\d)(20\d{2}|19\d{2})\s*(?:[-/.]|年)\s*(\d{1,2})\s*(?:[-/.]|月)\s*(\d{1,2})(?:\s*日)?(?!\d)/.exec(
    cleaned,
  );
  if (!flexible) return null;
  const year = flexible[1]!;
  const month = Number(flexible[2]!);
  const day = Number(flexible[3]!);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function splitAvWikiActressText(raw: string): string[] {
  return cleanMetadataText(raw)
    .split(/[,、/・\s]+/)
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && !/^[-—–_]+$/.test(s));
}

function extractAvWikiActressValues(ddBlocks: readonly string[]): string[] {
  const out: string[] = [];
  const anchorRe = /<a\b[^>]*>([\s\S]*?)<\/a>/gi;
  for (const block of ddBlocks) {
    let lastIndex = 0;
    for (const m of block.matchAll(anchorRe)) {
      const idx = m.index ?? 0;
      if (idx > lastIndex) {
        const before = block.slice(lastIndex, idx).replace(/<[^>]+>/g, ' ');
        out.push(...splitAvWikiActressText(before));
      }
      const anchorText = cleanMetadataText(m[1]!.replace(/<[^>]+>/g, ''));
      if (anchorText && !/^[-—–_]+$/.test(anchorText)) {
        out.push(anchorText);
      }
      lastIndex = idx + m[0].length;
    }
    if (lastIndex < block.length) {
      const tail = block.slice(lastIndex).replace(/<[^>]+>/g, ' ');
      out.push(...splitAvWikiActressText(tail));
    }
  }
  return out;
}

function isAvWikiChallengePage(html: string, rawTitle: string, hasArticleEvidence: boolean): boolean {
  const loweredTitle = cleanMetadataText(rawTitle).toLowerCase();
  if (
    loweredTitle.startsWith('just a moment') ||
    loweredTitle.includes('attention required! | cloudflare') ||
    /cf-browser-verification|\/cdn-cgi\/challenge-platform|__cf_chl_/i.test(html)
  ) {
    return true;
  }
  if (!hasArticleEvidence && /^(?:403\s+)?access denied(?:\s*[|｜\-–—].*)?$/i.test(loweredTitle)) {
    return true;
  }
  return false;
}

/**
 * Parse `av-wiki.net` HTML pages for standard maker product codes (`Issue #67 B3`).
 * Extracts clean title (preserving original punctuation), actresses, release/distribution date,
 * and maker/studio without scraping noisy page tags.
 */
export function parseAvWikiHtml(html: string, productCode: string, sourceUrl: string): ProviderLookupResult {
  const normalizedCode = cleanMetadataText(productCode).toUpperCase();
  const requestedParsed = parseStandardProductCode(normalizedCode);

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const rawTitle = titleMatch?.[1] ?? '';
  const rawOgTitle = extractOgTitle(html);

  const actressSet = new Set<string>();
  let maker = '';
  let mediaDate: string | null = null;
  let hasActressDlField = false;
  let hasRecognizedDlField = false;
  let pageProductCodeRaw = '';

  const dlPairRe = /<dt\b[^>]*>([\s\S]*?)<\/dt>((?:\s*<dd\b[^>]*>[\s\S]*?<\/dd>)+)/gi;
  for (const pairMatch of html.matchAll(dlPairRe)) {
    const label = cleanMetadataText(pairMatch[1]!.replace(/<[^>]+>/g, '')).replace(/[:：]+$/, '');
    const ddBlocks = [...pairMatch[2]!.matchAll(/<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)].map((m) => m[1]!);
    if (ddBlocks.length === 0) continue;

    if (label === 'AV女優名' || label === 'AV女優' || label === '女優名') {
      hasActressDlField = true;
      hasRecognizedDlField = true;
      for (const name of extractAvWikiActressValues(ddBlocks)) {
        actressSet.add(name);
      }
    } else if (label === 'メーカー品番') {
      hasRecognizedDlField = true;
      if (!pageProductCodeRaw) {
        pageProductCodeRaw = cleanMetadataText(ddBlocks.map((b) => b.replace(/<[^>]+>/g, ' ')).join(' '));
      }
    } else if (label === 'メーカー') {
      hasRecognizedDlField = true;
      if (!maker) {
        const anchors = ddBlocks.flatMap((block) =>
          [...block.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)]
            .map((m) => cleanMetadataText(m[1]!.replace(/<[^>]+>/g, '')))
            .filter((s) => Boolean(s) && !/^[-—–_]+$/.test(s)),
        );
        if (anchors.length > 0) {
          maker = anchors[0]!;
        } else {
          const plainMaker = cleanMetadataText(ddBlocks.map((b) => b.replace(/<[^>]+>/g, ' ')).join(' '));
          if (plainMaker && !/^[-—–_]+$/.test(plainMaker)) {
            maker = plainMaker;
          }
        }
      }
    } else if (label === '配信日' || label === '配信開始日' || label === '発売日' || label === '公開日') {
      hasRecognizedDlField = true;
      if (!mediaDate) {
        for (const block of ddBlocks) {
          const foundDate = extractAvWikiIsoDate(block.replace(/<[^>]+>/g, ' '));
          if (foundDate) {
            mediaDate = foundDate;
            break;
          }
        }
      }
    }
  }

  const bodyHtml = html
    .replace(/<head\b[\s\S]*?<\/head>/gi, ' ')
    .replace(/<title\b[\s\S]*?<\/title>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ');
  const bodyPlainText = cleanMetadataText(bodyHtml.replace(/<[^>]+>/g, ' '));

  const codePattern = buildAvWikiCodePattern(normalizedCode);
  const titleHeaderText = `${cleanPreservingPunctuation(rawTitle)} ${cleanPreservingPunctuation(rawOgTitle)}`;
  const hasCodeInTitle = Boolean(
    codePattern && new RegExp(`(?<![A-Za-z0-9])${codePattern}(?![A-Za-z0-9])`, 'i').test(titleHeaderText),
  );
  const hasAvWikiTitleMarker = /に出てるAV女優/i.test(titleHeaderText);
  const hasBodyArticleMarker = /(?:AV女優名|メーカー品番)\s*[:：]?/i.test(bodyPlainText);
  const hasArticleEvidence = hasRecognizedDlField || hasCodeInTitle || hasAvWikiTitleMarker || hasBodyArticleMarker;

  if (isAvWikiChallengePage(html, rawTitle, hasArticleEvidence)) {
    return {
      metadata: null,
      category: 'auth_or_blocked',
      reason: 'Challenge or blocked interstitial returned by AV-WIKI.',
      sourceUrl,
    };
  }

  if (!hasArticleEvidence) {
    return {
      metadata: null,
      category: 'parse_error',
      reason: 'Response does not match an AV-WIKI article page.',
      sourceUrl,
    };
  }

  if (requestedParsed && pageProductCodeRaw) {
    const pageParsed = parseStandardProductCode(pageProductCodeRaw);
    if (pageParsed) {
      const expectedCanon = `${requestedParsed.baseCode}${requestedParsed.letterSuffix ?? ''}`;
      const actualCanon = `${pageParsed.baseCode}${pageParsed.letterSuffix ?? ''}`;
      if (actualCanon !== expectedCanon) {
        return {
          metadata: null,
          category: 'parse_error',
          reason: `AV-WIKI product code mismatch: expected ${expectedCanon}, got ${actualCanon}.`,
          sourceUrl,
        };
      }
    }
  }

  const title = stripAvWikiTitle(rawTitle, normalizedCode) || stripAvWikiTitle(rawOgTitle, normalizedCode);
  if (!title) {
    return {
      metadata: null,
      category: 'parse_error',
      reason: 'Article title not found in AV-WIKI page.',
      sourceUrl,
    };
  }

  if ((!hasActressDlField && actressSet.size === 0) || !mediaDate) {
    if (!hasActressDlField && actressSet.size === 0) {
      const plainActressMatch =
        /AV女優名\s*(?:[:：]\s*|\s+)(?!まとめ)(.+?)(?=\s*(?:メーカー品番|メーカー|配信開始日|配信日|発売日|公開日|FANZA|MGS動画)|$)/i.exec(
          bodyPlainText,
        );
      const captured = plainActressMatch?.[1]?.trim() ?? '';
      if (captured && !/^(?:メーカー品番|メーカー|配信開始日|配信日|発売日|公開日|FANZA|MGS動画)\b/i.test(captured)) {
        for (const name of splitAvWikiActressText(captured)) {
          actressSet.add(name);
        }
      }
    }

    if (!mediaDate) {
      const plainDateMatch = /(?:配信開始日|配信日|発売日|公開日)\s*[:：]?\s*([^\s].{0,24})/.exec(bodyPlainText);
      if (plainDateMatch?.[1]) {
        mediaDate = extractAvWikiIsoDate(plainDateMatch[1]);
      }
    }
  }

  const actresses = [...actressSet];
  const candidateTags = [...new Set([...actresses, ...(maker ? [maker] : [])])];

  return {
    metadata: {
      videoId: normalizedCode,
      title,
      writer: maker,
      actresses,
      mediaDate,
      candidateTags,
      sourceUrl,
      provider: 'AVWIKI',
    },
    category: 'ok',
    reason: '',
    sourceUrl,
  };
}
