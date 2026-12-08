// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import QuickSendPanel from './QuickSendPanel';
import type { PopoutSync } from './usePopoutSync';
import type { TextSendConfig } from '../../types';

const mockSyncState: Partial<PopoutSync> = {};
const selectQuickSendViewMock = vi.fn();
const retryQuickSendViewMock = vi.fn();
const reportQuickSendViewRectMock = vi.fn();
const openPluginSettingsMock = vi.fn();

function resetSyncState(overrides: Partial<PopoutSync> = {}) {
  Object.keys(mockSyncState).forEach((key) => {
    delete mockSyncState[key as keyof PopoutSync];
  });
  Object.assign(mockSyncState, {
    sets: [],
    activePortId: 'COM1',
    ports: [{ id: 'COM1', name: 'COM1' }],
    connectedPortIds: new Set(['COM1']),
    dirtyIds: new Set(),
    ready: true,
    dirty: false,
    pending: false,
    saving: false,
    error: null,
    ...overrides,
  });
}

const mockSendCommand = vi.fn();
let sendResultListener: ((payload: { requestId: string; clientId?: string; ok: boolean; bytesWritten?: number; error?: string }) => void) | null = null;
const capturedListProps: { current: { canSend?: boolean; canControl?: boolean; onSend?: (cmd: unknown) => void } } = { current: {} };

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../services/tauri', () => ({
  popoutEventService: {
    emitSendCommand: (...args: unknown[]) => mockSendCommand(...args),
    onSendCommandResult: (cb: (payload: { requestId: string; clientId?: string; ok: boolean; bytesWritten?: number; error?: string }) => void) => {
      sendResultListener = cb;
      return Promise.resolve(() => {
        if (sendResultListener === cb) sendResultListener = null;
      });
    },
  },
}));
vi.mock('./usePopoutSync', () => ({ usePopoutSync: () => mockSyncState }));
vi.mock('./usePanelTextConfig', async () => {
  const { useState } = await import('react');
  return { usePanelTextConfig: () => {
    const [config, setConfig] = useState<TextSendConfig>({ portId: '', lineEnding: '\\r\\n', isHex: false, sendIntervalMs: 1, roundIntervalMs: 0 });
    return { config, patchConfig: (patch: Partial<TextSendConfig>) => setConfig(current => ({ ...current, ...patch })) };
  } };
});
vi.mock('./QuickSendList', () => ({
  default: (props: { canSend?: boolean; canControl?: boolean; onSend?: (cmd: unknown) => void }) => {
    capturedListProps.current = props;
    return <div data-testid="builtin-list" />;
  },
}));
vi.mock('./QuickSendText', () => ({ default: () => <div data-testid="builtin-text" /> }));

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  selectQuickSendViewMock.mockClear();
  retryQuickSendViewMock.mockClear();
  reportQuickSendViewRectMock.mockClear();
  openPluginSettingsMock.mockClear();
  mockSendCommand.mockReset();
  mockSendCommand.mockResolvedValue(undefined);
  sendResultListener = null;
  capturedListProps.current = {};
  resetSyncState({ clientId: 'client-test-1' });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<QuickSendPanel />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const ending = () => host.querySelector<HTMLSelectElement>('[aria-label="quickSend.lineEnding"]');
const formats = () => host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="quickSend.format"] [role="radio"]');
const modeTabs = () => host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
const providerSelect = () => host.querySelector<HTMLSelectElement>('[aria-label="quickSend.providerLabel"]');

describe('popout send options use shared semantics', () => {
  it('hides text-only line ending and format controls in list mode and shows explicit Follow target', () => {
    expect(ending()).toBeNull();
    expect(formats()).toHaveLength(0);
    expect(host.querySelector('.quicksend-target-meta')).toBeNull();
    const portSelect = host.querySelector<HTMLSelectElement>('[aria-label="quickSend.targetPort"]')!;
    expect(portSelect.value).toBe('');
    expect(portSelect.options[0].textContent).toBe('quickSend.followActivePort');
    expect(host.querySelector('.quicksend-target-status')?.textContent).toBe('sidebar.port.status.connected');
  });

  it('disables ineffective HEX line endings without losing the text-mode preference', async () => {
    await act(async () => modeTabs()[1].click());
    expect(ending()!.disabled).toBe(false);
    expect(ending()!.value).toBe('\\r\\n');
    await act(async () => formats()[1].click());
    expect(ending()!.disabled).toBe(true);
    expect(ending()!.value).toBe('\\r\\n');
    expect(host.querySelector('.quicksend-target-meta')?.textContent?.trim()).toBe('HEX');
    await act(async () => formats()[0].click());
    expect(ending()!.disabled).toBe(false);
    expect(ending()!.value).toBe('\\r\\n');
    expect(host.querySelector('.quicksend-target-meta')?.textContent).toContain('sendSection.lineEnding.crlf');
  });

  it('uses the same radio keyboard contract as the main-window mode control', async () => {
    await act(async () => modeTabs()[1].click());
    formats()[0].focus();
    const event = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    await act(async () => formats()[0].dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(formats()[1].getAttribute('aria-checked')).toBe('true');
    expect(formats()[1].tabIndex).toBe(0);
    expect(document.activeElement).toBe(formats()[1]);
    await act(async () => formats()[1].click());
    expect(formats()[1].getAttribute('aria-checked')).toBe('true');
  });
});

describe('quick-send popout plugin takeover', () => {
  const provider = {
    pluginId: 'acme.deck',
    pluginName: 'Acme Deck',
    installGeneration: 'gen-1',
    viewId: 'quick',
    label: 'Custom Deck',
  };

  it('hides the provider selector when no providers exist and no plugin view is selected', () => {
    expect(providerSelect()).toBeNull();
  });

  it('switches to a plugin provider, mounts the plugin host, and reports its bounding rect', async () => {
    resetSyncState({
      quickSendProviders: [provider],
      selectedQuickSendView: null,
      quickSendViewState: { status: 'unavailable', error: null, instanceId: null, code: null },
      selectQuickSendView: selectQuickSendViewMock,
      retryQuickSendView: retryQuickSendViewMock,
      reportQuickSendViewRect: reportQuickSendViewRectMock,
      openPluginSettings: openPluginSettingsMock,
    });
    await act(async () => root.render(<QuickSendPanel />));

    const select = providerSelect()!;
    expect(select).not.toBeNull();
    expect([...select.options].map((o) => o.value)).toEqual(['', 'acme.deck/quick']);

    await act(async () => {
      select.value = 'acme.deck/quick';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(selectQuickSendViewMock).toHaveBeenCalledWith({
      pluginId: 'acme.deck',
      installGeneration: 'gen-1',
      viewId: 'quick',
    });

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 12,
      y: 44,
      left: 12,
      top: 44,
      right: 332,
      bottom: 444,
      width: 320,
      height: 400,
      toJSON: () => ({}),
    } as DOMRect);

    resetSyncState({
      quickSendProviders: [provider],
      selectedQuickSendView: { pluginId: 'acme.deck', installGeneration: 'gen-1', viewId: 'quick' },
      quickSendViewState: { status: 'loading', error: null, instanceId: 'inst-1', code: null },
      selectQuickSendView: selectQuickSendViewMock,
      retryQuickSendView: retryQuickSendViewMock,
      reportQuickSendViewRect: reportQuickSendViewRectMock,
      openPluginSettings: openPluginSettingsMock,
    });
    await act(async () => root.render(<QuickSendPanel />));

    expect(host.querySelector('.quicksend-plugin-host')).not.toBeNull();
    expect(host.querySelector('.quicksend-plugin-loading')?.textContent).toBe('pluginViews.loading');
    expect(reportQuickSendViewRectMock).toHaveBeenCalledWith(
      { x: 12, y: 44, width: 320, height: 400, zoomPercent: 100 },
      true,
    );
    const listWrapper = host.querySelector('[data-testid="builtin-list"]')?.parentElement;
    const textWrapper = host.querySelector('[data-testid="builtin-text"]')?.parentElement;
    expect(listWrapper?.style.display).toBe('none');
    expect(textWrapper?.style.display).toBe('none');

    vi.restoreAllMocks();
  });

  it('falls back to built-in Command Deck with alert actions when selected plugin view is unavailable', async () => {
    resetSyncState({
      quickSendProviders: [provider],
      selectedQuickSendView: { pluginId: 'acme.deck', installGeneration: 'gen-1', viewId: 'quick' },
      quickSendViewState: { status: 'unavailable', error: 'crashed', instanceId: null, code: 'runtime' },
      selectQuickSendView: selectQuickSendViewMock,
      retryQuickSendView: retryQuickSendViewMock,
      reportQuickSendViewRect: reportQuickSendViewRectMock,
      openPluginSettings: openPluginSettingsMock,
    });
    await act(async () => root.render(<QuickSendPanel />));

    const alert = host.querySelector<HTMLElement>('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('pluginViews.failure.runtime');
    expect(host.querySelector('.quicksend-plugin-host')).toBeNull();
    expect(host.querySelector('[data-testid="builtin-list"]')?.parentElement?.style.display).toBe('contents');
    expect(modeTabs()).toHaveLength(2);

    const buttons = [...alert!.querySelectorAll('button')];
    const settingsBtn = buttons.find((b) => b.textContent === 'pluginViews.openSettings')!;
    const retryBtn = buttons.find((b) => b.textContent === 'pluginViews.retry')!;
    const builtinBtn = buttons.find((b) => b.textContent === 'quickSend.providerSwitchBuiltin')!;
    expect(settingsBtn).toBeTruthy();
    expect(retryBtn).toBeTruthy();
    expect(builtinBtn).toBeTruthy();

    await act(async () => settingsBtn.click());
    await act(async () => retryBtn.click());
    await act(async () => builtinBtn.click());
    expect(openPluginSettingsMock).toHaveBeenCalledTimes(1);
    expect(retryQuickSendViewMock).toHaveBeenCalledTimes(1);
    expect(selectQuickSendViewMock).toHaveBeenCalledWith(null);

    // Structural failure hides retry button
    resetSyncState({
      quickSendProviders: [],
      selectedQuickSendView: { pluginId: 'acme.deck', installGeneration: 'gen-1', viewId: 'quick' },
      quickSendViewState: { status: 'unavailable', error: 'missing grant', instanceId: null, code: 'grant-missing' },
      selectQuickSendView: selectQuickSendViewMock,
      retryQuickSendView: retryQuickSendViewMock,
      reportQuickSendViewRect: reportQuickSendViewRectMock,
      openPluginSettings: openPluginSettingsMock,
    });
    await act(async () => root.render(<QuickSendPanel />));
    const structuralAlert = host.querySelector<HTMLElement>('[role="alert"]')!;
    expect(structuralAlert.textContent).toContain('pluginViews.failure.grant-missing');
    expect([...structuralAlert.querySelectorAll('button')].some((b) => b.textContent === 'pluginViews.retry')).toBe(false);
    expect([...providerSelect()!.options].some((o) => o.value === 'acme.deck/quick')).toBe(true);
  });
});

describe('quick-send capability gates and send ACK feedback', () => {
  it('disables sending and shows reason hints for observe-only remote ports and loaned ports', async () => {
    resetSyncState({
      clientId: 'client-test-1',
      activePortId: 'remote::lab::COM4',
      ports: [
        {
          id: 'remote::lab::COM4',
          name: 'lab / COM4',
          port_type: 'remote',
          remote_role: 'observe',
          remote_status: 'connected',
        },
      ],
      connectedPortIds: new Set(['remote::lab::COM4']),
    });
    await act(async () => root.render(<QuickSendPanel />));

    expect(capturedListProps.current.canSend).toBe(false);
    expect(capturedListProps.current.canControl).toBe(false);
    expect(host.querySelector('.quicksend-footer')?.textContent).toContain('operationPanel.remoteObserveHint');

    resetSyncState({
      clientId: 'client-test-1',
      activePortId: 'COM1',
      ports: [
        {
          id: 'COM1',
          name: 'COM1',
          port_type: 'real',
          loan: {
            leaseId: 'lease-1',
            holder: 'flasher',
            acquiredAtMs: Date.now(),
            expiresAtMs: Date.now() + 60_000,
            autoReopen: true,
            connectionBound: false,
          },
        },
      ],
      connectedPortIds: new Set(['COM1']),
    });
    await act(async () => root.render(<QuickSendPanel />));

    expect(capturedListProps.current.canSend).toBe(false);
    expect(capturedListProps.current.canControl).toBe(false);
    expect(host.querySelector('.quicksend-footer')?.textContent).toContain('operationPanel.loanedHint');
  });

  it('updates lastSent only after receiving ok:true send ACK', async () => {
    const cmd = {
      id: 'cmd-1',
      name: 'Ping',
      content: 'AT',
      isHex: false,
      lineEnding: '\\r\\n',
      order: 0,
      delayMs: 0,
    };
    resetSyncState({
      clientId: 'client-test-1',
      sets: [{ id: 'set-1', name: 'Default', commands: [cmd as never], isLoop: false, loopDelay: 0, repeatCount: 0 }],
      activePortId: 'COM1',
      ports: [{ id: 'COM1', name: 'COM1', port_type: 'real' }],
      connectedPortIds: new Set(['COM1']),
    });
    await act(async () => root.render(<QuickSendPanel />));

    // Trigger send and fail ACK -> lastSent must remain empty
    await act(async () => {
      capturedListProps.current.onSend?.(cmd);
    });
    expect(mockSendCommand).toHaveBeenCalledTimes(1);
    const firstPayload = mockSendCommand.mock.calls[0][0] as { requestId: string; clientId?: string };
    expect(firstPayload.requestId).toBeTruthy();
    expect(firstPayload.clientId).toBe('client-test-1');

    await act(async () => {
      sendResultListener?.({ requestId: firstPayload.requestId, clientId: 'client-test-1', ok: false, error: 'closed' });
    });
    expect(host.querySelector('.quicksend-last-sent')).toBeNull();

    // Trigger send and succeed ACK -> lastSent appears
    await act(async () => {
      capturedListProps.current.onSend?.(cmd);
    });
    const secondPayload = mockSendCommand.mock.calls[1][0] as { requestId: string };
    await act(async () => {
      sendResultListener?.({ requestId: secondPayload.requestId, clientId: 'client-test-1', ok: true, bytesWritten: 4 });
    });
    expect(host.querySelector('.quicksend-last-sent')).not.toBeNull();
  });
});
