// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginViewFailureCode, PluginViewPreference, PluginViewState } from '../../types/pluginViews';
import type { PluginViewChoice } from '../shared/PluginViewPicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: PluginRightDock } = await import('./PluginRightDock');
const { default: i18n } = await import('../../i18n');

const label = (key: string): string => i18n.t(key);

const sampleChoice: PluginViewChoice = {
  preference: {
    pluginId: 'com.example.deck',
    installGeneration: 'gen-1',
    viewId: 'command-deck',
  },
  declaration: {
    id: 'command-deck',
    label: 'AT Command Deck',
    entry: 'deck.html',
    styles: [],
    assets: [],
    modes: ['trx'],
    input: 'none',
    placements: ['right-dock'],
    portBinding: 'none',
    restoreOnStartup: true,
  },
  pluginName: 'AT Deck Plugin',
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function renderDock(overrides: {
  width?: number;
  choices?: PluginViewChoice[];
  preference?: PluginViewPreference | null;
  state?: PluginViewState;
  zoomPercent?: number;
  onSelect?: (pref: PluginViewPreference | null) => void;
  onClose?: () => void;
  onRetry?: () => void;
  onOpenSettings?: () => void;
  onPlace?: (rect: { x: number; y: number; width: number; height: number; zoomPercent: number }, visible: boolean) => void;
} = {}) {
  const props = {
    width: overrides.width ?? 340,
    choices: overrides.choices ?? [sampleChoice],
    preference: overrides.preference === undefined ? null : overrides.preference,
    state: overrides.state ?? { status: 'ready', error: null, instanceId: 'inst-1', code: null },
    zoomPercent: overrides.zoomPercent ?? 100,
    onSelect: overrides.onSelect ?? vi.fn(),
    onClose: overrides.onClose ?? vi.fn(),
    onRetry: overrides.onRetry ?? vi.fn(),
    onOpenSettings: overrides.onOpenSettings ?? vi.fn(),
    onPlace: overrides.onPlace ?? vi.fn(),
  };
  act(() => {
    root.render(createElement(PluginRightDock, props));
  });
  return props;
}

describe('PluginRightDock', () => {
  it('renders empty state when no choices or preference exist and hides native placement', () => {
    const onPlace = vi.fn();
    renderDock({ choices: [], preference: null, onPlace });

    expect(container.textContent).toContain(label('pluginDock.empty'));
    expect(container.textContent).toContain(label('pluginDock.emptyHint'));
    expect(onPlace).toHaveBeenCalledWith(
      expect.objectContaining({ zoomPercent: 100 }),
      false,
    );
  });

  it('allows selecting a right-dock view and clearing back to none via PluginViewPicker', () => {
    const onSelect = vi.fn();
    renderDock({ preference: null, onSelect });

    const trigger = container.querySelector<HTMLButtonElement>('.plugin-view-picker-trigger')!;
    act(() => {
      trigger.click();
    });

    const options = [...document.body.querySelectorAll<HTMLButtonElement>('.plugin-view-picker-option')];
    const deckOption = options.find((opt) => opt.textContent?.includes('AT Command Deck'))!;
    expect(deckOption).toBeTruthy();

    act(() => {
      deckOption.click();
    });
    expect(onSelect).toHaveBeenCalledWith(sampleChoice.preference);

    // Re-open with active preference and clear via rawOption ("No view selected")
    renderDock({ preference: sampleChoice.preference, onSelect });
    act(() => {
      container.querySelector<HTMLButtonElement>('.plugin-view-picker-trigger')!.click();
    });
    const noneOption = [...document.body.querySelectorAll<HTMLButtonElement>('.plugin-view-picker-option')]
      .find((opt) => opt.textContent?.includes(label('pluginDock.none')))!;
    act(() => {
      noneOption.click();
    });
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it('reports body bounding rect to onPlace when active and hides on unmount', () => {
    const onPlace = vi.fn();
    renderDock({
      preference: sampleChoice.preference,
      state: { status: 'loading', error: null, instanceId: 'inst-1', code: null },
      zoomPercent: 125,
      onPlace,
    });

    expect(container.textContent).toContain(label('pluginViews.loading'));
    expect(onPlace).toHaveBeenCalledWith(
      { x: 0, y: 0, width: 0, height: 0, zoomPercent: 125 },
      true,
    );

    onPlace.mockClear();
    act(() => root.unmount());
    expect(onPlace).toHaveBeenCalledWith(
      { x: 0, y: 0, width: 0, height: 0, zoomPercent: 125 },
      false,
    );
  });

  it('shows localized failure reason, Open Settings, and Retry only for retriable codes', () => {
    const onOpenSettings = vi.fn();
    const onRetry = vi.fn();
    const onPlace = vi.fn();

    const structural: PluginViewFailureCode = 'grant-missing';
    renderDock({
      preference: sampleChoice.preference,
      state: { status: 'unavailable', error: 'missing grant', instanceId: null, code: structural },
      onOpenSettings,
      onRetry,
      onPlace,
    });

    expect(onPlace).toHaveBeenCalledWith(expect.anything(), false);
    expect(container.textContent).toContain(label('pluginViews.failure.grant-missing'));
    expect(container.textContent).toContain(label('pluginViews.failureHint'));

    const settingsBtn = [...container.querySelectorAll('button')]
      .find((b) => b.textContent?.includes(label('pluginViews.openSettings')))!;
    expect(settingsBtn).toBeTruthy();
    expect([...container.querySelectorAll('button')]
      .find((b) => b.textContent?.includes(label('pluginViews.retry')))).toBeUndefined();

    act(() => {
      settingsBtn.click();
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // Retriable failure offers Retry button
    renderDock({
      preference: sampleChoice.preference,
      state: { status: 'unavailable', error: 'timeout', instanceId: null, code: 'init-timeout' },
      onOpenSettings,
      onRetry,
      onPlace,
    });

    const retryBtn = [...container.querySelectorAll('button')]
      .find((b) => b.textContent?.includes(label('pluginViews.retry')))!;
    expect(retryBtn).toBeTruthy();
    act(() => {
      retryBtn.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('calls onClose when the close button is clicked', () => {
    const onClose = vi.fn();
    renderDock({ onClose });

    const closeBtn = container.querySelector<HTMLButtonElement>('.plugin-right-dock-close')!;
    expect(closeBtn.getAttribute('aria-label')).toBe(label('pluginDock.close'));
    act(() => {
      closeBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
