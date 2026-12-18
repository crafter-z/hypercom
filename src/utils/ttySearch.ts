/**
 * Dependency-free TTY buffer search engine compatible with xterm.js `IBuffer`.
 *
 * Scans logical buffer rows (`getLine(y)?.translateToString(true)`) using
 * literal matching or ReDoS-guarded regex matching via `safeRegex`.
 */
import { compileSafeRegex, type SafeRegexError } from './safeRegex';

export const DEFAULT_TTY_SEARCH_MAX_MATCHES = 5000;

export interface TtySearchBufferLineLike {
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

export interface TtySearchBufferLike {
  readonly length: number;
  getLine(y: number): TtySearchBufferLineLike | undefined;
}

export interface TtySearchMatch {
  row: number;
  col: number;
  length: number;
}

export interface TtySearchOptions {
  isRegex?: boolean;
  caseSensitive?: boolean;
  maxMatches?: number;
}

export interface TtySearchResult {
  matches: TtySearchMatch[];
  error: SafeRegexError | null;
  truncated: boolean;
}

function normalizeMaxMatches(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TTY_SEARCH_MAX_MATCHES;
  if (!Number.isFinite(value)) return DEFAULT_TTY_SEARCH_MAX_MATCHES;
  return Math.max(0, Math.floor(value));
}

function findLiteralRowMatches(
  lineText: string,
  query: string,
  caseSensitive: boolean,
  row: number,
  matches: TtySearchMatch[],
  maxMatches: number,
): boolean {
  const haystack = caseSensitive ? lineText : lineText.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  if (!needle) return false;

  // Fast path when case folding preserves string length (true for almost all text).
  if (haystack.length === lineText.length) {
    let cursor = 0;
    while (cursor <= haystack.length - needle.length) {
      const at = haystack.indexOf(needle, cursor);
      if (at < 0) break;
      if (matches.length >= maxMatches) return true;
      matches.push({ row, col: at, length: query.length });
      cursor = at + needle.length;
    }
    return false;
  }

  // Fallback for case-folding length expansion (e.g. İ -> i\u0307).
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const point of lineText) {
    const lower = point.toLowerCase();
    for (let i = 0; i < lower.length; i += 1) {
      starts.push(offset);
      ends.push(offset + point.length);
    }
    offset += point.length;
  }
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, cursor);
    if (at < 0) break;
    if (matches.length >= maxMatches) return true;
    const start = starts[at] ?? lineText.length;
    const end = ends[at + needle.length - 1] ?? lineText.length;
    matches.push({ row, col: start, length: Math.max(1, end - start) });
    cursor = at + needle.length;
  }
  return false;
}

function findRegexRowMatches(
  lineText: string,
  regex: RegExp,
  row: number,
  matches: TtySearchMatch[],
  maxMatches: number,
): boolean {
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(lineText)) !== null) {
    const start = match.index;
    const length = match[0].length;
    if (length > 0) {
      if (matches.length >= maxMatches) return true;
      matches.push({ row, col: start, length });
    } else {
      // Guard against zero-length infinite loops (e.g. `a*`, `^`, `$`).
      const step = (lineText.codePointAt(start) ?? 0) > 0xffff ? 2 : 1;
      regex.lastIndex = start + step;
      if (regex.lastIndex > lineText.length) break;
    }
  }
  return false;
}

/**
 * Search all rows of an xterm-like buffer for literal or safe-regex matches.
 */
export function findTtyMatches(
  buffer: TtySearchBufferLike,
  query: string,
  options?: TtySearchOptions,
): TtySearchResult {
  if (!query) {
    return { matches: [], error: null, truncated: false };
  }

  const isRegex = options?.isRegex ?? false;
  const caseSensitive = options?.caseSensitive ?? false;
  const maxMatches = normalizeMaxMatches(options?.maxMatches);

  let compiledRegex: RegExp | null = null;
  if (isRegex) {
    const compiled = compileSafeRegex(query, caseSensitive ? 'g' : 'gi');
    if (!compiled.regex) {
      return { matches: [], error: compiled.error, truncated: false };
    }
    compiledRegex = compiled.regex;
  }

  const matches: TtySearchMatch[] = [];
  const totalRows = Math.max(0, buffer.length);

  for (let row = 0; row < totalRows; row += 1) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const text = line.translateToString(true);
    if (!text) continue;

    const hitLimit = compiledRegex
      ? findRegexRowMatches(text, compiledRegex, row, matches, maxMatches)
      : findLiteralRowMatches(text, query, caseSensitive, row, matches, maxMatches);
    if (hitLimit) {
      return { matches, error: null, truncated: true };
    }
  }

  return { matches, error: null, truncated: false };
}
