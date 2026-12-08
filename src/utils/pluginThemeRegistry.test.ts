// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ThemeProvider from '../components/shared/ThemeProvider';
import { resetStoresForTests } from '../stores/resetStores';
import { useAppStore } from '../stores/useAppStore';
import {
  ALLOWED_PLUGIN_THEME_TOKENS,
  findPluginTheme,
  getPluginThemesSnapshot,
  isSafeThemeTokenValue,
  rebuildPluginThemes,
  resetPluginThemesForTest,
  subscribePluginThemes,
} from './pluginThemeRegistry';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('pluginThemeRegistry', () => {
  beforeEach(() => {
    resetPluginThemesForTest();
  });

  it('exposes the exact 42-token whitelist', () => {
    expect(ALLOWED_PLUGIN_THEME_TOKENS.size).toBe(42);
    expect(ALLOWED_PLUGIN_THEME_TOKENS.has('--bg-primary')).toBe(true);
    expect(ALLOWED_PLUGIN_THEME_TOKENS.has('--space-4')).toBe(true);
    expect(ALLOWED_PLUGIN_THEME_TOKENS.has('--unknown-token')).toBe(false);
  });

  it('validates safe theme token values and rejects CSS injection', () => {
    expect(isSafeThemeTokenValue('--bg-primary', '#1e222a')).toBe(true);
    expect(isSafeThemeTokenValue('--accent-color', '#5ef')).toBe(true);
    expect(isSafeThemeTokenValue('--bg-active', 'rgba(94, 175, 255, 0.16)')).toBe(true);
    expect(isSafeThemeTokenValue('--text-link', 'hsl(210deg, 80%, 60%)')).toBe(true);
    expect(isSafeThemeTokenValue('--border-radius', '6px')).toBe(true);
    expect(isSafeThemeTokenValue('--radius-sm', '0')).toBe(true);
    expect(isSafeThemeTokenValue('--space-2', '0.5rem')).toBe(true);

    // Reject unknown keys and dangerous values
    expect(isSafeThemeTokenValue('--custom-var', '#fff')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', '')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', '   ')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', 'red')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', '#111; background: red')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', 'url(https://evil.example/x.png)')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', 'expression(alert(1))')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', 'javascript:alert(1)')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', '@import "evil.css"')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', '#111\n}')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', 'rgb(1,2,3)\u0000')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', `#${'a'.repeat(64)}`)).toBe(false);

    // Dimension bounds
    expect(isSafeThemeTokenValue('--space-1', '48px')).toBe(true);
    expect(isSafeThemeTokenValue('--space-1', '49px')).toBe(false);
    expect(isSafeThemeTokenValue('--space-1', '3rem')).toBe(true);
    expect(isSafeThemeTokenValue('--space-1', '3.1rem')).toBe(false);
    expect(isSafeThemeTokenValue('--space-1', '-4px')).toBe(false);
    expect(isSafeThemeTokenValue('--space-1', '#fff')).toBe(false);
    expect(isSafeThemeTokenValue('--bg-primary', '8px')).toBe(false);
  });

  it('rebuilds from enabled plugins, strips unsafe tokens, and purges disabled plugins', () => {
    const listener = vi.fn();
    const unsub = subscribePluginThemes(listener);

    rebuildPluginThemes([
      {
        id: 'com.example.theme',
        enabled: true,
        manifest: {
          name: 'Nord Pack',
          ui: {
            themes: [
              {
                id: 'nord-dark',
                name: 'Nord Dark',
                base: 'dark',
                tokens: {
                  '--bg-primary': ' #2e3440 ',
                  '--unknown-token': '#ffffff',
                  '--accent-color': 'url(https://evil.test)',
                  '--space-2': '8px',
                },
              },
              {
                id: 'empty-after-filter',
                name: 'Invalid Only',
                base: 'light',
                tokens: {
                  '--unknown-token': '#fff',
                  '--text-primary': 'expression(1)',
                },
              },
            ],
          },
        },
      },
      {
        id: 'com.example.disabled',
        enabled: false,
        manifest: {
          name: 'Disabled Pack',
          ui: {
            themes: [
              {
                id: 'disabled-light',
                name: 'Disabled Light',
                base: 'light',
                tokens: { '--bg-primary': '#ffffff' },
              },
            ],
          },
        },
      },
    ]);

    expect(listener).toHaveBeenCalledTimes(1);
    const snapshot = getPluginThemesSnapshot();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]).toEqual({
      key: 'com.example.theme/nord-dark',
      pluginId: 'com.example.theme',
      pluginName: 'Nord Pack',
      id: 'nord-dark',
      name: 'Nord Dark',
      base: 'dark',
      tokens: {
        '--bg-primary': '#2e3440',
        '--space-2': '8px',
      },
    });
    expect(findPluginTheme('com.example.theme/nord-dark')?.name).toBe('Nord Dark');
    expect(findPluginTheme('com.example.disabled/disabled-light')).toBeNull();

    // Disabling plugin purges its themes
    rebuildPluginThemes([
      {
        id: 'com.example.theme',
        enabled: false,
        manifest: {
          name: 'Nord Pack',
          ui: {
            themes: [
              {
                id: 'nord-dark',
                name: 'Nord Dark',
                base: 'dark',
                tokens: { '--bg-primary': '#2e3440' },
              },
            ],
          },
        },
      },
    ]);
    expect(getPluginThemesSnapshot()).toHaveLength(0);
    expect(findPluginTheme('com.example.theme/nord-dark')).toBeNull();
    unsub();
  });
});

describe('ThemeProvider plugin theme application & cleanup', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    resetPluginThemesForTest();
    resetStoresForTests();
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.style.cssText = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.style.cssText = '';
  });

  it('applies base data-theme and tokens, cleans up stale tokens on switch, disable, and unmount', () => {
    rebuildPluginThemes([
      {
        id: 'pack.a',
        enabled: true,
        manifest: {
          name: 'Pack A',
          ui: {
            themes: [
              {
                id: 'solar-light',
                name: 'Solar Light',
                base: 'light',
                tokens: {
                  '--bg-primary': '#fdf6e3',
                  '--accent-color': '#268bd2',
                },
              },
              {
                id: 'midnight',
                name: 'Midnight',
                base: 'dark',
                tokens: {
                  '--bg-primary': '#0b0e14',
                },
              },
            ],
          },
        },
      },
    ]);

    act(() => {
      useAppStore.getState().setConfig({ theme: 'dark', pluginThemeId: 'pack.a/solar-light' });
      root.render(createElement(ThemeProvider, null, createElement('div')));
    });

    const docStyle = document.documentElement.style;
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(docStyle.getPropertyValue('--bg-primary')).toBe('#fdf6e3');
    expect(docStyle.getPropertyValue('--accent-color')).toBe('#268bd2');

    // Switch to another plugin theme without --accent-color; stale token must be removed
    act(() => {
      useAppStore.getState().setConfig({ pluginThemeId: 'pack.a/midnight' });
    });

    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(docStyle.getPropertyValue('--bg-primary')).toBe('#0b0e14');
    expect(docStyle.getPropertyValue('--accent-color')).toBe('');

    // Disable the plugin -> falls back to built-in theme and removes tokens
    act(() => {
      useAppStore.getState().setConfig({ theme: 'light' });
      rebuildPluginThemes([
        {
          id: 'pack.a',
          enabled: false,
          manifest: {
            name: 'Pack A',
            ui: {
              themes: [
                {
                  id: 'midnight',
                  name: 'Midnight',
                  base: 'dark',
                  tokens: { '--bg-primary': '#0b0e14' },
                },
              ],
            },
          },
        },
      ]);
    });

    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(docStyle.getPropertyValue('--bg-primary')).toBe('');
  });

  it('invalidates persisted plugin theme when installGeneration changes', () => {
    rebuildPluginThemes([
      {
        id: 'pack.gen',
        installGeneration: 'gen-1',
        enabled: true,
        manifest: {
          name: 'Gen Pack',
          ui: {
            themes: [
              {
                id: 'ocean',
                name: 'Ocean',
                base: 'dark',
                tokens: { '--bg-primary': '#0a192f' },
              },
            ],
          },
        },
      },
    ]);

    act(() => {
      useAppStore.getState().setConfig({
        theme: 'light',
        pluginThemeId: 'pack.gen/ocean',
        pluginThemeGeneration: 'gen-1',
      });
      root.render(createElement(ThemeProvider, null, createElement('div')));
    });

    const docStyle = document.documentElement.style;
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(docStyle.getPropertyValue('--bg-primary')).toBe('#0a192f');

    // Reinstalling the same plugin ID with a new generation must NOT silently apply new tokens
    act(() => {
      rebuildPluginThemes([
        {
          id: 'pack.gen',
          installGeneration: 'gen-2',
          enabled: true,
          manifest: {
            name: 'Gen Pack',
            ui: {
              themes: [
                {
                  id: 'ocean',
                  name: 'Ocean v2',
                  base: 'dark',
                  tokens: { '--bg-primary': '#ff0000' },
                },
              ],
            },
          },
        },
      ]);
    });

    expect(findPluginTheme('pack.gen/ocean', 'gen-1')).toBeNull();
    expect(findPluginTheme('pack.gen/ocean', 'gen-2')?.tokens['--bg-primary']).toBe('#ff0000');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(docStyle.getPropertyValue('--bg-primary')).toBe('');
  });
});
