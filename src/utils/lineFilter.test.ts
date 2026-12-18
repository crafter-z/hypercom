import { describe, it, expect } from 'vitest';
import { compileLineFilterRegex, linePassesFilter, type DirectionFilter } from './lineFilter';
import { MAX_SAFE_REGEX_PATTERN_LENGTH } from './safeRegex';
import type { TerminalLine } from '../types';

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

// RX 行不带 content（方案B, issue #14）：文本由 linePassesFilter 内部经 getLineText
// 按 rawData + encoding 惰性解码；TX 行保留 content。
const makeLine = (overrides?: Partial<TerminalLine>): TerminalLine => ({
  timestamp: 0,
  direction: 'RX',
  rawData: new Uint8Array(),
  isHex: false,
  ...overrides,
});

const passes = (
  line: TerminalLine,
  direction: DirectionFilter,
  keyword = '',
  encoding = 'UTF-8',
): boolean => linePassesFilter(line, direction, keyword, encoding);

describe('linePassesFilter', () => {
  it('passes every line when no filter is active', () => {
    const lines = [
      makeLine({ direction: 'TX', content: 'AT+RESET' }),
      makeLine({ direction: 'RX', rawData: bytes('OK') }),
    ];
    expect(lines.every((l) => passes(l, 'all'))).toBe(true);
  });

  it('keeps only the requested direction', () => {
    const tx = makeLine({ direction: 'TX', content: 'AT+GMR' });
    const rx = makeLine({ direction: 'RX', rawData: bytes('OK') });
    expect(passes(tx, 'TX')).toBe(true);
    expect(passes(tx, 'RX')).toBe(false);
    expect(passes(rx, 'RX')).toBe(true);
    expect(passes(rx, 'TX')).toBe(false);
  });

  it('matches keyword case-insensitively against content', () => {
    const line = makeLine({ content: 'AT+RESET' });
    expect(passes(line, 'all', 'at+res')).toBe(true);
    expect(passes(line, 'all', 'RESET')).toBe(true);
    expect(passes(line, 'all', 'zzz')).toBe(false);
  });

  it('trims the keyword and treats whitespace-only as no keyword', () => {
    const line = makeLine({ content: 'OK' });
    expect(passes(line, 'all', '  ok  ')).toBe(true);
    expect(passes(line, 'all', '   ')).toBe(true);
  });

  it('combines direction and keyword (AND semantics)', () => {
    const tx = makeLine({ direction: 'TX', content: 'AT+GMR' });
    const rx = makeLine({ direction: 'RX', content: 'AT command echoed' });
    expect(passes(tx, 'TX', 'at')).toBe(true);
    expect(passes(tx, 'RX', 'at')).toBe(false);
    expect(passes(rx, 'RX', 'at')).toBe(true);
    expect(passes(rx, 'TX', 'at')).toBe(false);
  });

  it('decodes RX rawData lazily under the given encoding', () => {
    // GBK: C4E3 BAC3 = 你好；UTF-8 下同一字节序列解不出该文本
    const line = makeLine({ rawData: new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]) });
    expect(passes(line, 'all', '你好')).toBe(false);
    expect(passes(line, 'all', '你好', 'GBK')).toBe(true);
  });

  it('accepts every DirectionFilter value', () => {
    const dirs: DirectionFilter[] = ['all', 'TX', 'RX'];
    const line = makeLine({ direction: 'RX', content: 'x' });
    // 'all' 与 'RX' 放行，'TX' 拒绝
    expect(dirs.map((d) => passes(line, d))).toEqual([true, false, true]);
  });

  it('supports exclude mode for literal keywords while preserving direction/empty semantics', () => {
    const rxHeartbeat = makeLine({ direction: 'RX', rawData: bytes('HEARTBEAT 01') });
    const rxPayload = makeLine({ direction: 'RX', rawData: bytes('DATA OK') });
    const txHeartbeat = makeLine({ direction: 'TX', content: 'HEARTBEAT' });

    expect(linePassesFilter(rxHeartbeat, 'all', 'heartbeat', 'UTF-8', false, { exclude: true })).toBe(false);
    expect(linePassesFilter(rxPayload, 'all', 'heartbeat', 'UTF-8', false, { exclude: true })).toBe(true);
    // Direction still filters before exclude keyword inversion.
    expect(linePassesFilter(txHeartbeat, 'RX', 'heartbeat', 'UTF-8', false, { exclude: true })).toBe(false);
    // Empty keyword passes even when exclude is enabled.
    expect(linePassesFilter(rxHeartbeat, 'all', '   ', 'UTF-8', false, { exclude: true })).toBe(true);
  });

  it('supports case-insensitive regex mode and precompiled regex', () => {
    const errLine = makeLine({ rawData: bytes('ERR_42: timeout') });
    const okLine = makeLine({ rawData: bytes('INFO: ok') });

    expect(linePassesFilter(errLine, 'all', '^err_\\d+', 'UTF-8', false, { isRegex: true })).toBe(true);
    expect(linePassesFilter(okLine, 'all', '^err_\\d+', 'UTF-8', false, { isRegex: true })).toBe(false);

    const { regex, error } = compileLineFilterRegex('^err_\\d+');
    expect(error).toBeNull();
    expect(regex).not.toBeNull();
    expect(linePassesFilter(errLine, 'all', '^err_\\d+', 'UTF-8', false, { isRegex: true, compiledRegex: regex })).toBe(true);
    expect(linePassesFilter(errLine, 'all', '^err_\\d+', 'UTF-8', false, { isRegex: true, exclude: true, compiledRegex: regex })).toBe(false);
    expect(linePassesFilter(okLine, 'all', '^err_\\d+', 'UTF-8', false, { isRegex: true, exclude: true, compiledRegex: regex })).toBe(true);
  });

  it('resets stateful global compiledRegex between calls', () => {
    const globalRegex = /err_\d+/gi;
    const line1 = makeLine({ content: 'ERR_10' });
    const line2 = makeLine({ content: 'ERR_20' });
    expect(linePassesFilter(line1, 'all', 'err_\\d+', 'UTF-8', false, { isRegex: true, compiledRegex: globalRegex })).toBe(true);
    expect(linePassesFilter(line2, 'all', 'err_\\d+', 'UTF-8', false, { isRegex: true, compiledRegex: globalRegex })).toBe(true);
  });

  it('passes unfiltered when regex is invalid or unsafe (even with exclude)', () => {
    const line = makeLine({ content: 'anything' });
    expect(linePassesFilter(line, 'all', '[unclosed', 'UTF-8', false, { isRegex: true })).toBe(true);
    expect(linePassesFilter(line, 'all', '[unclosed', 'UTF-8', false, { isRegex: true, exclude: true })).toBe(true);
    expect(linePassesFilter(line, 'all', '(a+)+$', 'UTF-8', false, { isRegex: true, compiledRegex: null })).toBe(true);
    expect(linePassesFilter(line, 'all', '(a+)+$', 'UTF-8', false, { isRegex: true, exclude: true, compiledRegex: null })).toBe(true);
  });
});

describe('compileLineFilterRegex', () => {
  it('returns null regex and null error for empty or whitespace keyword', () => {
    expect(compileLineFilterRegex('')).toEqual({ regex: null, error: null });
    expect(compileLineFilterRegex('   \t ')).toEqual({ regex: null, error: null });
  });

  it('distinguishes syntax errors from unsafe patterns', () => {
    expect(compileLineFilterRegex('[unterminated')).toEqual({ regex: null, error: 'invalid' });
    expect(compileLineFilterRegex('(a+)+$')).toEqual({ regex: null, error: 'unsafe' });
    expect(compileLineFilterRegex('(a|aa)+$')).toEqual({ regex: null, error: 'unsafe' });
    expect(compileLineFilterRegex('a'.repeat(MAX_SAFE_REGEX_PATTERN_LENGTH + 1))).toEqual({
      regex: null,
      error: 'unsafe',
    });
  });

  it('compiles trimmed safe case-insensitive regex', () => {
    const compiled = compileLineFilterRegex('  ^ok:\\d+$  ');
    expect(compiled.error).toBeNull();
    expect(compiled.regex?.test('OK:123')).toBe(true);
  });
});
