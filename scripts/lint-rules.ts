#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface LintRulesResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

function walkFiles(
  dir: string,
  predicate: (full: string, name: string) => boolean,
  acc: string[] = [],
): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, predicate, acc);
    } else if (ent.isFile() && predicate(full, ent.name)) {
      acc.push(full);
    }
  }
  return acc;
}

function isCommentLine(line: string): boolean {
  return /^\s*(?:\/\*|\*|\/\/|\{\/\*)/.test(line);
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function skipWhitespaceAndComments(source: string, start: number): number {
  let k = start;
  while (k < source.length) {
    const c = source[k]!;
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      k++;
      continue;
    }
    if (c === '/' && source[k + 1] === '/') {
      k += 2;
      while (k < source.length && source[k] !== '\n') k++;
      continue;
    }
    if (c === '/' && source[k + 1] === '*') {
      k += 2;
      while (k < source.length && !(source[k] === '*' && source[k + 1] === '/')) k++;
      if (k < source.length) k += 2;
      continue;
    }
    break;
  }
  return k;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'in', 'of',
  'delete', 'yield', 'await', 'new', 'else', 'do',
]);

function canStartRegexLiteral(strippedPrefix: string): boolean {
  let prevIdx = strippedPrefix.length - 1;
  while (prevIdx >= 0 && (strippedPrefix[prevIdx] === ' ' || strippedPrefix[prevIdx] === '\t')) prevIdx--;
  if (prevIdx < 0) return true;
  const prevChar = strippedPrefix[prevIdx]!;
  if ('=(,[{:;!&|?+-*%^~<>\n\r'.includes(prevChar)) return true;
  if (/[A-Za-z0-9_$]/.test(prevChar)) {
    let wordStart = prevIdx;
    while (wordStart > 0 && /[A-Za-z0-9_$]/.test(strippedPrefix[wordStart - 1]!)) wordStart--;
    // Property access (e.g. `obj.of / 2`) is never a keyword prefix.
    let beforeWord = wordStart - 1;
    while (beforeWord >= 0 && (strippedPrefix[beforeWord] === ' ' || strippedPrefix[beforeWord] === '\t')) beforeWord--;
    if (beforeWord >= 0 && strippedPrefix[beforeWord] === '.') return false;
    return REGEX_PREFIX_KEYWORDS.has(strippedPrefix.slice(wordStart, prevIdx + 1));
  }
  return false;
}

function scanRegexLiteralEnd(source: string, slashIdx: number): number {
  let j = slashIdx + 1;
  let inClass = false;
  while (j < source.length && source[j] !== '\n') {
    const rc = source[j]!;
    if (rc === '\\') {
      j += 2;
      continue;
    }
    if (rc === '[') {
      inClass = true;
    } else if (rc === ']') {
      inClass = false;
    } else if (rc === '/' && !inClass) {
      return j + 1;
    }
    j++;
  }
  return -1;
}

/**
 * Strip JS/TS comments while preserving newline positions and keeping string/template/regex literals intact.
 */
function stripCommentsPreservingLines(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < source.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === '/' && next !== '/' && next !== '*' && canStartRegexLiteral(out)) {
      const end = scanRegexLiteralEnd(source, i);
      if (end !== -1) {
        out += source.slice(i, end);
        i = end;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === '\\') {
          j += 2;
          continue;
        }
        if (source[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      out += source.slice(i, j);
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Strip JS/TS comments AND blank out string/template/regex literals while preserving newlines.
 * Used by architecture gates so comments and prose strings never trigger false positives.
 */
function stripCommentsAndLiteralsPreservingLines(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < source.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === '/' && next !== '/' && next !== '*' && canStartRegexLiteral(out)) {
      const end = scanRegexLiteralEnd(source, i);
      if (end !== -1) {
        out += ' '.repeat(end - i);
        i = end;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === '\\') {
          j += 2;
          continue;
        }
        if (source[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      for (let m = i; m < j; m++) {
        out += source[m] === '\n' ? '\n' : ' ';
      }
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Strip JS/TS comments while preserving newline positions, and blank out string/template contents
 * except for quoted object property keys `'tempPath'`, `"tempPath"`, `'uncPath'`, `"uncPath"`
 * (even when whitespace or comments appear before `:`). Blanking all other quoted keys ensures
 * characters like `}` inside `{ "}": 0, tempPath }` can never disrupt brace balancing.
 */
function sanitizeForRpcKeyScan(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    // Single-line comment
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < source.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    // Regex literal (e.g. /[/*]/ or `return /[/*]/;`): skip so /* or quotes inside a regex never masquerade as comments/strings.
    if (ch === '/' && next !== '/' && next !== '*' && canStartRegexLiteral(out)) {
      const end = scanRegexLiteralEnd(source, i);
      if (end !== -1) {
        out += ' '.repeat(end - i);
        i = end;
        continue;
      }
    }
    // String or template literal
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === '\\') {
          j += 2;
          continue;
        }
        if (source[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      const literal = source.slice(i, j);
      const inner = source.slice(i + 1, Math.max(i + 1, j - 1));
      // Peek ahead past whitespace and comments: preserve only forbidden quoted property keys followed by ':'.
      const k = skipWhitespaceAndComments(source, j);
      if (quote !== '`' && (inner === 'tempPath' || inner === 'uncPath') && source[k] === ':') {
        out += literal;
      } else {
        out += quote;
        for (let m = i + 1; m < j - 1; m++) {
          out += source[m] === '\n' ? '\n' : ' ';
        }
        if (j - 1 > i) out += quote;
      }
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Find the matching closing `}` index for the `{` at `openBraceIdx` in sanitized source.
 */
function findBalancedBlockEnd(source: string, openBraceIdx: number): number {
  let depth = 0;
  for (let i = openBraceIdx; i < source.length; i++) {
    const c = source[i]!;
    if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Check whether any top-level property key in an RPC payload object body is `tempPath` or `uncPath`
 * (explicit key, quoted key, or shorthand property), ignoring values such as ternary expressions.
 */
function hasForbiddenPayloadKey(objectBody: string): boolean {
  const segments: string[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let segStart = 0;
  for (let i = 0; i < objectBody.length; i++) {
    const c = objectBody[i]!;
    if (c === '{') braceDepth++;
    else if (c === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (c === '(') parenDepth++;
    else if (c === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (c === '[') bracketDepth++;
    else if (c === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (c === ',' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      segments.push(objectBody.slice(segStart, i));
      segStart = i + 1;
    }
  }
  segments.push(objectBody.slice(segStart));

  const explicitForbiddenKeyRe = /^(?:(['"])(tempPath|uncPath)\1|(tempPath|uncPath))\s*:/;
  const shorthandForbiddenKeyRe = /^(?:tempPath|uncPath)$/;

  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg || seg.startsWith('...')) continue;
    if (explicitForbiddenKeyRe.test(seg) || shorthandForbiddenKeyRe.test(seg)) {
      return true;
    }
  }
  return false;
}

interface ExtractedModuleImport {
  readonly specifier: string;
  readonly isTypeOnly: boolean;
  readonly index: number;
}

/**
 * Extract static `import ... from '...'`, `export ... from '...'`, side-effect `import '...'`,
 * and dynamic `import('...')` specifiers from comment-stripped JS/TS source while ignoring string/regex literals.
 */
function extractModuleImports(source: string): ExtractedModuleImport[] {
  const noComments = stripCommentsPreservingLines(source);
  const imports: ExtractedModuleImport[] = [];

  const readStringLiteral = (
    startIdx: number,
    allowStaticTemplate = false,
  ): { readonly value: string; readonly end: number } | null => {
    const quote = noComments[startIdx];
    if (quote !== "'" && quote !== '"' && !(allowStaticTemplate && quote === '`')) return null;
    let j = startIdx + 1;
    while (j < noComments.length) {
      if (noComments[j] === '\\') {
        j += 2;
        continue;
      }
      if (quote === '`' && noComments[j] === '$' && noComments[j + 1] === '{') {
        return null;
      }
      if (noComments[j] === quote) {
        return { value: noComments.slice(startIdx + 1, j), end: j + 1 };
      }
      j++;
    }
    return null;
  };

  let i = 0;
  let prefixForRegex = '';
  while (i < noComments.length) {
    const ch = noComments[i]!;
    // Skip regex literals so tokens inside regexes cannot spoof import/export.
    if (ch === '/' && canStartRegexLiteral(prefixForRegex)) {
      const end = scanRegexLiteralEnd(noComments, i);
      if (end !== -1) {
        prefixForRegex += ' ';
        i = end;
        continue;
      }
    }
    // Skip ordinary/template string literals.
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < noComments.length) {
        if (noComments[j] === '\\') {
          j += 2;
          continue;
        }
        if (noComments[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      prefixForRegex += ' ';
      i = j;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const wordStart = i;
      while (i < noComments.length && /[A-Za-z0-9_$]/.test(noComments[i]!)) i++;
      const word = noComments.slice(wordStart, i);

      // Ignore property accesses like `obj.import(...)` or `obj.export`.
      let prevIdx = wordStart - 1;
      while (prevIdx >= 0 && (noComments[prevIdx] === ' ' || noComments[prevIdx] === '\t')) prevIdx--;
      const isProperty = prevIdx >= 0 && noComments[prevIdx] === '.';

      if (!isProperty && (word === 'import' || word === 'export')) {
        let k = skipWhitespaceAndComments(noComments, i);
        // Dynamic import('...') or static template import(`...`)
        if (word === 'import' && noComments[k] === '(') {
          const argStart = skipWhitespaceAndComments(noComments, k + 1);
          const lit = readStringLiteral(argStart, true);
          if (lit) {
            imports.push({ specifier: lit.value, isTypeOnly: false, index: wordStart });
            i = lit.end;
            prefixForRegex += ' ';
            continue;
          }
        }

        // Side-effect import '...'
        if (word === 'import' && (noComments[k] === "'" || noComments[k] === '"')) {
          const lit = readStringLiteral(k);
          if (lit) {
            imports.push({ specifier: lit.value, isTypeOnly: false, index: wordStart });
            i = lit.end;
            prefixForRegex += ' ';
            continue;
          }
        }

        // Static `import [type] ... from '...'` or `export [type] { ... } / * [as ns] from '...'`
        let isTypeOnly = false;
        const typeMatch = /^type(?=\s+(?:\{|\*|[A-Za-z_$]))/.exec(noComments.slice(k));
        if (typeMatch) {
          isTypeOnly = true;
          k = skipWhitespaceAndComments(noComments, k + 4);
        }

        const readFromSpecifier = (pos: number): number => {
          const fromPos = skipWhitespaceAndComments(noComments, pos);
          if (!/^from(?![A-Za-z0-9_$])/.test(noComments.slice(fromPos))) return -1;
          const specStart = skipWhitespaceAndComments(noComments, fromPos + 4);
          const lit = readStringLiteral(specStart);
          if (!lit) return -1;
          imports.push({ specifier: lit.value, isTypeOnly, index: wordStart });
          return lit.end;
        };

        if (word === 'export') {
          if (noComments[k] === '*') {
            let afterStar = skipWhitespaceAndComments(noComments, k + 1);
            if (/^as(?![A-Za-z0-9_$])/.test(noComments.slice(afterStar))) {
              afterStar = skipWhitespaceAndComments(noComments, afterStar + 2);
              while (afterStar < noComments.length && /[A-Za-z0-9_$]/.test(noComments[afterStar]!)) afterStar++;
            }
            const end = readFromSpecifier(afterStar);
            if (end !== -1) i = end;
          } else if (noComments[k] === '{') {
            const closeIdx = findBalancedBlockEnd(noComments, k);
            if (closeIdx !== -1) {
              const end = readFromSpecifier(closeIdx + 1);
              if (end !== -1) i = end;
            }
          }
        } else {
          // `import` clause: scan until matching `from '...'`, stopping at `;` or a statement boundary.
          let braceDepth = 0;
          let cursor = k;
          while (cursor < noComments.length) {
            const c = noComments[cursor]!;
            if (c === '{') {
              braceDepth++;
              cursor++;
              continue;
            }
            if (c === '}') {
              braceDepth = Math.max(0, braceDepth - 1);
              cursor++;
              continue;
            }
            if (braceDepth === 0 && c === ';') break;
            if (braceDepth === 0 && /[A-Za-z_$]/.test(c)) {
              const kwStart = cursor;
              while (cursor < noComments.length && /[A-Za-z0-9_$]/.test(noComments[cursor]!)) cursor++;
              const kw = noComments.slice(kwStart, cursor);
              if (kw === 'from') {
                const specStart = skipWhitespaceAndComments(noComments, cursor);
                const lit = readStringLiteral(specStart);
                if (lit) {
                  imports.push({ specifier: lit.value, isTypeOnly, index: wordStart });
                  i = lit.end;
                }
                break;
              }
              continue;
            }
            cursor++;
          }
        }
      }

      prefixForRegex += word;
      continue;
    }

    prefixForRegex += ch;
    i++;
  }

  return imports;
}

const FORBIDDEN_LAYER_TARGETS: Readonly<Record<string, ReadonlySet<string>>> = {
  db: new Set(['mutations', 'search', 'ingestion', 'backfill', 'performers', 'runtime', 'client']),
  tags: new Set(['mutations', 'search', 'ingestion', 'backfill', 'performers', 'runtime', 'client']),
  search: new Set(['mutations', 'ingestion', 'backfill', 'performers', 'runtime', 'client']),
  mutations: new Set(['search', 'client']),
  runtime: new Set(['mutations', 'performers', 'backfill', 'search', 'client']),
};

/**
 * Run deterministic zero-dependency static lint rules against `repoRoot` (Issue #28).
 */
export function runLintRules(repoRoot: string): LintRulesResult {
  const violations: string[] = [];
  const rel = (abs: string): string => path.relative(repoRoot, abs).replace(/\\/g, '/');

  // 1. Client UI rules: zero hardcoded colors, zero native <select>, zero raw UNC literals / RPC tempPath payloads.
  const clientFiles = walkFiles(
    path.join(repoRoot, 'src', 'client'),
    (_full, name) => /\.(tsx?|css)$/.test(name),
  );
  // Ordinary JS string literals require escaped backslashes (\\\\server\\share -> \\server\share at runtime).
  const ordinaryUncLiteralRe = /(['"`])(?:\\.|(?!\1)[^\\])*?\\\\\\\\[A-Za-z0-9._-]+\\\\[A-Za-z0-9._-]+(?:\\.|(?!\1)[^\\])*?\1/;
  // String.raw`...` templates represent literal backslashes directly (\\server\share), including multiline templates.
  const stringRawUncLiteralRe = /\bString\.raw`[^`]*?\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._-]+[^`]*?`/g;
  const rpcCallStartRe = /\bmediaLibrary\.[A-Za-z0-9_]+\s*\(\s*\{/g;

  for (const file of clientFiles) {
    const relPath = rel(file);
    const isTsx = file.endsWith('.tsx');
    const isCode = /\.(tsx?)$/.test(file);
    const isLocales = relPath === 'src/client/locales.ts';
    const content = fs.readFileSync(file, 'utf8');
    const lines = content.split('\n');
    lines.forEach((line, idx) => {
      if (/#[0-9a-fA-F]{3,8}\b/.test(line) || /\brgba?\s*\(/.test(line)) {
        violations.push(`${relPath}:${idx + 1} hardcoded color: ${line.trim()}`);
      }
      if (isTsx && /<select\b/.test(line) && !isCommentLine(line)) {
        violations.push(`${relPath}:${idx + 1} forbidden native <select> (Issue #28 / #47 B3): ${line.trim()}`);
      }
      if (isCode && !isLocales && !isCommentLine(line)) {
        if (ordinaryUncLiteralRe.test(line)) {
          violations.push(`${relPath}:${idx + 1} forbidden raw UNC literal in client code (Issue #28): ${line.trim()}`);
        }
      }
    });

    if (isCode && !isLocales) {
      const noComments = stripCommentsPreservingLines(content);
      stringRawUncLiteralRe.lastIndex = 0;
      let rawMatch: RegExpExecArray | null;
      while ((rawMatch = stringRawUncLiteralRe.exec(noComments)) !== null) {
        const lineNo = lineNumberAt(noComments, rawMatch.index);
        violations.push(
          `${relPath}:${lineNo} forbidden raw UNC literal in client code (Issue #28): ${rawMatch[0].replace(/\s+/g, ' ').trim()}`,
        );
      }
    }

    if (isCode) {
      const sanitized = sanitizeForRpcKeyScan(content);
      rpcCallStartRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rpcCallStartRe.exec(sanitized)) !== null) {
        const openBraceIdx = match.index + match[0].length - 1;
        const closeBraceIdx = findBalancedBlockEnd(sanitized, openBraceIdx);
        if (closeBraceIdx === -1) continue;
        const objectBody = sanitized.slice(openBraceIdx + 1, closeBraceIdx);
        if (hasForbiddenPayloadKey(objectBody)) {
          const lineNo = lineNumberAt(sanitized, match.index);
          const snippet = sanitized.slice(match.index, closeBraceIdx + 1).replace(/\s+/g, ' ').trim();
          violations.push(
            `${relPath}:${lineNo} forbidden raw path field in client RPC call (Issue #28 / #29): ${snippet}`,
          );
        }
      }
    }
  }

  // 2. Machine absolute path rule across src/, scripts/*.{ts,mjs}, and tsconfig.test.json.
  const machinePathFiles = [
    ...walkFiles(path.join(repoRoot, 'src'), (_full, name) => /\.(tsx?|css)$/.test(name)),
    ...walkFiles(path.join(repoRoot, 'scripts'), (_full, name) => /\.(mjs|ts)$/.test(name)),
  ];
  const tsconfigTestPath = path.join(repoRoot, 'tsconfig.test.json');
  if (fs.existsSync(tsconfigTestPath)) {
    machinePathFiles.push(tsconfigTestPath);
  }
  const machinePathRe = /(?:\/home\/[A-Za-z0-9._-]+(?:\/|['"`\s]|$)|C:\\\\Users(?:\\\\|['"`\s]|$)|C:\/Users(?:\/|['"`\s]|$))/i;
  for (const file of machinePathFiles) {
    const relPath = rel(file);
    if (relPath === 'scripts/lint-rules.ts') continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      if (!isCommentLine(line) && machinePathRe.test(line)) {
        violations.push(`${relPath}:${idx + 1} forbidden hardcoded machine path (Issue #28): ${line.trim()}`);
      }
    });
  }

  // 3. Safe FS Gate (Issue #143 B5): src/ingestion/ and src/mutations/ must route directory creation
  //    and file renames through src/fs-safe-ops.ts (ensureContainedDirectory / moveFileNoOverwrite / moveToSafeTrash).
  const safeFsTargets = [
    ...walkFiles(path.join(repoRoot, 'src', 'ingestion'), (_full, name) => name.endsWith('.ts')),
    ...walkFiles(path.join(repoRoot, 'src', 'mutations'), (_full, name) => name.endsWith('.ts')),
  ];
  const rawFsMutRe = /\b(?:fileOps\s*\.\s*(?:rename|ensureDir)|(?:fs|fsp)\s*\.\s*(?:rename|renameSync|mkdir|mkdirSync))\s*\(/g;
  for (const file of safeFsTargets) {
    const relPath = rel(file);
    const content = fs.readFileSync(file, 'utf8');
    const codeOnly = stripCommentsAndLiteralsPreservingLines(content);
    rawFsMutRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rawFsMutRe.exec(codeOnly)) !== null) {
      const lineNo = lineNumberAt(codeOnly, match.index);
      violations.push(
        `${relPath}:${lineNo} Safe FS Gate violation (Issue #143): route '${match[0].slice(0, -1)}' through src/fs-safe-ops.ts instead of raw rename/mkdir`,
      );
    }
  }

  // 4. Layer Dependency Gate (Issue #146 B6 / #148 B6 / #150 B4): enforce acyclic lower-layer import direction across
  //    src/domain/, src/db/, src/tags/, src/search/, src/mutations/, and src/runtime/.
  const layerDirs = ['domain', 'db', 'tags', 'search', 'mutations', 'runtime'] as const;
  for (const sourceLayer of layerDirs) {
    const layerFiles = walkFiles(
      path.join(repoRoot, 'src', sourceLayer),
      (_full, name) => name.endsWith('.ts') || name.endsWith('.tsx'),
    );
    for (const file of layerFiles) {
      const relPath = rel(file);
      const content = fs.readFileSync(file, 'utf8');
      for (const imp of extractModuleImports(content)) {
        const lineNo = lineNumberAt(content, imp.index);
        if (sourceLayer === 'domain') {
          // Strict allowlist for src/domain/: ONLY same-layer relative imports or type-only src/types.ts.
          if (!imp.specifier.startsWith('.')) {
            violations.push(
              `${relPath}:${lineNo} Layer Dependency Gate violation (Issue #146): src/domain/ must remain pure and cannot import '${imp.specifier}'`,
            );
            continue;
          }
          const targetRel = rel(path.resolve(path.dirname(file), imp.specifier));
          const isSameDomain = targetRel.startsWith('src/domain/');
          const isTypeOnlyTypes =
            imp.isTypeOnly && (targetRel === 'src/types.ts' || targetRel === 'src/types');
          if (!isSameDomain && !isTypeOnlyTypes) {
            violations.push(
              `${relPath}:${lineNo} Layer Dependency Gate violation (Issue #146): src/domain/ cannot import '${imp.specifier}' (${targetRel})`,
            );
          }
          continue;
        }

        if (!imp.specifier.startsWith('.')) continue;
        const targetRel = rel(path.resolve(path.dirname(file), imp.specifier));
        const targetMatch = /^src\/([^/]+)\//.exec(targetRel);
        if (!targetMatch) continue;
        const targetLayer = targetMatch[1]!;
        const forbidden = FORBIDDEN_LAYER_TARGETS[sourceLayer];
        if (forbidden?.has(targetLayer)) {
          violations.push(
            `${relPath}:${lineNo} Layer Dependency Gate violation (Issue #146): src/${sourceLayer}/ cannot import from src/${targetLayer}/ ('${imp.specifier}')`,
          );
        }
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const res = runLintRules(repoRoot);
  if (!res.ok) {
    console.error('Static lint rules gate failed:\n' + res.violations.join('\n'));
    process.exit(1);
  }
  console.log('Static lint rules gate passed (0 hardcoded colors, 0 native <select>, 0 client UNC/RPC raw paths, 0 machine paths, 0 Safe FS Gate violations, 0 Layer Dependency Gate violations).');
}
