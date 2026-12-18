import { describe, it, expect } from 'vitest';
import {
  DEFAULT_TTY_SEARCH_MAX_MATCHES,
  findTtyMatches,
  type TtySearchBufferLike,
} from './ttySearch';
import { MAX_SAFE_REGEX_PATTERN_LENGTH } from './safeRegex';

function makeBuffer(rows: Array<string | undefined>): TtySearchBufferLike {
  return {
    length: rows.length,
    getLine: (y: number) => {
      const text = rows[y];
      if (text === undefined) return undefined;
      return {
        translateToString: (trimRight?: boolean) => (trimRight ? text.replace(/\s+$/, '') : text),
      };
    },
  };
}

describe('findTtyMatches', () => {
  it('returns empty matches for empty query or empty buffer', () => {
    expect(findTtyMatches(makeBuffer(['hello']), '')).toEqual({
      matches: [],
      error: null,
      truncated: false,
    });
    expect(findTtyMatches(makeBuffer([]), 'hello')).toEqual({
      matches: [],
      error: null,
      truncated: false,
    });
  });

  it('performs case-insensitive literal search by default and handles multiple hits per row', () => {
    const buf = makeBuffer([
      'AT+OK at+ok   ',
      undefined,
      'nothing here',
      'final At+Ok line',
    ]);
    const result = findTtyMatches(buf, 'at+ok');
    expect(result).toEqual({
      matches: [
        { row: 0, col: 0, length: 5 },
        { row: 0, col: 6, length: 5 },
        { row: 3, col: 6, length: 5 },
      ],
      error: null,
      truncated: false,
    });
  });

  it('respects caseSensitive option in literal and regex modes', () => {
    const buf = makeBuffer(['foo Foo FOO']);
    expect(findTtyMatches(buf, 'Foo', { caseSensitive: true })).toEqual({
      matches: [{ row: 0, col: 4, length: 3 }],
      error: null,
      truncated: false,
    });
    expect(findTtyMatches(buf, 'Foo', { isRegex: true, caseSensitive: true })).toEqual({
      matches: [{ row: 0, col: 4, length: 3 }],
      error: null,
      truncated: false,
    });
    expect(findTtyMatches(buf, 'foo', { isRegex: true, caseSensitive: false }).matches).toHaveLength(3);
  });

  it('supports regex matches across rows', () => {
    const buf = makeBuffer(['[12] ERR: bad', 'OK', '[34] err: worse']);
    expect(findTtyMatches(buf, '\\[\\d+\\]\\s+err', { isRegex: true })).toEqual({
      matches: [
        { row: 0, col: 0, length: 8 },
        { row: 2, col: 0, length: 8 },
      ],
      error: null,
      truncated: false,
    });
  });

  it('guards against zero-length infinite regex loops', () => {
    const buf = makeBuffer(['baba', '', '😀a']);
    const result = findTtyMatches(buf, 'a*', { isRegex: true });
    expect(result).toEqual({
      matches: [
        { row: 0, col: 1, length: 1 },
        { row: 0, col: 3, length: 1 },
        { row: 2, col: 2, length: 1 },
      ],
      error: null,
      truncated: false,
    });

    expect(findTtyMatches(buf, '^$', { isRegex: true })).toEqual({
      matches: [],
      error: null,
      truncated: false,
    });
  });

  it('reports invalid and unsafe regex patterns cleanly', () => {
    const buf = makeBuffer(['hello']);
    expect(findTtyMatches(buf, '[unclosed', { isRegex: true })).toEqual({
      matches: [],
      error: 'invalid',
      truncated: false,
    });
    expect(findTtyMatches(buf, '(a+)+$', { isRegex: true })).toEqual({
      matches: [],
      error: 'unsafe',
      truncated: false,
    });
    expect(
      findTtyMatches(buf, 'a'.repeat(MAX_SAFE_REGEX_PATTERN_LENGTH + 1), { isRegex: true }),
    ).toEqual({
      matches: [],
      error: 'unsafe',
      truncated: false,
    });
  });

  it('caps results at maxMatches and sets truncated only when exceeded', () => {
    const buf = makeBuffer(['x x x', 'x x']);
    expect(findTtyMatches(buf, 'x', { maxMatches: 5 })).toEqual({
      matches: [
        { row: 0, col: 0, length: 1 },
        { row: 0, col: 2, length: 1 },
        { row: 0, col: 4, length: 1 },
        { row: 1, col: 0, length: 1 },
        { row: 1, col: 2, length: 1 },
      ],
      error: null,
      truncated: false,
    });

    const capped = findTtyMatches(buf, 'x', { maxMatches: 3 });
    expect(capped.matches).toHaveLength(3);
    expect(capped.truncated).toBe(true);
    expect(capped.error).toBeNull();
  });

  it('uses default maxMatches of 5000', () => {
    expect(DEFAULT_TTY_SEARCH_MAX_MATCHES).toBe(5000);
    const rows = Array.from({ length: 5005 }, () => 'hit');
    const result = findTtyMatches(makeBuffer(rows), 'hit');
    expect(result.matches).toHaveLength(5000);
    expect(result.truncated).toBe(true);
    expect(result.error).toBeNull();
  });

  it('handles non-overlapping literal matches and case-folding length expansion', () => {
    const buf = makeBuffer(['aaaa', 'AİB']);
    expect(findTtyMatches(buf, 'aa')).toEqual({
      matches: [
        { row: 0, col: 0, length: 2 },
        { row: 0, col: 2, length: 2 },
      ],
      error: null,
      truncated: false,
    });
    expect(findTtyMatches(buf, 'ib')).toEqual({
      matches: [],
      error: null,
      truncated: false,
    });
    expect(findTtyMatches(makeBuffer(['İx']), 'x')).toEqual({
      matches: [{ row: 0, col: 1, length: 1 }],
      error: null,
      truncated: false,
    });
  });
});
