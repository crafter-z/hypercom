// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { buildTerminalContextMenuItems, type TerminalContextMenuData } from './terminalContextMenu';
import type { ContextMenuItem } from '../shared/ContextMenu';

const clipboardWrite = vi.hoisted(() => vi.fn());
const notifyError = vi.hoisted(() => vi.fn());
vi.mock('../../utils/clipboard', () => ({ writeClipboardText: clipboardWrite }));
vi.mock('../../stores/useToastStore', () => ({ notifyError }));
vi.mock('../../services/tauri', () => ({ fileService: { pickTextFileAndWrite: vi.fn() } }));

const line = { timestamp: 1, direction: 'RX' as const, content: 'buffer line', isHex: false };
const menuData: TerminalContextMenuData = {
  portId: 'COM1',
  hasLines: true, hasVisibleRows: true, getLines: () => [line],
  selectedLines: [line], selection: null, timestampMode: 'perLine',
  connectedAt: null, timestampFormat: 'absolute',
  t: ((key: string) => key) as TFunction, onSelectAll: () => undefined,
};
function items(data: Partial<TerminalContextMenuData> = {}) {
  return buildTerminalContextMenuItems({ ...menuData, ...data }).filter((item): item is ContextMenuItem => 'label' in item);
}
beforeEach(() => {
  clipboardWrite.mockReset().mockResolvedValue(undefined);
  notifyError.mockReset();
});
afterEach(() => { document.body.replaceChildren(); window.getSelection()?.removeAllRanges(); });

describe('terminal selection copying', () => {
  it('defers full-buffer reads until Copy All is invoked', () => {
    const getLines = vi.fn(() => [line]);
    const menu = items({ getLines, selection: () => 'payload' });
    menu.find(item => item.label === 'terminalView.contextMenu.copy')!.onClick();
    expect(getLines).not.toHaveBeenCalled();
    menu.find(item => item.label === 'terminal.context.copyAll')!.onClick();
    expect(getLines).toHaveBeenCalledOnce();
  });

  it('uses the explicit snapshot for copy and conversions without re-reading later selections', () => {
    const menu = items({ selection: () => '41 42' });
    expect(menu.find(item => item.label === 'terminal.context.copyVisible')).toBeUndefined();
    menu.find(item => item.label === 'terminalView.contextMenu.hexToText')!.onClick();
    expect(clipboardWrite).toHaveBeenLastCalledWith('AB');
    menu.find(item => item.label === 'terminalView.contextMenu.copy')!.onClick();
    expect(clipboardWrite).toHaveBeenLastCalledWith('41 42');
  });

  it('disables selection-dependent actions when selection is empty and export actions when empty buffer', () => {
    const emptyMenu = items({ selection: null, hasLines: false, hasVisibleRows: false, selectedLines: [] });
    expect(emptyMenu.find(item => item.label === 'terminalView.contextMenu.copy')?.disabled).toBe(true);
    expect(emptyMenu.find(item => item.label === 'terminalView.contextMenu.copyAsHex')?.disabled).toBe(true);
    expect(emptyMenu.find(item => item.label === 'terminalView.contextMenu.hexToText')?.disabled).toBe(true);
    expect(emptyMenu.find(item => item.label === 'terminalView.contextMenu.exportTxt')?.disabled).toBe(true);
    expect(emptyMenu.find(item => item.label === 'terminalView.contextMenu.exportCsv')?.disabled).toBe(true);
  });

  it('rejects invalid HEX in hexToText with notifyError instead of writing empty string', () => {
    const menu = items({ selection: () => 'not-valid-hex' });
    menu.find(item => item.label === 'terminalView.contextMenu.hexToText')!.onClick();
    expect(clipboardWrite).not.toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalledWith('sendSection.hexInput.invalid');
  });

  it('includes Find and Clear actions when provided and omits Clear for read-only views', () => {
    const onFind = vi.fn();
    const onClear = vi.fn();
    const writable = items({ onFind, onClear });
    writable.find(item => item.label === 'terminalView.contextMenu.find')!.onClick();
    writable.find(item => item.label === 'terminalView.contextMenu.clear')!.onClick();
    expect(onFind).toHaveBeenCalledTimes(1);
    expect(onClear).toHaveBeenCalledTimes(1);

    const readOnly = items({ onFind });
    expect(readOnly.find(item => item.label === 'terminalView.contextMenu.find')).toBeDefined();
    expect(readOnly.find(item => item.label === 'terminalView.contextMenu.clear')).toBeUndefined();
  });

  it('reports rejected writes for every copy action without unhandled rejections', async () => {
    const failed = new Error('clipboard write failed');
    clipboardWrite.mockRejectedValue(failed);
    const menu = items({ selection: () => '41 42' });
    const labels = ['terminal.context.copySelectedLines', 'terminal.context.copyAll',
      'terminalView.contextMenu.copy', 'terminalView.contextMenu.copyAsHex', 'terminalView.contextMenu.hexToText'];
    for (const label of labels) menu.find(item => item.label === label)!.onClick();
    await Promise.resolve();
    expect(notifyError).toHaveBeenCalledTimes(labels.length);
    expect(notifyError).toHaveBeenLastCalledWith(failed);
  });
});
