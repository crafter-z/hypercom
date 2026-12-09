// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useToastStore } from '../../../stores/useToastStore';
import { resetStoresForTests } from '../../../stores/resetStores';
import { acquirePluginViewOverlay } from '../../../utils/pluginViewOverlay';
import ToastContainer from './ToastContainer';

vi.mock('../../../utils/pluginViewOverlay', () => ({ acquirePluginViewOverlay: vi.fn() }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  resetStoresForTests();
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ToastContainer plugin view overlay cutout', () => {
  it('acquires a cutout rect rather than full-window suppression and reveals once ready', async () => {
    const pending = deferred();
    const guard = { ready: pending.promise, updateRect: vi.fn(async () => {}), release: vi.fn() };
    vi.mocked(acquirePluginViewOverlay).mockReturnValue(guard);

    await act(async () => { root.render(createElement(ToastContainer)); });
    expect(host.querySelector('.toast-container')).toBeNull();
    expect(acquirePluginViewOverlay).not.toHaveBeenCalled();

    await act(async () => {
      useToastStore.getState().push({ severity: 'warning', message: 'Sticky warning', durationMs: 0 });
    });

    expect(acquirePluginViewOverlay).toHaveBeenCalledTimes(1);
    // Must pass a measured OverlayRect object, never `undefined` (which hides the whole plugin view).
    expect(vi.mocked(acquirePluginViewOverlay).mock.calls[0][0]).toEqual({
      x: expect.any(Number),
      y: expect.any(Number),
      width: expect.any(Number),
      height: expect.any(Number),
    });

    const container = host.querySelector<HTMLElement>('.toast-container');
    expect(container).not.toBeNull();
    expect(container?.style.visibility).toBe('hidden');

    await act(async () => { pending.resolve(); });
    expect(container?.style.visibility).toBe('visible');

    await act(async () => { useToastStore.getState().clearAll(); });
    expect(guard.release).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.toast-container')).toBeNull();
  });
});
