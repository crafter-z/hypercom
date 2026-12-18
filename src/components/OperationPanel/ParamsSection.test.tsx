// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../stores/useAppStore';
import { resetStoresForTests } from '../../stores/resetStores';
import { clearTerminal, getViewportManager, hasViewportManager, releaseViewportManager } from '../../utils/terminal/viewportManager';
import { getRxPipeline } from '../../utils/rxPipeline';
import { ttyService } from '../../utils/ttyService';
import { serialService, storageService } from '../../services/tauri';
import { notifyError } from '../../stores/useToastStore';
import { saveQuickPreferences, scheduleQuickPreferenceSave } from '../../hooks/useConfigPersistence';
import ParamsSection from './ParamsSection';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string, fallback?: string) => typeof fallback === 'string' ? fallback : key }),
}));
vi.mock('../../services/tauri', () => ({
  storageService: {
    loadPortPresets: vi.fn(async () => []),
    savePortPreset: vi.fn(async (preset: { id: string }) => preset.id),
    deletePortPreset: vi.fn(async () => {}),
  },
  serialService: {
    pulseFlowControl: vi.fn(async () => {}),
  },
}));
vi.mock('../../hooks/useConfigPersistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/useConfigPersistence')>();
  return {
    ...actual,
    saveQuickPreferences: vi.fn(async () => {}),
    scheduleQuickPreferenceSave: vi.fn(),
  };
});
vi.mock('../../stores/useToastStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/useToastStore')>(),
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
}));
vi.mock('../../utils/terminal/viewportManager', () => ({
  clearTerminal: vi.fn(),
  releaseViewportManager: vi.fn(),
  hasViewportManager: vi.fn(() => false),
  getViewportManager: vi.fn(() => ({ buffer: { length: 0 } })),
}));
vi.mock('../../utils/rxPipeline', () => {
  const pipeline = { flushAndReset: vi.fn() };
  return { getRxPipeline: () => pipeline };
});
vi.mock('../../utils/ttyService', () => ({ ttyService: { clear: vi.fn() } }));
// Only isolate modal infrastructure. The request/cancel/confirm wiring remains real.
vi.mock('../shared/ConfirmDialog', () => ({ default: ({ open, onConfirm, onCancel }: {
  open: boolean; onConfirm: () => void; onCancel: () => void;
}) => open ? createElement('div', { role: 'dialog' },
  createElement('button', { onClick: onConfirm }, 'Confirm'),
  createElement('button', { onClick: onCancel }, 'Cancel')) : null }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
let tabs: string[];
const radios = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
const mode = (portId: string) => useAppStore.getState().ports.find(port => port.id === portId)?.mode;
const dialogButton = (text: string) => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(button => button.textContent === text)!;
const expectNoClear = () => {
  expect(clearTerminal).not.toHaveBeenCalled();
  expect(releaseViewportManager).not.toHaveBeenCalled();
  expect(getRxPipeline().flushAndReset).not.toHaveBeenCalled();
  expect(ttyService.clear).not.toHaveBeenCalled();
};

beforeEach(async () => {
  vi.clearAllMocks();
  resetStoresForTests();
  useAppStore.setState({ ports: ['COM1', 'COM2'].map(id => ({ id, name: id, status: 'connected', type: 'real', isHidden: false, mode: 'trx' })) });
  tabs = ['COM1', 'COM2'].map(id => useAppStore.getState().openTab(id));
  useAppStore.setState({ activeTabId: tabs[0] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(ParamsSection, { isPortActive: true })));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('ParamsSection mode selection', () => {
  it('uses a named, single-selection radio group and does not confirm the selected mode again', () => {
    expect(container.querySelector('[role="radiogroup"]')?.getAttribute('aria-label')).toBe('params.mode');
    act(() => radios()[0].click());
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(radios().map(button => button.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expectNoClear();
  });

  it('leaves the mode and buffers untouched until confirmation, including keyboard requests', () => {
    act(() => radios()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(mode('COM1')).toBe('trx');
    expect(radios().map(button => button.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expectNoClear();
    act(() => dialogButton('Cancel').click());
    expect(mode('COM1')).toBe('trx');
    expectNoClear();
  });

  it('flushes old-mode RX before clearing and releasing its TRX display on acceptance', () => {
    act(() => radios()[1].click());
    act(() => dialogButton('Confirm').click());
    expect(mode('COM1')).toBe('tty');
    expect(getRxPipeline().flushAndReset).toHaveBeenCalledExactlyOnceWith('COM1');
    expect(clearTerminal).toHaveBeenCalledExactlyOnceWith('COM1');
    expect(releaseViewportManager).toHaveBeenCalledExactlyOnceWith('COM1');
    expect(ttyService.clear).toHaveBeenCalledExactlyOnceWith('COM1');
    expect(vi.mocked(getRxPipeline().flushAndReset).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(clearTerminal).mock.invocationCallOrder[0]);
    expect(vi.mocked(clearTerminal).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(releaseViewportManager).mock.invocationCallOrder[0]);
    expect(radios().map(button => button.getAttribute('aria-checked'))).toEqual(['false', 'true']);
  });

  it('keeps the confirmed target fixed when focus changes while confirmation is pending', () => {
    act(() => radios()[1].click());
    act(() => useAppStore.setState({ activeTabId: tabs[1] }));
    act(() => dialogButton('Confirm').click());
    expect(mode('COM1')).toBe('tty');
    expect(mode('COM2')).toBe('trx');
    expect(clearTerminal).toHaveBeenCalledExactlyOnceWith('COM1');
    expect(ttyService.clear).toHaveBeenCalledExactlyOnceWith('COM1');
    // The selector still reflects the newly focused port, not the requested port.
    expect(radios()[0].getAttribute('aria-checked')).toBe('true');
  });

  it.each(['removed', 'already applied'])('does not clear buffers if the pending target was %s', reason => {
    act(() => radios()[1].click());
    act(() => {
      if (reason === 'removed') useAppStore.setState(state => ({ ports: state.ports.filter(port => port.id !== 'COM1') }));
      else useAppStore.getState().setPortMode('COM1', 'tty');
    });
    act(() => dialogButton('Confirm').click());
    expectNoClear();
  });

  it('does not release the new TRX display when switching back from TTY', () => {
    act(() => useAppStore.getState().setPortMode('COM1', 'tty'));
    act(() => radios()[0].click());
    act(() => dialogButton('Confirm').click());
    expect(mode('COM1')).toBe('trx');
    expect(releaseViewportManager).not.toHaveBeenCalled();
    expect(clearTerminal).toHaveBeenCalledExactlyOnceWith('COM1');
  });

  it('disables mode changes when there is no active port', async () => {
    await act(async () => root.render(createElement(ParamsSection, { isPortActive: false })));
    expect(radios().every(button => button.disabled)).toBe(true);
    act(() => radios()[1].click());
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expectNoClear();
  });

  it('skips confirmation when disconnected with zero buffered lines, but confirms when buffered lines exist', () => {
    act(() => { useAppStore.getState().updatePort('COM1', { status: 'disconnected' }); });
    vi.mocked(hasViewportManager).mockReturnValue(false);
    act(() => radios()[1].click());
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(mode('COM1')).toBe('tty');

    vi.mocked(hasViewportManager).mockReturnValue(true);
    vi.mocked(getViewportManager).mockReturnValue({ buffer: { length: 5 } } as ReturnType<typeof getViewportManager>);
    act(() => radios()[0].click());
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(mode('COM1')).toBe('tty');
  });

  it('disables preset controls and renders a hint for virtual ports', () => {
    act(() => { useAppStore.getState().updatePort('COM1', { type: 'virtual' }); });
    expect(container.querySelector('.op-params-virtual-hint')).not.toBeNull();
    const presetSelect = container.querySelector<HTMLSelectElement>('.op-param-item-wide select');
    expect(presetSelect?.disabled).toBe(true);
  });

  it('allows remote ports to switch between TRX and TTY unless loaned', () => {
    const remoteId = 'remote::lab::COM1';
    act(() => {
      useAppStore.setState({
        ports: [{
          id: remoteId,
          name: 'COM1',
          status: 'connected',
          type: 'remote',
          remoteRole: 'observe',
          isHidden: false,
          mode: 'trx',
        }],
      });
      const tabId = useAppStore.getState().openTab(remoteId);
      useAppStore.setState({ activeTabId: tabId });
    });

    expect(radios().every(button => !button.disabled)).toBe(true);
    act(() => radios()[1].click());
    act(() => dialogButton('Confirm').click());
    expect(mode(remoteId)).toBe('tty');

    // Loaned remote port locks mode switching
    act(() => {
      useAppStore.getState().updatePort(remoteId, {
        loan: {
          leaseId: 'lease-1',
          holder: 'plugin-a',
          reason: 'flash',
          acquiredAtMs: 1_700_000_000_000,
          autoReopen: true,
          connectionBound: false,
        },
      });
    });
    expect(radios().every(button => button.disabled)).toBe(true);
  });
});

describe('ParamsSection pulse, ignoreEmptyChars, and custom presets', () => {
  it('pulses DTR/RTS with flowPulseMs and expectedGeneration, disables in-flight and disconnected', async () => {
    act(() => {
      useAppStore.getState().setConfig({ flowPulseMs: 150 });
      useAppStore.setState({
        ports: [{
          id: 'COM1', name: 'COM1', status: 'connected', type: 'real', isHidden: false, mode: 'trx', connectionGeneration: 42,
        }],
      });
    });
    let resolvePulse!: () => void;
    vi.mocked(serialService.pulseFlowControl).mockImplementationOnce(() => new Promise<void>((res) => { resolvePulse = res; }));

    const [dtrPulse, rtsPulse] = Array.from(container.querySelectorAll<HTMLButtonElement>('button.op-pulse-btn'));
    expect(dtrPulse.disabled).toBe(false);
    expect(rtsPulse.disabled).toBe(false);

    act(() => { dtrPulse.click(); });
    expect(serialService.pulseFlowControl).toHaveBeenCalledWith('COM1', 'dtr', false, false, 150, 42);
    expect(dtrPulse.disabled).toBe(true);
    expect(rtsPulse.disabled).toBe(true);

    await act(async () => { resolvePulse(); });
    expect(dtrPulse.disabled).toBe(false);

    // Failure surfaces error toast
    vi.mocked(serialService.pulseFlowControl).mockRejectedValueOnce(new Error('pulse failed'));
    await act(async () => { rtsPulse.click(); });
    expect(notifyError).toHaveBeenCalledTimes(1);

    // Disconnected disables pulse buttons
    act(() => { useAppStore.getState().updatePort('COM1', { status: 'disconnected' }); });
    expect(dtrPulse.disabled).toBe(true);
    expect(rtsPulse.disabled).toBe(true);
  });

  it('commits clamped flowPulseMs via scheduleQuickPreferenceSave and persists global ignoreEmptyChars', async () => {
    const msInput = container.querySelector<HTMLInputElement>('input.op-pulse-ms-input')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(msInput, '2');
      msInput.dispatchEvent(new Event('input', { bubbles: true }));
      msInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(scheduleQuickPreferenceSave).toHaveBeenCalledWith({ flowPulseMs: 10 });

    const ignoreCheckbox = container.querySelector<HTMLInputElement>('.op-checkbox-compact input[type="checkbox"]')!;
    expect(ignoreCheckbox.disabled).toBe(false);
    await act(async () => { ignoreCheckbox.click(); });
    expect(saveQuickPreferences).toHaveBeenCalledWith({ ignoreEmptyChars: true });
  });

  it('allows custom preset naming, duplicate framing under different names, and renaming', async () => {
    const stored: Array<{ id: string; name: string; baudRate: number; dataBits: number; parity: string; stopBits: string; handshake: string; dtr: boolean; rts: boolean }> = [
      { id: 'p1', name: '115200-8N1', baudRate: 115200, dataBits: 8, parity: 'None', stopBits: 'One', handshake: 'None', dtr: false, rts: false },
    ];
    vi.mocked(storageService.loadPortPresets).mockImplementation(async () => [...stored]);
    vi.mocked(storageService.savePortPreset).mockImplementation(async (preset) => {
      const idx = stored.findIndex((p) => p.id === preset.id);
      if (idx >= 0) stored[idx] = preset;
      else stored.push(preset);
      return preset.id;
    });

    await act(async () => { root.unmount(); });
    root = createRoot(container);
    await act(async () => root.render(createElement(ParamsSection, { isPortActive: true })));

    const presetSelect = () => container.querySelectorAll<HTMLSelectElement>('.op-param-item-wide select')[0]!;
    await vi.waitFor(() => {
      expect(presetSelect().querySelectorAll('option').length).toBe(2);
    });

    // Save a second preset with identical framing under a custom name
    const saveBtn = container.querySelector<HTMLButtonElement>('button[aria-label="paramsSection.preset.save"]')!;
    act(() => { saveBtn.click(); });
    const nameInput = container.querySelector<HTMLInputElement>('.op-preset-name-input')!;
    expect(nameInput.value).toBe('115200-8N1');

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(nameInput, 'ESP32-Download');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const confirmBtn = container.querySelector<HTMLButtonElement>('button[aria-label="confirmDialog.confirm"]')!;
    await act(async () => { confirmBtn.click(); });

    expect(stored.map((p) => p.name)).toEqual(['115200-8N1', 'ESP32-Download']);

    // Rename selected preset
    const renameBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Rename preset"]')!;
    act(() => { renameBtn.click(); });
    const renameInput = container.querySelector<HTMLInputElement>('.op-preset-name-input')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(renameInput, 'Modbus-RTU');
      renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="confirmDialog.confirm"]')!.click();
    });

    expect(stored.map((p) => p.name)).toEqual(['115200-8N1', 'Modbus-RTU']);
  });
});
