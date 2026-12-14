// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TerminalView from './TerminalView';
import { TerminalViewportManager } from '../../utils/terminal/viewportManager';
import { resetStoresForTests } from '../../stores/resetStores';
import type { ContextMenuEntry } from '../shared/ContextMenu';

const writeClipboard = vi.hoisted(() => vi.fn());
const notifyError = vi.hoisted(() => vi.fn());
vi.mock('../../utils/clipboard', () => ({ writeClipboardText: writeClipboard }));
vi.mock('../../stores/useToastStore', async importOriginal => ({
  ...await importOriginal<typeof import('../../stores/useToastStore')>(), notifyError,
}));
vi.mock('../../hooks', () => ({ useSerialConnection: () => ({ toggleConnection: vi.fn() }) }));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../utils/pluginViewRuntime', () => ({
  getAvailablePluginViews: () => [], getTabViewPreference: () => null, selectSerialPluginView: vi.fn(),
}));
vi.mock('../shared/ContextMenu', () => ({
  default: ({ items, onClose }: { items: ContextMenuEntry[]; onClose: () => void }) => (
    <div role="menu">{items.map((item, index) => 'label' in item ? (
      <button key={index} disabled={item.disabled} onClick={() => { item.onClick(); onClose(); }}>{item.label}</button>
    ) : null)}</div>
  ),
}));

let root: Root;
let host: HTMLDivElement;
let manager: TerminalViewportManager;
let frames: Map<number, FrameRequestCallback>;
let frameId = 0;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  frames = new Map();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(180);
  resetStoresForTests();
  writeClipboard.mockReset().mockResolvedValue(undefined);
  notifyError.mockReset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  manager = new TerminalViewportManager('copy', { maxLines: 1000 });
});
afterEach(async () => {
  await act(async () => root.unmount());
  manager.dispose();
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function mount(displayFormat: 'string' | 'hex' = 'string') {
  manager.appendLines(['alpha', 'beta', 'gamma'].map(content => ({
    timestamp: 1, direction: 'RX' as const, isHex: false, rawData: new TextEncoder().encode(content),
  })));
  await act(async () => root.render(<TerminalView manager={manager} sourceId="copy" timelineEnabled={false}
    terminalConfig={{ showTimestamp: false, displayFormat }} />));
  await flushFrames();
  return host.querySelector<HTMLDivElement>('.terminal-view')!;
}
async function flushFrames() {
  await act(async () => {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach(callback => callback(0));
  });
}
function select(target: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(target);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
}
async function copy(target: HTMLElement) {
  const event = new Event('copy', { bubbles: true, cancelable: true });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}
async function openMenu(target: HTMLElement) {
  await act(async () => { target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
}
async function activate(label: string) {
  const button = [...host.querySelectorAll('button')].find(item => item.textContent === label)!;
  button.focus();
  window.getSelection()?.removeAllRanges(); // real menu focus can replace the document selection
  await act(async () => button.click());
}

describe('TerminalView copy entry parity', () => {
  it('uses the same parked-row text and boundaries for keyboard and menu copy', async () => {
    const output = await mount();
    output.querySelectorAll<HTMLElement>('.terminal-line')[1].style.display = 'none';
    select(output);
    expect((await copy(output)).defaultPrevented).toBe(true);
    expect(writeClipboard).toHaveBeenLastCalledWith('alpha\nbeta\ngamma');
    await openMenu(output);
    await activate('terminalView.contextMenu.copy');
    expect(writeClipboard).toHaveBeenCalledTimes(2);
    expect(writeClipboard).toHaveBeenLastCalledWith('alpha\nbeta\ngamma');
  });

  it.each(['string', 'hex'] as const)('copies selected rendered content in %s mode, not a second buffer formatter', async format => {
    const output = await mount(format);
    const content = output.querySelector<HTMLElement>('.terminal-content')!;
    const expected = format === 'hex' ? '61 6C 70 68 61' : 'alpha';
    select(content);
    await copy(output);
    expect(writeClipboard).toHaveBeenLastCalledWith(expected);
    await openMenu(content);
    await activate('terminalView.contextMenu.copy');
    expect(writeClipboard).toHaveBeenCalledTimes(2);
    expect(writeClipboard).toHaveBeenLastCalledWith(expected);
  });

  it('does not copy another view selection through either entry', async () => {
    const output = await mount();
    const other = document.createElement('div');
    other.textContent = 'another view';
    document.body.append(other);
    select(other);
    expect((await copy(output)).defaultPrevented).toBe(false);
    await openMenu(output);
    await activate('terminalView.contextMenu.copy');
    expect(writeClipboard).not.toHaveBeenCalled();
  });

  it('reports keyboard-copy rejection just like the context-menu actions', async () => {
    const output = await mount();
    const failed = new Error('clipboard failed');
    writeClipboard.mockRejectedValue(failed);
    select(output.querySelector<HTMLElement>('.terminal-content')!);
    await copy(output);
    expect(notifyError).toHaveBeenCalledExactlyOnceWith(failed);
  });

  async function press(output: HTMLElement, key: string) {
    const event = new KeyboardEvent('keydown', { key, ctrlKey: key !== 'Escape', bubbles: true, cancelable: true });
    await act(async () => { output.dispatchEvent(event); });
    return event;
  }

  it('selects filtered, paused offscreen rows but not records after the pause boundary', async () => {
    const output = await mount();
    const lines = Array.from({ length: 75 }, (_, i) => ({
      content: 'filtered-' + i, timestamp: i, direction: i % 2 ? 'TX' as const : 'RX' as const, isHex: false,
    }));
    manager.replaceAll(lines);
    manager.setFilter('RX', '');
    manager.setPaused(true);
    manager.appendLine({ ...lines[0], content: 'after pause' });
    await flushFrames();
    expect(output.querySelectorAll('.terminal-line').length).toBeLessThan(38);
    expect((await press(output, 'a')).defaultPrevented).toBe(true);
    expect((await press(output, 'c')).defaultPrevented).toBe(true);
    expect(writeClipboard).toHaveBeenCalledExactlyOnceWith(lines.filter(line => line.direction === 'RX').map(line => line.content).join('\n'));
    await press(output, 'Escape');
    expect((await press(output, 'c')).defaultPrevented).toBe(false);
  });

  it('copies a shift range from either entry and does not reuse it after source replacement', async () => {
    const output = await mount('hex');
    const contents = output.querySelectorAll<HTMLElement>('.terminal-content');
    await act(async () => contents[2].click());
    await act(async () => { contents[0].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })); });
    await flushFrames();
    expect(output.querySelectorAll('.terminal-line.selected')).toHaveLength(3);
    await press(output, 'c');
    const hex = '61 6C 70 68 61\n62 65 74 61\n67 61 6D 6D 61';
    expect(writeClipboard).toHaveBeenLastCalledWith(hex);
    await openMenu(contents[0]);
    await activate('terminalView.contextMenu.copy');
    expect(writeClipboard).toHaveBeenLastCalledWith(hex);
    manager.replaceAll([{ content: 'replacement', direction: 'RX', timestamp: 1, isHex: false }]);
    await flushFrames();
    expect(output.querySelector('.terminal-line.selected')).toBeNull();
    expect((await press(output, 'c')).defaultPrevented).toBe(false);
  });

});
