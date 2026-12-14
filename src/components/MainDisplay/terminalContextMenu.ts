/**
 * Terminal right-click actions. Selection is captured by the owning view.
 *
 * Builds the ContextMenuEntry[] for TerminalView: clipboard actions for the
 * resolved selection range, HEX <-> text conversions of the browser
 * selection, and TXT/CSV exports written to real files via the save()
 * host-owned save dialog + Rust `pick_text_file_and_write`.
 *
 * Receives exactly the data + callbacks it needs as arguments so it stays
 * unit-testable and free of component coupling.
 */
import type { TFunction } from 'i18next';
import { fileService } from '../../services/tauri';
import { hexToString, isValidHexInput, stringToHex } from '../../utils/hexUtils';
import { formatTerminalTimestamp, isSameRound, pad2 } from '../../utils/timeFormat';
import { formatLineForCopy } from '../../utils/terminalSearch';
import { getLineText } from '../../utils/lineText';
import { notifyError } from '../../stores/useToastStore';
import { writeClipboardText } from '../../utils/clipboard';
import type { ContextMenuEntry } from '../shared/ContextMenu';
import type { Encoding, TerminalLine, TimestampFormat } from '../../types';

/** File-name timestamp: YYYYMMDD-HHmmss (matches the export defaultPath). */
function exportTimestamp(): string {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

export interface TerminalContextMenuData {
  portId: string;
  hasLines: boolean;
  hasVisibleRows: boolean;
  /** A full history snapshot is only needed on copy-all/export. */
  getLines: () => TerminalLine[];
  selectedLines: TerminalLine[];
  /** Reads the menu-open snapshot, never the live document selection. */
  selection: (() => string) | null;
  timestampMode: 'perLine' | 'perRound';
  connectedAt: number | null;
  timestampFormat: TimestampFormat;
  /** Current encoding — lazily decodes RX lines without `content` (issue #14). */
  encoding?: Encoding | string;
  t: TFunction;
  onSelectAll: () => void;
  /** Opens/focuses local terminal search (Ctrl+F). */
  onFind?: () => void;
  /** Clears writable terminal buffer (Ctrl+L). Omitted for read-only views. */
  onClear?: () => void;
}

export function buildTerminalContextMenuItems(
  data: TerminalContextMenuData
): ContextMenuEntry[] {
  const {
    portId, hasLines, hasVisibleRows, getLines, selectedLines, selection, timestampMode,
    connectedAt, timestampFormat, encoding, t, onSelectAll, onFind, onClear,
  } = data;
  const copy = (text: string) => { if (text) void writeClipboardText(text).catch(notifyError); };
  const copyLines = (lines: TerminalLine[]) => copy(lines.map(line => formatLineForCopy(line, encoding)).join('\n'));

  const exportLines = async (ext: 'txt' | 'csv') => {
    const lines = getLines();
    if (!lines.length) return;
    const lineTimestamp = (idx: number): string =>
      timestampMode === 'perRound' && idx > 0 && isSameRound(lines[idx - 1], lines[idx])
        ? '-' : formatTerminalTimestamp(lines, idx, connectedAt, timestampFormat);
    const enc = encoding ?? 'UTF-8';
    const body = ext === 'txt'
      ? lines.map((l, idx) => `[${lineTimestamp(idx)}] ${l.direction} ${getLineText(l, enc)}`).join('\n')
      : 'timestamp,direction,content\n' + lines.map((l, idx) =>
          `"${lineTimestamp(idx)}","${l.direction}","${getLineText(l, enc).replace(/"/g, '""')}"`
        ).join('\n');
    try {
      const saved = await fileService.pickTextFileAndWrite(body, {
        title: t(ext === 'txt' ? 'terminalView.saveDialog.title.txt' : 'terminalView.saveDialog.title.csv'),
        defaultFileName: `${portId}-${exportTimestamp()}.${ext}`,
        filters: ext === 'txt'
          ? [{ name: t('terminalView.saveDialog.filterName'), extensions: ['txt'] }]
          : [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (saved === null) return;
    } catch (err) {
      console.error(`Failed to export ${ext.toUpperCase()}:`, err);
      notifyError(err);
    }
  };

  const entries: ContextMenuEntry[] = [
    { label: t('terminalView.contextMenu.copy'), onClick: () => copy(selection?.() ?? ''), disabled: !selection },
    { label: t('terminal.context.copySelectedLines'), onClick: () => copyLines(selectedLines), disabled: !selectedLines.length },
    { label: t('terminal.context.copyAll'), onClick: () => copyLines(getLines()), disabled: !hasLines },
    { type: 'separator' },
    { label: t('terminalView.contextMenu.selectAll'), onClick: onSelectAll, disabled: !hasVisibleRows },
    ...(onFind ? [{ label: t('terminalView.contextMenu.find'), onClick: onFind }] : []),
    { type: 'separator' },
    {
      label: t('terminalView.contextMenu.copyAsHex'),
      disabled: !selection,
      onClick: () => {
        const text = selection?.() ?? '';
        if (text) copy(stringToHex(text));
      },
    },
    {
      label: t('terminalView.contextMenu.hexToText'),
      disabled: !selection,
      onClick: () => {
        const text = selection?.() ?? '';
        if (!text) return;
        if (!text.trim() || !isValidHexInput(text)) {
          notifyError(t('sendSection.hexInput.invalid'));
          return;
        }
        copy(hexToString(text));
      },
    },
    { type: 'separator' },
    { label: t('terminalView.contextMenu.exportTxt'), onClick: () => { void exportLines('txt'); }, disabled: !hasLines },
    { label: t('terminalView.contextMenu.exportCsv'), onClick: () => { void exportLines('csv'); }, disabled: !hasLines },
  ];

  if (onClear) {
    entries.push(
      { type: 'separator' },
      { label: t('terminalView.contextMenu.clear'), onClick: onClear, disabled: !hasLines, danger: true },
    );
  }

  return entries;
}
