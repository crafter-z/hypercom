import type { Encoding, TerminalLine } from '../../types';
import type { TerminalSource } from '../terminal/TerminalSource';
import { bytesToSpacedHex } from '../hexFormat';
import { parseHexBytes } from '../hexUtils';
import { parseReplayRecord, type LogParseOptions, type ParsedLogLine } from '../logReplay';
import { hexInputError } from '../sendUtils';
import { StreamingHyperComCsvParser } from './csvReplay';

export const BINARY_ROW_BYTES = 16;

export const REPLAY_LIMITS = Object.freeze({ maxFiles: 16, fileBytes: 32 * 1024 * 1024, sessionBytes: 64 * 1024 * 1024, decodedBytes: 192 * 1024 * 1024, records: 500_000, lineChars: 256 * 1024, chunkRecords: 1000 });
export type ReplaySourceFormat = 'text' | 'hex' | 'binary' | 'csv';
export interface ReplayImportOptions extends LogParseOptions { format: ReplaySourceFormat; encoding: Encoding }
export interface ReplaySegment { id: string; firstSeq: number; lastSeq: number; startTimeMs: number | null; endTimeMs: number | null }
export interface ReplayBudget { records: number; decodedBytes: number }

export function formatBinaryReplayRow(offset: number, bytes: Uint8Array): string {
  const offsetHex = offset.toString(16).toUpperCase().padStart(8, '0');
  const hexPart = bytesToSpacedHex(bytes).padEnd(BINARY_ROW_BYTES * 3 - 1, ' ');
  let ascii = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
  }
  return `${offsetHex}: ${hexPart}  |${ascii}|`;
}

/** Immutable full history. No ring and no maxDisplayLines trimming. */
export class ReplayDocument implements TerminalSource {
  readonly firstSeq = 0;
  readonly version = 1;
  readonly segments: readonly ReplaySegment[];
  readonly knownTimeCount: number;
  readonly startTimeMs: number | null;
  readonly endTimeMs: number | null;
  private constructor(private readonly lines: readonly TerminalLine[], private readonly times: readonly (number | null)[], segments: ReplaySegment[]) {
    this.segments = segments;
    let start = Infinity, end = -Infinity, count = 0;
    for (const time of times) if (time !== null) { start = Math.min(start, time); end = Math.max(end, time); count++; }
    this.knownTimeCount = count; this.startTimeMs = count ? start : null; this.endTimeMs = count ? end : null;
  }
  get length(): number { return this.lines.length; }
  get lastSeq(): number { return this.lines.length - 1; }
  getBySeq(seq: number): TerminalLine | null { return Number.isInteger(seq) ? this.lines[seq] ?? null : null; }
  getTimeMs(seq: number): number | null { return this.times[seq] ?? null; }
  snapshot(fromSeq = this.firstSeq, toSeq = this.lastSeq): TerminalLine[] { return this.lines.slice(Math.max(0, fromSeq), Math.min(this.length, toSeq + 1)); }

  /** Parsing yields every bounded batch and checks cancellation before publishing. */
  static async fromChunks(chunks: AsyncIterable<string>, options: ReplayImportOptions, signal: AbortSignal, budget: ReplayBudget = { records: 0, decodedBytes: 0 }): Promise<ReplayDocument> {
    const lines: TerminalLine[] = [], times: Array<number | null> = [], segments: ReplaySegment[] = [];
    let previousTime: number | null = null, segment: ReplaySegment | undefined, batch = 0;
    const check = () => { if (signal.aborted) throw new DOMException('Import cancelled', 'AbortError'); };
    const pushRecord = async (parsed: ParsedLogLine) => {
      check();
      if (parsed.content.length > REPLAY_LIMITS.lineChars) throw new Error('Replay line exceeds 256 Ki characters');
      const seq = lines.length;
      if (!segment || (parsed.time !== null && previousTime !== null && parsed.time < previousTime)) {
        segment = { id: `segment-${segments.length}`, firstSeq: seq, lastSeq: seq, startTimeMs: parsed.time, endTimeMs: parsed.time };
        segments.push(segment);
      }
      segment.lastSeq = seq;
      if (parsed.time !== null) { if (segment.startTimeMs === null) segment.startTimeMs = parsed.time; segment.endTimeMs = parsed.time; previousTime = parsed.time; }
      let rawData: Uint8Array | undefined;
      if (options.format === 'hex') { if (hexInputError(parsed.content)) throw new Error(`Invalid HEX record ${seq + 1}`); rawData = new Uint8Array(parseHexBytes(parsed.content)); }
      budget.records++; budget.decodedBytes += parsed.content.length * 2 + (rawData?.length ?? 0) + 160;
      if (budget.records > REPLAY_LIMITS.records || budget.decodedBytes > REPLAY_LIMITS.decodedBytes) throw new Error('Replay exceeds 500,000 records or 192 MiB decoded memory budget; no records were imported');
      lines.push({
        timestamp: parsed.time ?? Number.NaN,
        direction: parsed.direction,
        content: options.format === 'text' || options.format === 'csv' ? parsed.content : undefined,
        rawData,
        isHex: options.format === 'hex',
      });
      times.push(parsed.time);
      if (++batch >= REPLAY_LIMITS.chunkRecords) { batch = 0; await new Promise<void>(resolve => setTimeout(resolve, 0)); check(); }
    };

    if (options.format === 'csv') {
      const parser = new StreamingHyperComCsvParser({
        timezoneOffsetMinutes: options.timezoneOffsetMinutes,
        anchorDateMs: options.anchorDateMs,
        maxFieldChars: REPLAY_LIMITS.lineChars,
      });
      for await (const chunk of chunks) {
        check();
        for (const parsed of parser.push(chunk)) {
          await pushRecord(parsed);
        }
      }
      for (const parsed of parser.flush()) {
        await pushRecord(parsed);
      }
      check();
      return new ReplayDocument(lines, times, segments);
    }

    let tail = '';
    const recordLine = async (text: string) => {
      if (text.length > REPLAY_LIMITS.lineChars) throw new Error('Replay line exceeds 256 Ki characters');
      await pushRecord(parseReplayRecord(text, options));
    };
    for await (const chunk of chunks) {
      check(); tail += chunk;
      let start = 0;
      for (let i = 0; i < tail.length; i++) {
        const char = tail[i];
        if (char !== '\n' && char !== '\r') continue;
        if (char === '\r' && i === tail.length - 1) break;
        await recordLine(tail.slice(start, i));
        if (char === '\r' && tail[i + 1] === '\n') i++;
        start = i + 1;
      }
      tail = tail.slice(start);
      if (tail.length > REPLAY_LIMITS.lineChars) throw new Error('Replay line exceeds 256 Ki characters');
    }
    if (tail.endsWith('\r')) { await recordLine(tail.slice(0, -1)); tail = ''; }
    if (tail) await recordLine(tail);
    check(); return new ReplayDocument(lines, times, segments);
  }

  /** Slice raw byte chunks sequentially into 16-byte rows without text decoding. */
  static async fromByteChunks(chunks: AsyncIterable<Uint8Array>, signal: AbortSignal, budget: ReplayBudget = { records: 0, decodedBytes: 0 }): Promise<ReplayDocument> {
    const lines: TerminalLine[] = [], times: Array<number | null> = [], segments: ReplaySegment[] = [];
    let remainder = new Uint8Array(0);
    let offset = 0;
    let batch = 0;
    const check = () => { if (signal.aborted) throw new DOMException('Import cancelled', 'AbortError'); };
    const emitRow = async (rowBytes: Uint8Array) => {
      check();
      const seq = lines.length;
      if (segments.length === 0) {
        segments.push({ id: 'segment-0', firstSeq: 0, lastSeq: 0, startTimeMs: null, endTimeMs: null });
      }
      segments[0].lastSeq = seq;
      const content = formatBinaryReplayRow(offset, rowBytes);
      offset += rowBytes.length;
      budget.records++;
      budget.decodedBytes += content.length * 2 + rowBytes.length + 160;
      if (budget.records > REPLAY_LIMITS.records || budget.decodedBytes > REPLAY_LIMITS.decodedBytes) {
        throw new Error('Replay exceeds 500,000 records or 192 MiB decoded memory budget; no records were imported');
      }
      lines.push({
        timestamp: Number.NaN,
        direction: 'RX',
        content,
        rawData: rowBytes,
        isHex: false,
      });
      times.push(null);
      if (++batch >= REPLAY_LIMITS.chunkRecords) {
        batch = 0;
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        check();
      }
    };

    for await (const chunk of chunks) {
      check();
      if (chunk.length === 0) continue;
      let pos = 0;
      if (remainder.length > 0) {
        if (remainder.length + chunk.length < BINARY_ROW_BYTES) {
          const combined = new Uint8Array(remainder.length + chunk.length);
          combined.set(remainder, 0);
          combined.set(chunk, remainder.length);
          remainder = combined;
          continue;
        }
        const need = BINARY_ROW_BYTES - remainder.length;
        const row = new Uint8Array(BINARY_ROW_BYTES);
        row.set(remainder, 0);
        row.set(chunk.subarray(0, need), remainder.length);
        remainder = new Uint8Array(0);
        pos = need;
        await emitRow(row);
      }
      while (pos + BINARY_ROW_BYTES <= chunk.length) {
        await emitRow(chunk.slice(pos, pos + BINARY_ROW_BYTES));
        pos += BINARY_ROW_BYTES;
      }
      if (pos < chunk.length) {
        remainder = chunk.slice(pos);
      }
    }

    if (remainder.length > 0) {
      await emitRow(remainder);
    }
    check();
    return new ReplayDocument(lines, times, segments);
  }
}
