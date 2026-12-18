/** Event time is nullable; legacy timestamps require a confirmed UTC offset. */
export type ReplayDirection = 'RX' | 'TX' | 'TOOL' | 'NOTE';
export interface ParsedLogLine { time: number | null; direction: ReplayDirection; content: string }
export interface LogParseOptions { timezoneOffsetMinutes?: number; anchorDateMs?: number }

const PREFIX = /^\[(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})?)\]\s?(.*)$/;
const TIME_OF_DAY_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;
const UPTIME_RE = /^(\d+):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;
const RELATIVE_DELTA_RE = /^\+(\d+(?:\.\d+)?)(ms|s)$/i;

export function normalizeReplayDirection(raw: string): ReplayDirection {
  const upper = raw.trim().toUpperCase();
  if (upper === 'TX' || upper === 'TOOL' || upper === 'NOTE' || upper === 'RX') {
    return upper;
  }
  return 'RX';
}

export function parseLogTimestamp(value: string, options: LogParseOptions = {}): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, frac, zone] = m;
  const [year, month, day, hour, minute, second] = [y, mo, d, h, mi, s].map(Number);
  const date = new Date(0); date.setUTCFullYear(year, month - 1, day); date.setUTCHours(hour, minute, second, Number((frac ?? '').padEnd(3, '0')));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
  let offset = options.timezoneOffsetMinutes;
  if (zone === 'Z') offset = 0;
  else if (zone) { const zh = Number(zone.slice(1, 3)), zm = Number(zone.slice(4, 6)); if (zh > 14 || zm > 59) return null; offset = (zh * 60 + zm) * (zone[0] === '+' ? 1 : -1); }
  if (offset === undefined || !Number.isInteger(offset) || Math.abs(offset) > 840) return null;
  return date.getTime() - offset * 60_000;
}

export interface CsvTimestampState {
  cumulativeRelativeMs: number;
  defaultAnchorDayMs: number;
}

export function createCsvTimestampState(options: LogParseOptions = {}): CsvTimestampState {
  const anchor = options.anchorDateMs;
  if (anchor !== undefined && Number.isFinite(anchor)) {
    const d = new Date(anchor);
    return {
      cumulativeRelativeMs: 0,
      defaultAnchorDayMs: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
    };
  }
  const now = new Date();
  return {
    cumulativeRelativeMs: 0,
    defaultAnchorDayMs: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  };
}

/**
 * Parse a timestamp cell from a HyperCom CSV export:
 * - `-` / `—` / empty -> null
 * - full ISO / log timestamp via `parseLogTimestamp` (or ISO with >3 frac digits & zone)
 * - `HH:MM:SS.mmm` anchored to UTC day / `anchorDateMs`
 * - relative `+Nms` / `+N.Ns` accumulated sequentially
 * - `h:mm:ss.mmm` uptime
 */
export function parseCsvTimestamp(
  value: string,
  options: LogParseOptions = {},
  state: CsvTimestampState = createCsvTimestampState(options),
): number | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '-' || trimmed === '—') return null;

  const full = parseLogTimestamp(trimmed, options);
  if (full !== null) return full;

  // Fallback for ISO-8601 timestamps with explicit zone and >3 fractional digits
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    const parsedIso = Date.parse(trimmed);
    if (Number.isFinite(parsedIso)) return parsedIso;
  }

  const relMatch = RELATIVE_DELTA_RE.exec(trimmed);
  if (relMatch) {
    const num = Number(relMatch[1]);
    if (!Number.isFinite(num)) return null;
    const deltaMs = relMatch[2].toLowerCase() === 'ms' ? Math.round(num) : Math.round(num * 1000);
    state.cumulativeRelativeMs += deltaMs;
    const base = options.anchorDateMs !== undefined && Number.isFinite(options.anchorDateMs)
      ? options.anchorDateMs
      : 0;
    return base + state.cumulativeRelativeMs;
  }

  const todMatch = TIME_OF_DAY_RE.exec(trimmed);
  if (todMatch) {
    const hour = Number(todMatch[1]);
    const minute = Number(todMatch[2]);
    const second = Number(todMatch[3]);
    const ms = Number((todMatch[4] ?? '').padEnd(3, '0'));
    if (hour <= 23 && minute <= 59 && second <= 59) {
      const offset = options.timezoneOffsetMinutes ?? 0;
      const validOffset = Number.isInteger(offset) && Math.abs(offset) <= 840 ? offset : 0;
      return state.defaultAnchorDayMs + ((hour * 3600 + minute * 60 + second) * 1000 + ms) - validOffset * 60_000;
    }
  }

  const uptimeMatch = UPTIME_RE.exec(trimmed);
  if (uptimeMatch) {
    const hour = Number(uptimeMatch[1]);
    const minute = Number(uptimeMatch[2]);
    const second = Number(uptimeMatch[3]);
    const ms = Number((uptimeMatch[4] ?? '').padEnd(3, '0'));
    if (minute <= 59 && second <= 59) {
      const base = options.anchorDateMs !== undefined && Number.isFinite(options.anchorDateMs)
        ? options.anchorDateMs
        : 0;
      return base + (hour * 3600 + minute * 60 + second) * 1000 + ms;
    }
  }

  return null;
}

export function parseReplayRecord(line: string, options: LogParseOptions = {}): ParsedLogLine {
  const prefix = PREFIX.exec(line), text = prefix ? prefix[2] : line, direction = /^(RX|TX|TOOL|NOTE) (.*)$/.exec(text);
  return { time: prefix ? parseLogTimestamp(prefix[1], options) : null, direction: direction ? direction[1] as ReplayDirection : 'RX', content: direction ? direction[2] : text };
}
export function parseLogLine(line: string, options: LogParseOptions = {}): ParsedLogLine | null {
  const prefix = PREFIX.exec(line); if (!prefix || !/^(RX|TX|TOOL|NOTE) /.test(prefix[2])) return null;
  const parsed = parseReplayRecord(line, options); return parsed.time === null ? null : parsed;
}
export function parseLogContent(content: string, options: LogParseOptions = {}): ParsedLogLine[] {
  const lines = content.split(/\r\n|\n|\r/); if (lines[lines.length - 1] === '') lines.pop(); return lines.map(line => parseReplayRecord(line, options));
}
