import { describe, expect, it } from 'vitest';
import {
  createCsvTimestampState,
  normalizeReplayDirection,
  parseCsvTimestamp,
  parseLogContent,
  parseLogLine,
  parseLogTimestamp,
  parseReplayRecord,
} from './logReplay';

const utc = { timezoneOffsetMinutes: 0 };

describe('replay timestamp semantics', () => {
  it('does not guess timezone for a legacy log', () => {
    expect(parseLogTimestamp('2026-07-21 22:30:15.123')).toBeNull();
    expect(parseLogContent('[2026-07-21 22:30:15.123] RX hello')[0]).toEqual({ time: null, direction: 'RX', content: 'hello' });
  });
  it('uses confirmed recording offset, not the current machine timezone', () => {
    expect(parseLogLine('[2026-07-21 22:30:15.123] RX hello', { timezoneOffsetMinutes: 480 })).toEqual({ time: Date.parse('2026-07-21T14:30:15.123Z'), direction: 'RX', content: 'hello' });
    expect(parseLogLine('[2026-07-21 22:30:15] TX AT', utc)?.direction).toBe('TX');
  });
  it('honors explicit timezone and crosses midnight correctly', () => {
    const lines = parseLogContent('[2026-10-30 23:59:59.999+08:00] RX a\n[2026-10-31 00:00:00.001+08:00] TX b');
    expect(lines[1].time! - lines[0].time!).toBe(2);
    expect(parseLogTimestamp('2026-10-30 12:00:00Z', { timezoneOffsetMinutes: 480 })).toBe(Date.parse('2026-10-30T12:00:00Z'));
  });
  it.each(['2026-02-30 12:00:00', '2026-01-01 25:00:00', '2026-13-01 12:00:00', '2026-01-01 00:60:00', '2026-01-01 00:00:00+15:00'])('rejects invalid calendar/time %s', value => expect(parseLogTimestamp(value, utc)).toBeNull());
  it('preserves unknown rows, interior blank rows and original record order', () => {
    const lines = parseLogContent('RX a\n\nplain\r\nTX b\r\n');
    expect(lines).toEqual([{ time: null, direction: 'RX', content: 'a' }, { time: null, direction: 'RX', content: '' }, { time: null, direction: 'RX', content: 'plain' }, { time: null, direction: 'TX', content: 'b' }]);
    expect(parseLogContent('')).toEqual([]);
  });
  it('keeps duplicate timestamps, rollback, HEX and empty content verbatim', () => {
    const lines = parseLogContent('[2026-01-01 00:00:02Z] RX 48 65\n[2026-01-01 00:00:02Z] TX \n[2026-01-01 00:00:01Z] RX old');
    expect(lines.map(line => line.content)).toEqual(['48 65', '', 'old']);
    expect(lines[2].time!).toBeLessThan(lines[0].time!);
    expect(parseLogLine('garbage', utc)).toBeNull();
    expect(parseLogLine('[2026-01-01 00:00:00Z] XX nope')).toBeNull();
  });

  it('supports TOOL and NOTE directions in text logs and normalizeReplayDirection', () => {
    expect(parseReplayRecord('[2026-01-01 00:00:00Z] TOOL Flashing...', utc)).toEqual({
      time: Date.parse('2026-01-01T00:00:00Z'),
      direction: 'TOOL',
      content: 'Flashing...',
    });
    expect(parseReplayRecord('[2026-01-01 00:00:01Z] NOTE Plugin marker', utc)).toEqual({
      time: Date.parse('2026-01-01T00:00:01Z'),
      direction: 'NOTE',
      content: 'Plugin marker',
    });
    expect(normalizeReplayDirection('tool')).toBe('TOOL');
    expect(normalizeReplayDirection(' note ')).toBe('NOTE');
    expect(normalizeReplayDirection('unknown')).toBe('RX');
  });

  it('parses CSV timestamp formats (ISO, HH:MM:SS.mmm, +Nms/+N.Ns, h:mm:ss.mmm, -)', () => {
    const anchorDateMs = Date.UTC(2026, 4, 10);
    const opts = { timezoneOffsetMinutes: 480, anchorDateMs };
    const state = createCsvTimestampState(opts);

    expect(parseCsvTimestamp('-', opts, state)).toBeNull();
    expect(parseCsvTimestamp('—', opts, state)).toBeNull();
    expect(parseCsvTimestamp('2026-01-01T00:00:05.250Z', opts, state)).toBe(Date.parse('2026-01-01T00:00:05.250Z'));
    expect(parseCsvTimestamp('08:00:01.500', opts, state)).toBe(Date.UTC(2026, 4, 10, 0, 0, 1, 500));

    const relState = createCsvTimestampState({ timezoneOffsetMinutes: 0 });
    expect(parseCsvTimestamp('+0ms', { timezoneOffsetMinutes: 0 }, relState)).toBe(0);
    expect(parseCsvTimestamp('+250ms', { timezoneOffsetMinutes: 0 }, relState)).toBe(250);
    expect(parseCsvTimestamp('+1.5s', { timezoneOffsetMinutes: 0 }, relState)).toBe(1750);

    expect(parseCsvTimestamp('0:01:02.345', { timezoneOffsetMinutes: 0 })).toBe(62_345);
    expect(parseCsvTimestamp('25:00:00.001', { timezoneOffsetMinutes: 0 })).toBe(25 * 3_600_000 + 1);
  });
});
