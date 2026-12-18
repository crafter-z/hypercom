// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TerminalView from './TerminalView';
import { TerminalViewportManager } from '../../utils/terminal/viewportManager';
import { useAppStore } from '../../stores/useAppStore';
import { resetStoresForTests } from '../../stores/resetStores';
import { serialService } from '../../services/tauri';
import { notifyError } from '../../stores/useToastStore';
import { scheduleQuickPreferenceSave } from '../../hooks/useConfigPersistence';

vi.mock('../../services/tauri', () => ({
  serialService: { insertSerialNote: vi.fn(async () => {}) },
  controlService: { reclaimPortLoan: vi.fn(async () => ({})) },
}));
vi.mock('../../hooks/useConfigPersistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/useConfigPersistence')>();
  return {
    ...actual,
    scheduleQuickPreferenceSave: vi.fn(),
  };
});
vi.mock('../../stores/useToastStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/useToastStore')>(),
  notifyError: vi.fn(),
}));
vi.mock('../../hooks', () => ({ useSerialConnection: () => ({ toggleConnection: vi.fn() }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key) }),
}));
vi.mock('../../utils/pluginViewRuntime', () => ({
  getAvailablePluginViews: () => [],
  getTabViewPreference: () => null,
  selectSerialPluginView: vi.fn(),
}));

let root: Root;
let host: HTMLDivElement;
let manager: TerminalViewportManager;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(180);
  resetStoresForTests();
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  manager = new TerminalViewportManager('COM1', { maxLines: 1000 });
});

afterEach(async () => {
  await act(async () => root.unmount());
  manager.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('TerminalView manual [NOTE] insertion & Ctrl+wheel zoom', () => {
  it('opens inline note bar from toolbar or event, inserts [NOTE] on Enter, and closes on Escape', async () => {
    useAppStore.setState({
      ports: [{ id: 'COM1', name: 'COM1', status: 'connected', type: 'real', isHidden: false, mode: 'trx' }],
    });
    const tabId = useAppStore.getState().openTab('COM1');

    await act(async () => {
      root.render(<TerminalView portId="COM1" tabId={tabId} manager={manager} timelineEnabled={false} />);
    });

    const noteBtn = host.querySelector<HTMLButtonElement>('button.terminal-note-trigger')!;
    expect(noteBtn).not.toBeNull();
    await act(async () => { noteBtn.click(); });

    const input = host.querySelector<HTMLInputElement>('.terminal-note-input')!;
    expect(input).not.toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'Bootloader OK');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });

    expect(serialService.insertSerialNote).toHaveBeenCalledWith('COM1', 'Bootloader OK', 'USER');
    expect(host.querySelector('.terminal-note-input')).toBeNull();

    // Re-open via custom event and dismiss with Escape
    await act(async () => {
      window.dispatchEvent(new CustomEvent('hypercom:open-terminal-note'));
    });
    const reopened = host.querySelector<HTMLInputElement>('.terminal-note-input')!;
    expect(reopened).not.toBeNull();
    await act(async () => {
      reopened.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('.terminal-note-input')).toBeNull();
  });

  it('shows error toast and keeps input open when insertSerialNote fails', async () => {
    useAppStore.setState({
      ports: [{ id: 'COM1', name: 'COM1', status: 'connected', type: 'real', isHidden: false, mode: 'trx' }],
    });
    const tabId = useAppStore.getState().openTab('COM1');
    vi.mocked(serialService.insertSerialNote).mockRejectedValueOnce(new Error('note failed'));

    await act(async () => {
      root.render(<TerminalView portId="COM1" tabId={tabId} manager={manager} timelineEnabled={false} />);
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent('hypercom:open-terminal-note'));
    });
    const input = host.querySelector<HTMLInputElement>('.terminal-note-input')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'Retry note');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });

    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.terminal-note-input')).not.toBeNull();
  });

  it('saves Ctrl+wheel zoom via scheduleQuickPreferenceSave', async () => {
    useAppStore.getState().setConfig({ terminalFontSize: 14 });
    await act(async () => {
      root.render(<TerminalView portId="COM1" manager={manager} timelineEnabled={false} />);
    });
    const view = host.querySelector<HTMLDivElement>('.terminal-view')!;
    await act(async () => {
      view.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -100, bubbles: true, cancelable: true }));
    });
    expect(scheduleQuickPreferenceSave).toHaveBeenCalledWith({ terminalFontSize: 15 });
  });
});
