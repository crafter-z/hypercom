/**
 * Terminal timestamp formatting helpers.
 *
 * Pure, DOM-free utilities so they can be unit-tested under vitest's
 * `environment: 'node'` config.
 */
import type { TerminalLine, TimestampFormat } from '../types';

/** Zero-pad a clock-like numeric field to two digits. */
export function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Shared group-axis label. Event-aligned times must not masquerade as 1970. */
export function formatTimelineTime(timeMs: number | null | undefined, relative = false): string {
  if (timeMs == null || !Number.isFinite(timeMs)) return '—';
  if (relative || Math.abs(timeMs) < 86_400_000) return `T${timeMs >= 0 ? '+' : ''}${(timeMs / 1000).toFixed(3)}s`;
  const date = new Date(timeMs);
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleString(undefined, { hour12: false }) + `.${String(((timeMs % 1000) + 1000) % 1000).padStart(3, '0')}`;
}

/** Format a single timestamp as HH:MM:SS.mmm. */
export function formatAbsoluteTimestamp(ts: number): string {
  if (!Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  const pad3 = (n: number) => String(n).padStart(3, '0');
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

/** Relative delta between two adjacent lines ('+0ms' without a predecessor). */
export function formatRelativeDelta(
  line: TerminalLine,
  prevLine: TerminalLine | undefined
): string {
  if (!Number.isFinite(line.timestamp) || (prevLine && !Number.isFinite(prevLine.timestamp))) return '—';
  if (!prevLine) return '+0ms';
  const delta = Math.max(0, line.timestamp - prevLine.timestamp);
  if (delta >= 1000) {
    return `+${(delta / 1000).toFixed(1)}s`;
  }
  return `+${delta}ms`;
}

/** Relative delta since the previous line of the same port. */
export function formatRelativeTimestamp(
  lines: TerminalLine[],
  index: number
): string {
  if (lines.length === 0) return '+0ms';
  return formatRelativeDelta(lines[index], index > 0 ? lines[index - 1] : undefined);
}

/** Elapsed time since the port connected (or the line timestamp if unknown). */
export function formatUptimeTimestamp(
  line: TerminalLine,
  connectedAt: number | null | undefined
): string {
  if (!Number.isFinite(line.timestamp) || (connectedAt != null && !Number.isFinite(connectedAt))) return '—';
  const start = connectedAt ?? line.timestamp;
  const elapsed = Math.max(0, line.timestamp - start);
  const h = Math.floor(elapsed / 3600000);
  const m = Math.floor((elapsed % 3600000) / 60000);
  const s = Math.floor((elapsed % 60000) / 1000);
  const ms = elapsed % 1000;
  const pad3 = (n: number) => String(n).padStart(3, '0');
  return `${h}:${pad2(m)}:${pad2(s)}.${pad3(ms)}`;
}

/** Format a terminal line according to the configured timestamp format. */
export function formatTerminalTimestamp(
  lines: TerminalLine[],
  index: number,
  connectedAt: number | null | undefined,
  format: TimestampFormat
): string {
  const line = lines[index];
  if (!line) return '';
  switch (format) {
    case 'relative':
      return formatRelativeTimestamp(lines, index);
    case 'uptime':
      return formatUptimeTimestamp(line, connectedAt);
    case 'absolute':
    default:
      return formatAbsoluteTimestamp(line.timestamp);
  }
}

/**
 * Adjacency-based variant of formatTerminalTimestamp: takes the line and its
 * DIRECT predecessor instead of the whole buffer + index, so memoized rows
 * can format timestamps without an O(n) array lookup. Relative mode shows the
 * delta from `prevLine` ('+0ms' when absent); uptime/absolute are identical
 * to formatTerminalTimestamp.
 */
export function formatTerminalTimestampAdj(
  line: TerminalLine,
  prevLine: TerminalLine | undefined,
  connectedAt: number | null | undefined,
  format: TimestampFormat
): string {
  switch (format) {
    case 'relative':
      return formatRelativeDelta(line, prevLine);
    case 'uptime':
      return formatUptimeTimestamp(line, connectedAt);
    case 'absolute':
    default:
      return formatAbsoluteTimestamp(line.timestamp);
  }
}

/** Per-round grouping predicate: same port, next line within `thresholdMs`. */
export function isSameRound(
  previous: TerminalLine,
  current: TerminalLine,
  thresholdMs = 50
): boolean {
  return Number.isFinite(previous.timestamp) && Number.isFinite(current.timestamp) && current.timestamp - previous.timestamp <= thresholdMs;
}
