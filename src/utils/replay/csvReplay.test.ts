import { describe, expect, it } from 'vitest';
import { StreamingHyperComCsvParser } from './csvReplay';

function feedInChunks(csv: string, chunkSize: number, options?: ConstructorParameters<typeof StreamingHyperComCsvParser>[0]) {
  const parser = new StreamingHyperComCsvParser(options);
  const rows = [];
  for (let i = 0; i < csv.length; i += chunkSize) {
    rows.push(...parser.push(csv.slice(i, i + chunkSize)));
  }
  rows.push(...parser.flush());
  return rows;
}

describe('StreamingHyperComCsvParser', () => {
  it('skips UTF-8 BOM and case-insensitive header row, and maps RX/TX/TOOL/NOTE', () => {
    const csv = [
      '\uFEFFTImEsTaMp,Direction,CONTENT',
      '"10:00:00.000","RX","hello"',
      '"10:00:00.500","TX","AT+RST"',
      '"10:00:01.000","TOOL","done"',
      '"-","NOTE","annotation"',
      '"-","UNKNOWN","fallback"',
    ].join('\n');

    const rows = feedInChunks(csv, 5, { timezoneOffsetMinutes: 0, anchorDateMs: Date.UTC(2026, 0, 2) });
    expect(rows).toEqual([
      { time: Date.UTC(2026, 0, 2, 10, 0, 0, 0), direction: 'RX', content: 'hello' },
      { time: Date.UTC(2026, 0, 2, 10, 0, 0, 500), direction: 'TX', content: 'AT+RST' },
      { time: Date.UTC(2026, 0, 2, 10, 0, 1, 0), direction: 'TOOL', content: 'done' },
      { time: null, direction: 'NOTE', content: 'annotation' },
      { time: null, direction: 'RX', content: 'fallback' },
    ]);
  });

  it('handles escaped "" quotes and embedded CRLF/LF inside quoted cells across 1-char and 3-char chunk splits', () => {
    const csv =
      'timestamp,direction,content\r\n' +
      '"+0ms","RX","line1\nline2 ""quoted""\r\nline3"\r\n' +
      '"+250ms","TX","""only"" ""quotes"""\r\n' +
      '"+1.5s","NOTE","tail without newline"';

    for (const chunkSize of [1, 2, 3, 7]) {
      const rows = feedInChunks(csv, chunkSize, { timezoneOffsetMinutes: 0 });
      expect(rows).toEqual([
        { time: 0, direction: 'RX', content: 'line1\nline2 "quoted"\r\nline3' },
        { time: 250, direction: 'TX', content: '"only" "quotes"' },
        { time: 1750, direction: 'NOTE', content: 'tail without newline' },
      ]);
    }
  });

  it('handles trailing CRLF without emitting an extra blank record', () => {
    const csv = 'timestamp,direction,content\r\n"0:00:01.000","RX","ok"\r\n';
    const rows = feedInChunks(csv, 4, { timezoneOffsetMinutes: 0 });
    expect(rows).toEqual([{ time: 1000, direction: 'RX', content: 'ok' }]);
  });
});
