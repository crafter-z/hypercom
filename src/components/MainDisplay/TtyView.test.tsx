// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../stores/useAppStore';
import { resetStoresForTests } from '../../stores/resetStores';
import type { ContextMenuEntry } from '../shared/ContextMenu';

const mocks = vi.hoisted(() => ({
  toggleConnection: vi.fn(async () => {}),
  writeClipboardText: vi.fn(async () => {}),
  readText: vi.fn(async () => 'pasted-cmd'),
  notifyError: vi.fn(),
  ttyAttach: vi.fn(),
  ttyDetach: vi.fn(),
  ttySend: vi.fn(),
  ttyResize: vi.fn(),
  ttyClear: vi.fn(),
  scheduleQuickPreferenceSave: vi.fn((patch: Record<string, unknown>) => {
    useAppStore.getState().setConfig(patch);
  }),
  flushAndReset: vi.fn(),
  clearTerminal: vi.fn(),
  fitFn: vi.fn(),
  bufferLines: [] as string[],
  termInstances: [] as Array<{
    options: Record<string, unknown>;
    cols: number;
    rows: number;
    open: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
    paste: ReturnType<typeof vi.fn>;
    select: ReturnType<typeof vi.fn>;
    scrollToLine: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    getSelection: ReturnType<typeof vi.fn>;
    hasSelection: ReturnType<typeof vi.fn>;
    loadAddon: ReturnType<typeof vi.fn>;
    onData: ReturnType<typeof vi.fn>;
    onResize: ReturnType<typeof vi.fn>;
    attachCustomKeyEventHandler: ReturnType<typeof vi.fn>;
    customKeyHandler?: (e: KeyboardEvent) => boolean;
    onDataHandler?: (data: string) => void;
  }>,
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown>;
    cols = 80;
    rows = 24;
    open = vi.fn();
    dispose = vi.fn();
    clear = vi.fn();
    paste = vi.fn();
    select = vi.fn();
    scrollToLine = vi.fn();
    focus = vi.fn();
    getSelection = vi.fn(() => 'selected-tty');
    hasSelection = vi.fn(() => true);
    loadAddon = vi.fn();
    onDataHandler?: (data: string) => void;
    onData = vi.fn((fn: (data: string) => void) => {
      this.onDataHandler = fn;
      return { dispose: vi.fn() };
    });
    onResize = vi.fn(() => ({ dispose: vi.fn() }));
    customKeyHandler?: (e: KeyboardEvent) => boolean;
    attachCustomKeyEventHandler = vi.fn((fn: (e: KeyboardEvent) => boolean) => {
      this.customKeyHandler = fn;
    });
    buffer = {
      active: {
        get length() {
          return mocks.bufferLines.length;
        },
        getLine: (y: number) => {
          const text = mocks.bufferLines[y];
          if (text === undefined) return undefined;
          return {
            translateToString: (trimRight?: boolean) => (trimRight ? text.replace(/\s+$/, '') : text),
          };
        },
      },
    };
    constructor(opts: Record<string, unknown>) {
      this.options = { ...opts };
      mocks.termInstances.push(this);
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = mocks.fitFn;
  },
}));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ readText: mocks.readText }));
vi.mock('../../utils/clipboard', () => ({ writeClipboardText: mocks.writeClipboardText }));
vi.mock('../../stores/useToastStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/useToastStore')>(),
  notifyError: mocks.notifyError,
}));
vi.mock('../../hooks', () => ({ useSerialConnection: () => ({ toggleConnection: mocks.toggleConnection }) }));
vi.mock('../../hooks/useConfigPersistence', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../hooks/useConfigPersistence')>(),
  scheduleQuickPreferenceSave: mocks.scheduleQuickPreferenceSave,
}));
vi.mock('../../utils/ttyService', () => ({
  ttyService: {
    attach: mocks.ttyAttach,
    detach: mocks.ttyDetach,
    send: mocks.ttySend,
    resize: mocks.ttyResize,
    clear: mocks.ttyClear,
  },
}));
vi.mock('../../utils/rxPipeline', () => ({
  getRxPipeline: () => ({ flushAndReset: mocks.flushAndReset }),
}));
vi.mock('../../utils/terminal/viewportManager', () => ({
  clearTerminal: mocks.clearTerminal,
}));
vi.mock('../../utils/flowRuntime', () => ({
  isFlowRunning: () => false,
  useFlowStatus: () => null,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../shared/ContextMenu', () => ({
  default: ({ items, onClose }: { items: ContextMenuEntry[]; onClose: () => void }) => (
    <div role="menu">
      {items.map((item, idx) =>
        'label' in item ? (
          <button key={idx} disabled={item.disabled} onClick={() => { item.onClick(); onClose(); }}>
            {item.label}
          </button>
        ) : null,
      )}
    </div>
  ),
}));
vi.mock('../shared/ConfirmDialog', () => ({
  default: ({ open, onConfirm, onCancel }: { open: boolean; onConfirm: () => void; onCancel: () => void }) =>
    open ? (
      <div role="dialog" data-testid="switch-trx-dialog">
        <button type="button" onClick={onConfirm}>confirm-switch</button>
        <button type="button" onClick={onCancel}>cancel-switch</button>
      </div>
    ) : null,
}));

const { default: TtyView } = await import('./TtyView');

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320);
  resetStoresForTests();
  mocks.bufferLines = [];
  mocks.termInstances.length = 0;
  mocks.toggleConnection.mockClear();
  mocks.writeClipboardText.mockClear();
  mocks.readText.mockClear();
  mocks.notifyError.mockClear();
  mocks.ttySend.mockClear();
  mocks.ttyClear.mockClear();
  mocks.scheduleQuickPreferenceSave.mockClear();
  mocks.fitFn.mockClear();
  mocks.flushAndReset.mockClear();
  mocks.clearTerminal.mockClear();
  useAppStore.setState({
    ports: [{ id: 'COM3', name: 'COM3', status: 'disconnected', type: 'real', isHidden: false, mode: 'tty' }],
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('TtyView UX controls and shortcuts', () => {
  it('shows disconnected hint, suppresses cursorBlink while disconnected, and enables it on connect', async () => {
    await act(async () => root.render(<TtyView portId="COM3" />));
    const term = mocks.termInstances[0];
    expect(term.options.cursorBlink).toBe(false);
    expect(host.querySelector('.tty-disconnected-hint')).not.toBeNull();
    const connectBtn = host.querySelector<HTMLButtonElement>('.tty-connect-btn')!;
    await act(async () => connectBtn.click());
    expect(mocks.toggleConnection).toHaveBeenCalledWith('COM3');

    await act(async () => {
      useAppStore.getState().updatePort('COM3', { status: 'connected' });
    });
    expect(term.options.cursorBlink).toBe(true);
    expect(host.querySelector('.tty-disconnected-hint')).toBeNull();
  });

  it('copies the selection captured at TTY menu open even if xterm changes it', async () => {
    await act(async () => root.render(<TtyView portId="COM3" />));
    const term = mocks.termInstances[0];
    const ttyContainer = host.querySelector('.tty-container')!;
    await act(async () => { ttyContainer.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    term.getSelection.mockReturnValue('changed');
    const copy = [...host.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find(button => button.textContent === 'contextMenu.copy')!;
    await act(async () => copy.click());
    expect(mocks.writeClipboardText).toHaveBeenCalledWith('selected-tty');
    const sigint = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });
    expect(term.customKeyHandler?.(sigint)).toBe(true);
    expect(sigint.defaultPrevented).toBe(false);
  });

  it('supports right-click context menu, Ctrl+Shift+C/V, Ctrl+Wheel zoom with refit, and Switch to TRX confirmation', async () => {
    useAppStore.getState().updatePort('COM3', { status: 'connected' });
    await act(async () => root.render(<TtyView portId="COM3" />));
    const term = mocks.termInstances[0];

    // Ctrl+Shift+C copies selection, Ctrl+Shift+V pastes clipboard
    const copyEvt = new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, shiftKey: true, cancelable: true });
    expect(term.customKeyHandler?.(copyEvt)).toBe(false);
    expect(mocks.writeClipboardText).toHaveBeenCalledWith('selected-tty');

    const pasteEvt = new KeyboardEvent('keydown', { key: 'V', ctrlKey: true, shiftKey: true, cancelable: true });
    await act(async () => {
      expect(term.customKeyHandler?.(pasteEvt)).toBe(false);
      await Promise.resolve();
    });
    expect(term.paste).toHaveBeenCalledWith('pasted-cmd');

    // Right-click menu offers Copy, Paste, Clear
    const ttyContainer = host.querySelector<HTMLDivElement>('.tty-container')!;
    await act(async () => { ttyContainer.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    const clearItem = [...host.querySelectorAll('[role="menu"] button')].find(b => b.textContent === 'sendSection.clearButton') as HTMLButtonElement;
    expect(clearItem).toBeTruthy();
    await act(async () => clearItem.click());
    expect(mocks.ttyClear).toHaveBeenCalledWith('COM3');
    expect(term.clear).toHaveBeenCalled();

    // Native non-passive Ctrl+Wheel updates font size via scheduleQuickPreferenceSave and re-fits xterm
    mocks.fitFn.mockClear();
    const beforeSize = useAppStore.getState().config.terminalFontSize;
    const wheelEvt = new WheelEvent('wheel', { ctrlKey: true, deltaY: -100, bubbles: true, cancelable: true });
    await act(async () => { host.querySelector('.tty-view')!.dispatchEvent(wheelEvt); });
    expect(wheelEvt.defaultPrevented).toBe(true);
    expect(mocks.scheduleQuickPreferenceSave).toHaveBeenCalledWith({ terminalFontSize: beforeSize + 1 });
    expect(useAppStore.getState().config.terminalFontSize).toBe(beforeSize + 1);
    expect(mocks.fitFn).toHaveBeenCalled();

    // Switch to TRX prompts ConfirmDialog and switches mode cleanly
    await act(async () => { host.querySelector<HTMLButtonElement>('.tty-switch-trx-btn')!.click(); });
    expect(host.querySelector('[data-testid="switch-trx-dialog"]')).not.toBeNull();
    await act(async () => {
      ([...host.querySelectorAll('button')].find(b => b.textContent === 'confirm-switch') as HTMLButtonElement).click();
    });
    expect(useAppStore.getState().ports.find(p => p.id === 'COM3')?.mode).toBe('trx');
    expect(mocks.flushAndReset).toHaveBeenCalledWith('COM3');
    expect(mocks.clearTerminal).toHaveBeenCalledWith('COM3');
  });

  it('uses config.ttyScrollback on mount and live-updates term.options.scrollback without recreating Terminal', async () => {
    useAppStore.getState().setConfig({ ttyScrollback: 8000 });
    await act(async () => root.render(<TtyView portId="COM3" />));
    expect(mocks.termInstances).toHaveLength(1);
    expect(mocks.termInstances[0].options.scrollback).toBe(8000);

    await act(async () => {
      useAppStore.getState().setConfig({ ttyScrollback: 25000 });
    });
    expect(mocks.termInstances).toHaveLength(1);
    expect(mocks.termInstances[0].options.scrollback).toBe(25000);
  });

  it('supports in-terminal search bar: literal, regex, case-sensitive, navigation, error, truncation, and shortcuts', async () => {
    mocks.bufferLines = [
      'boot ok',
      'alpha Foo beta',
      'line 2',
      'line 3',
      'line 4',
      'line 5',
      'line 6',
      'line 7',
      'line 8',
      'line 9',
      'line 10',
      'gamma foo delta',
      'ERR: 42 failed',
    ];
    useAppStore.getState().openTab('COM3');
    await act(async () => root.render(<TtyView portId="COM3" />));
    const term = mocks.termInstances[0];

    // Plain Ctrl+F must remain untouched inside xterm (bash/readline forward-char)
    const plainCtrlF = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true });
    expect(term.customKeyHandler?.(plainCtrlF)).toBe(true);
    expect(plainCtrlF.defaultPrevented).toBe(false);
    expect(host.querySelector('.tty-search-bar')).toBeNull();

    // Open via toolbar Search button
    const searchTrigger = host.querySelector<HTMLButtonElement>('.tty-search-trigger')!;
    await act(async () => { searchTrigger.click(); });
    const input = () => host.querySelector<HTMLInputElement>('.tty-search-input')!;
    expect(input()).not.toBeNull();
    expect(document.activeElement).toBe(input());

    const setInputValue = (val: string) => {
      const el = input();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    await act(async () => { setInputValue('foo'); });
    expect(host.querySelector('.tty-search-counter')?.textContent).toBe('1 / 2');
    expect(term.select).toHaveBeenLastCalledWith(6, 1, 3);
    expect(term.scrollToLine).toHaveBeenLastCalledWith(0);

    // Enter advances to next match (row 11 -> scrollToLine(11 - floor(24/3) = 3))
    await act(async () => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('.tty-search-counter')?.textContent).toBe('2 / 2');
    expect(term.select).toHaveBeenLastCalledWith(6, 11, 3);
    expect(term.scrollToLine).toHaveBeenLastCalledWith(3);

    // Shift+Enter wraps back to previous match
    await act(async () => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('.tty-search-counter')?.textContent).toBe('1 / 2');

    // Case-sensitive toggle restricts to lowercase 'foo' (row 11 only)
    const caseBtn = host.querySelectorAll<HTMLButtonElement>('.tty-search-mode-btn')[1];
    await act(async () => { caseBtn.click(); });
    expect(caseBtn.getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('.tty-search-counter')?.textContent).toBe('1 / 1');
    expect(term.select).toHaveBeenLastCalledWith(6, 11, 3);

    // Regex toggle + invalid pattern error state
    const regexBtn = host.querySelectorAll<HTMLButtonElement>('.tty-search-mode-btn')[0];
    await act(async () => { regexBtn.click(); });
    expect(regexBtn.getAttribute('aria-pressed')).toBe('true');
    await act(async () => { setInputValue('[unclosed'); });
    expect(input().getAttribute('aria-invalid')).toBe('true');
    expect(host.querySelector('.tty-search-error')).not.toBeNull();
    expect(host.querySelector('.tty-search-counter')?.textContent).toBe('0 / 0');

    // Valid regex match
    await act(async () => { setInputValue('ERR:\\s+\\d+'); });
    expect(host.querySelector('.tty-search-error')).toBeNull();
    expect(host.querySelector('.tty-search-counter')?.textContent).toBe('1 / 1');
    expect(term.select).toHaveBeenLastCalledWith(0, 12, 7);

    // Truncated results (> 5000 matches)
    await act(async () => { regexBtn.click(); });
    mocks.bufferLines = Array.from({ length: 5005 }, () => 'hit');
    await act(async () => { setInputValue('hit'); });
    expect(host.querySelector('.tty-search-counter')?.textContent).toBe('1 / 5000+');
    expect(host.querySelector('.tty-search-warning')).not.toBeNull();

    // Escape closes and returns focus to terminal
    await act(async () => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('.tty-search-bar')).toBeNull();
    expect(term.focus).toHaveBeenCalled();

    // F3 / Shift+F3 via customKeyHandler re-opens and navigates
    mocks.bufferLines = ['hit one', 'hit two'];
    const f3Evt = new KeyboardEvent('keydown', { key: 'F3', cancelable: true });
    await act(async () => {
      expect(term.customKeyHandler?.(f3Evt)).toBe(false);
    });
    expect(f3Evt.defaultPrevented).toBe(true);
    expect(host.querySelector('.tty-search-bar')).not.toBeNull();
    expect(host.querySelector('.tty-search-counter')?.textContent).toBe('1 / 2');

    const shiftF3Evt = new KeyboardEvent('keydown', { key: 'F3', shiftKey: true, cancelable: true });
    await act(async () => {
      expect(term.customKeyHandler?.(shiftF3Evt)).toBe(false);
    });
    expect(host.querySelector('.tty-search-counter')?.textContent).toBe('2 / 2');

    // Ctrl+Alt+F via customKeyHandler focuses search input
    await act(async () => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('.tty-search-bar')).toBeNull();
    const ctrlAltF = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, altKey: true, cancelable: true });
    await act(async () => {
      expect(term.customKeyHandler?.(ctrlAltF)).toBe(false);
    });
    expect(ctrlAltF.defaultPrevented).toBe(true);
    expect(host.querySelector('.tty-search-bar')).not.toBeNull();

    // Global hypercom:open-tty-search only opens matching active port
    await act(async () => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('.tty-search-bar')).toBeNull();
    await act(async () => {
      window.dispatchEvent(new CustomEvent('hypercom:open-tty-search'));
    });
    expect(host.querySelector('.tty-search-bar')).not.toBeNull();
  });

  it('enforces remote port role gating for connect/disconnect, paste, and keyboard TX', async () => {
    const remoteId = 'remote::lab::COM1';
    useAppStore.setState({
      ports: [{
        id: remoteId,
        name: 'COM1',
        status: 'connected',
        type: 'remote',
        remoteRole: 'observe',
        isHidden: false,
        mode: 'tty',
      }],
    });
    await act(async () => root.render(<TtyView portId={remoteId} />));
    const term = mocks.termInstances[0];

    const connectBtn = host.querySelector<HTMLButtonElement>('.tty-connect-btn')!;
    const pasteBtn = host.querySelector<HTMLButtonElement>('button[aria-label="contextMenu.paste"]')!;
    expect(connectBtn.disabled).toBe(true);
    expect(connectBtn.getAttribute('title')).toBe('operationPanel.remoteControlHint');
    expect(pasteBtn.disabled).toBe(true);
    expect(pasteBtn.getAttribute('title')).toBe('operationPanel.remoteObserveHint');

    // observe-role drops keyboard TX
    term.onDataHandler?.('ls\r');
    expect(mocks.ttySend).not.toHaveBeenCalled();

    // write-role enables keyboard TX & paste while keeping connect/disconnect disabled
    await act(async () => {
      useAppStore.getState().updatePort(remoteId, { remoteRole: 'write' });
    });
    expect(connectBtn.disabled).toBe(true);
    expect(connectBtn.getAttribute('title')).toBe('operationPanel.remoteControlHint');
    expect(pasteBtn.disabled).toBe(false);
    term.onDataHandler?.('ls\r');
    expect(mocks.ttySend).toHaveBeenCalledWith(remoteId, 'ls\r');

    // control-role enables connect/disconnect
    await act(async () => {
      useAppStore.getState().updatePort(remoteId, { remoteRole: 'control' });
    });
    expect(connectBtn.disabled).toBe(false);
    expect(connectBtn.getAttribute('title')).toBeNull();
  });
});
