import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const suppress = vi.hoisted(() => vi.fn());
vi.mock('./pluginViewRuntime', () => ({ suppressPluginViews: suppress }));

// Each case intentionally reloads the singleton to isolate suppression/guard state;
// a static import would keep the previous case's rejected pending promise.

let listeners: Map<string, () => void>;
let windowListeners: Map<string, () => void>;
let hidden: boolean;
class FakeElement {}

beforeEach(() => {
  vi.resetModules();
  suppress.mockReset().mockResolvedValue(undefined);
  hidden = false;
  listeners = new Map();
  windowListeners = new Map();
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('document', {
    get hidden() { return hidden; },
    body: {},
    querySelectorAll: () => [],
    addEventListener: (type: string, callback: () => void) => { listeners.set(type, callback); },
    removeEventListener: (type: string) => { listeners.delete(type); },
  });
  vi.stubGlobal('window', {
    addEventListener: (type: string, callback: () => void) => { windowListeners.set(type, callback); },
    removeEventListener: (type: string) => { windowListeners.delete(type); },
  });
  vi.stubGlobal('MutationObserver', class {
    constructor(_callback: () => void) {}
    observe() {}
    disconnect() {}
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function settle() { for (let index = 0; index < 5; index++) await Promise.resolve(); }

describe('overlay suppression rejection consumers', () => {
  it('preserves rejection of explicit readiness while logging the internal release failure', async () => {
    const error = new Error('native destroy failed');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    suppress.mockRejectedValue(error);
    const { acquirePluginViewOverlay } = await import('./pluginViewOverlay');
    const guard = acquirePluginViewOverlay();
    await expect(guard.ready).rejects.toBe(error);
    expect(logged).not.toHaveBeenCalled();
    guard.release(); await settle();
    expect(logged).toHaveBeenCalledWith('[pluginView] overlay suppression', error);
  });

  it('does not suppress native views for a context-menu pointer press', async () => {
    const { startPluginViewOverlayGuard } = await import('./pluginViewOverlay');
    const stop = startPluginViewOverlayGuard();
    try {
      const pointerdown = listeners.get('pointerdown')! as (event: PointerEvent) => void;
      pointerdown({ button: 2, target: { closest: () => ({}) } } as unknown as PointerEvent);
      await settle();
      expect(suppress).not.toHaveBeenCalledWith(true, expect.anything(), expect.anything());
    } finally { stop(); }
  });

  it('keeps live menu cutouts across nested modal and menu lifetimes', async () => {
    const { acquirePluginViewOverlay } = await import('./pluginViewOverlay');
    const first = { x: 20, y: 30, width: 180, height: 240 };
    const second = { x: 320, y: 40, width: 260, height: 200 };
    const menu = acquirePluginViewOverlay(first);
    await menu.ready;
    expect(suppress).toHaveBeenLastCalledWith(false, [first], false);
    const nested = acquirePluginViewOverlay(second);
    await nested.ready;
    const modal = acquirePluginViewOverlay();
    await modal.ready;
    expect(suppress).toHaveBeenLastCalledWith(true, [first, second], false);
    menu.release();
    await settle();
    expect(suppress).toHaveBeenLastCalledWith(true, [second], false);
    modal.release();
    await settle();
    expect(suppress).toHaveBeenLastCalledWith(false, [second], false);
    const moved = { ...second, x: 280 };
    await nested.updateRect(moved);
    expect(suppress).toHaveBeenLastCalledWith(false, [moved], false);
    nested.release();
    await settle();
    expect(suppress).toHaveBeenLastCalledWith(false, [], false);
  });

  it('blocks input until the last measured modal closes and keeps menu cutouts independent', async () => {
    const { acquirePluginViewOverlay } = await import('./pluginViewOverlay');
    const panel = { x: 240, y: 100, width: 800, height: 600 };
    const menu = acquirePluginViewOverlay(panel);
    const settings = acquirePluginViewOverlay(panel, true);
    const confirm = acquirePluginViewOverlay(panel, true);
    await confirm.ready;
    expect(suppress).toHaveBeenLastCalledWith(false, [panel, panel, panel], true);
    confirm.release(); await settle();
    expect(suppress).toHaveBeenLastCalledWith(false, [panel, panel], true);
    settings.release(); await settle();
    expect(suppress).toHaveBeenLastCalledWith(false, [panel], false);
    menu.release(); await settle();
    expect(suppress).toHaveBeenLastCalledWith(false, [], false);
  });

  it('serializes rapid modal transitions and applies the latest state after the first native update settles', async () => {
    let resolveFirst!: () => void;
    const first = new Promise<void>(resolve => { resolveFirst = resolve; });
    let calls = 0;
    suppress.mockImplementation(() => {
      calls++;
      return calls === 1 ? first : Promise.resolve();
    });
    const { acquirePluginViewOverlay } = await import('./pluginViewOverlay');
    const guard = acquirePluginViewOverlay();
    guard.release();
    expect(suppress).toHaveBeenCalledTimes(1);
    resolveFirst();
    await guard.ready;
    expect(suppress).toHaveBeenCalledTimes(2);
    expect(suppress).toHaveBeenLastCalledWith(false, [], false);
  });
  it('clears active drag suppression on window blur or document hide', async () => {
    const { startPluginViewOverlayGuard } = await import('./pluginViewOverlay');
    const stop = startPluginViewOverlayGuard();
    try {
      const target = Object.assign(new FakeElement(), { closest: () => ({}) });
      const pointerdown = listeners.get('pointerdown')! as (event: PointerEvent) => void;
      pointerdown({ button: 0, target } as unknown as PointerEvent);
      await settle();
      expect(suppress).toHaveBeenLastCalledWith(true, [], false);

      windowListeners.get('blur')!();
      await settle();
      expect(suppress).toHaveBeenLastCalledWith(false, [], false);

      pointerdown({ button: 0, target } as unknown as PointerEvent);
      await settle();
      expect(suppress).toHaveBeenLastCalledWith(true, [], false);

      hidden = true;
      listeners.get('visibilitychange')!();
      await settle();
      expect(suppress).toHaveBeenLastCalledWith(true, [], false);

      hidden = false;
      listeners.get('visibilitychange')!();
      await settle();
      expect(suppress).toHaveBeenLastCalledWith(false, [], false);
    } finally { stop(); }
  });

  it('clears active drag suppression on buttonless pointermove/mousemove, lostpointercapture, or focus', async () => {
    const { startPluginViewOverlayGuard } = await import('./pluginViewOverlay');
    const stop = startPluginViewOverlayGuard();
    try {
      const capture = vi.fn();
      const target = Object.assign(new FakeElement(), {
        closest: () => Object.assign(new FakeElement(), { setPointerCapture: capture }),
      });
      const pointerdown = listeners.get('pointerdown')! as (event: PointerEvent) => void;
      const pointermove = listeners.get('pointermove')! as (event: PointerEvent) => void;
      const lostcapture = listeners.get('lostpointercapture')!;

      pointerdown({ button: 0, pointerId: 7, target } as unknown as PointerEvent);
      await settle();
      expect(capture).toHaveBeenCalledWith(7);
      expect(suppress).toHaveBeenLastCalledWith(true, [], false);

      pointermove({ buttons: 0 } as unknown as PointerEvent);
      await settle();
      expect(suppress).toHaveBeenLastCalledWith(false, [], false);

      pointerdown({ button: 0, pointerId: 8, target } as unknown as PointerEvent);
      await settle();
      expect(suppress).toHaveBeenLastCalledWith(true, [], false);
      lostcapture();
      await settle();
      expect(suppress).toHaveBeenLastCalledWith(false, [], false);

      pointerdown({ button: 0, pointerId: 9, target } as unknown as PointerEvent);
      await settle();
      expect(suppress).toHaveBeenLastCalledWith(true, [], false);
      windowListeners.get('focus')!();
      await settle();
      expect(suppress).toHaveBeenLastCalledWith(false, [], false);
    } finally { stop(); }
  });
});
