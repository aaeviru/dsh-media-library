import type { FetchedMetadataCandidate } from '../../types.ts';

export interface ProviderMetadata {
  readonly videoId: string;
  readonly title: string;
  readonly writer: string;
  readonly actresses: readonly string[];
  readonly mediaDate: string | null;
  readonly candidateTags: readonly string[];
  readonly sourceUrl: string;
  readonly provider: 'FC2CMADB' | 'FC2PPVDB' | 'AVWIKI';
}

export interface ProviderLookupResult {
  readonly metadata: ProviderMetadata | null;
  readonly category: FetchedMetadataCandidate['category'];
  readonly reason: string;
  readonly sourceUrl: string;
}

/**
 * Map a provider's structured `writer` slot to its target `tags.kind` when creating a new tag:
 * FC2 providers (`FC2CMADB`, `FC2PPVDB`) -> `'seller'`; AV-Wiki (`AVWIKI`) maker -> `'studio'`.
 */
export function resolveStructuredWriterKind(
  provider: string | null | undefined,
): 'seller' | 'studio' | null {
  const normalized = (provider ?? '').trim().toLowerCase();
  if (normalized === 'avwiki') return 'studio';
  if (normalized === 'fc2cmadb' || normalized === 'fc2ppvdb') return 'seller';
  return null;
}

function safeFromCodePoint(codePoint: number): string {
  if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
    return '';
  }
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
    return '';
  }
  return String.fromCodePoint(codePoint);
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, dec: string) => safeFromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeFromCodePoint(Number.parseInt(hex, 16)));
}

export function cleanPreservingPunctuation(text: string | null | undefined): string {
  if (!text) return '';
  return decodeHtmlEntities(text)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[ \t\r\n\f]+/g, ' ')
    .trim();
}

export function cleanMetadataText(text: string | null | undefined): string {
  if (!text) return '';
  return decodeHtmlEntities(text)
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractIsoDateFromText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = /\b(20\d{2}|19\d{2})[-/](0[1-9]|1[0-2])[-/](0[1-9]|[12]\d|3[01])\b/.exec(raw);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractAnchorOrTextValues(cellHtml: string): string[] {
  const anchors = [...cellHtml.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)]
    .map((m) => cleanMetadataText(m[1]!.replace(/<[^>]+>/g, '')))
    .filter(Boolean);
  if (anchors.length > 0) return anchors;
  const plain = cleanMetadataText(cellHtml.replace(/<[^>]+>/g, ' '));
  return plain
    .split(/[,、/]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseTableMetadataRows(html: string): {
  writer: string;
  actresses: string[];
  mediaDate: string | null;
  tags: string[];
} {
  let writer = '';
  const actresses: string[] = [];
  let mediaDate: string | null = null;
  const tags: string[] = [];

  for (const rowMatch of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const rowHtml = rowMatch[1]!;
    const thMatch = /<th\b[^>]*>([\s\S]*?)<\/th>/i.exec(rowHtml);
    const tdMatch = /<td\b[^>]*>([\s\S]*?)<\/td>/i.exec(rowHtml);
    if (!thMatch || !tdMatch) continue;
    const label = cleanMetadataText(thMatch[1]!.replace(/<[^>]+>/g, '')).replace(/[:：]+$/, '');
    const cellHtml = tdMatch[1]!;

    if (label === '販売者' && !writer) {
      writer = extractAnchorOrTextValues(cellHtml)[0] ?? '';
    } else if (label === '女優') {
      actresses.push(...extractAnchorOrTextValues(cellHtml));
    } else if ((label === '販売日' || label === '公開日' || label === '配信日') && !mediaDate) {
      mediaDate = extractIsoDateFromText(cleanMetadataText(cellHtml.replace(/<[^>]+>/g, ' ')));
    } else if (label === 'タグ') {
      tags.push(...extractAnchorOrTextValues(cellHtml));
    }
  }

  return { writer, actresses, mediaDate, tags };
}
