import {
  createCsvTimestampState,
  normalizeReplayDirection,
  parseCsvTimestamp,
  type CsvTimestampState,
  type LogParseOptions,
  type ParsedLogLine,
} from '../logReplay';

type CsvParserState =
  | 'AT_FIELD_START'
  | 'IN_UNQUOTED_FIELD'
  | 'IN_QUOTED_FIELD'
  | 'AFTER_QUOTE_IN_QUOTED'
  | 'PENDING_CR';

export interface StreamingCsvOptions extends LogParseOptions {
  maxFieldChars?: number;
}

/**
 * Streaming RFC 4180 CSV parser tailored for HyperCom's `timestamp,direction,content` exports.
 * Preserves quoted cells, `""` escaped quotes, and embedded `\r\n`/`\n` across chunk boundaries.
 */
export class StreamingHyperComCsvParser {
  private state: CsvParserState = 'AT_FIELD_START';
  private currentField = '';
  private currentRow: string[] = [];
  private sawFirstChar = false;
  private rowIndex = 0;
  private readonly tsState: CsvTimestampState;
  private readonly maxFieldChars: number;

  constructor(private readonly options: StreamingCsvOptions = {}) {
    this.tsState = createCsvTimestampState(options);
    this.maxFieldChars = options.maxFieldChars ?? 256 * 1024;
  }

  private appendChar(ch: string): void {
    this.currentField += ch;
    if (this.currentField.length > this.maxFieldChars) {
      throw new Error('Replay line exceeds 256 Ki characters');
    }
  }

  private pushRow(out: ParsedLogLine[]): void {
    this.currentRow.push(this.currentField);
    this.currentField = '';
    const row = this.currentRow;
    this.currentRow = [];

    const currentIndex = this.rowIndex++;
    if (currentIndex === 0 && row.length >= 3) {
      const c0 = row[0].replace(/^\uFEFF/, '').trim().toLowerCase();
      const c1 = row[1].trim().toLowerCase();
      const c2 = row[2].trim().toLowerCase();
      if (c0 === 'timestamp' && c1 === 'direction' && c2 === 'content') {
        return;
      }
    }

    if (row.length === 1 && row[0] === '') {
      return;
    }

    const rawTime = row[0] ?? '';
    const rawDirection = row[1] ?? '';
    const content = row[2] ?? '';

    out.push({
      time: parseCsvTimestamp(rawTime, this.options, this.tsState),
      direction: normalizeReplayDirection(rawDirection),
      content,
    });
  }

  push(chunk: string): ParsedLogLine[] {
    const out: ParsedLogLine[] = [];
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (!this.sawFirstChar) {
        this.sawFirstChar = true;
        if (ch === '\uFEFF') continue;
      }

      if (this.state === 'PENDING_CR') {
        this.pushRow(out);
        this.state = 'AT_FIELD_START';
        if (ch === '\n') continue;
      }

      switch (this.state) {
        case 'AT_FIELD_START':
          if (ch === '"') {
            this.state = 'IN_QUOTED_FIELD';
          } else if (ch === ',') {
            this.currentRow.push('');
          } else if (ch === '\r') {
            this.state = 'PENDING_CR';
          } else if (ch === '\n') {
            this.pushRow(out);
          } else {
            this.appendChar(ch);
            this.state = 'IN_UNQUOTED_FIELD';
          }
          break;

        case 'IN_UNQUOTED_FIELD':
          if (ch === ',') {
            this.currentRow.push(this.currentField);
            this.currentField = '';
            this.state = 'AT_FIELD_START';
          } else if (ch === '\r') {
            this.state = 'PENDING_CR';
          } else if (ch === '\n') {
            this.pushRow(out);
            this.state = 'AT_FIELD_START';
          } else {
            this.appendChar(ch);
          }
          break;

        case 'IN_QUOTED_FIELD':
          if (ch === '"') {
            this.state = 'AFTER_QUOTE_IN_QUOTED';
          } else {
            this.appendChar(ch);
          }
          break;

        case 'AFTER_QUOTE_IN_QUOTED':
          if (ch === '"') {
            this.appendChar('"');
            this.state = 'IN_QUOTED_FIELD';
          } else if (ch === ',') {
            this.currentRow.push(this.currentField);
            this.currentField = '';
            this.state = 'AT_FIELD_START';
          } else if (ch === '\r') {
            this.state = 'PENDING_CR';
          } else if (ch === '\n') {
            this.pushRow(out);
            this.state = 'AT_FIELD_START';
          } else {
            this.appendChar(ch);
            this.state = 'IN_UNQUOTED_FIELD';
          }
          break;
      }
    }
    return out;
  }

  flush(): ParsedLogLine[] {
    const out: ParsedLogLine[] = [];
    if (
      this.state === 'PENDING_CR' ||
      this.state === 'IN_UNQUOTED_FIELD' ||
      this.state === 'IN_QUOTED_FIELD' ||
      this.state === 'AFTER_QUOTE_IN_QUOTED' ||
      this.currentRow.length > 0 ||
      this.currentField.length > 0
    ) {
      this.pushRow(out);
      this.state = 'AT_FIELD_START';
    }
    return out;
  }
}
