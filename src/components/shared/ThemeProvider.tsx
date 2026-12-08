import React, { useEffect, useRef, useSyncExternalStore } from 'react';
import { useAppStore } from '../../stores/useAppStore';
import { fileService } from '../../services/tauri';
import { CONFIG_BOUNDS } from '../../utils/bounds';
import {
  findPluginTheme,
  getPluginThemesSnapshot,
  subscribePluginThemes,
} from '../../utils/pluginThemeRegistry';

/** 把已在 store 里的值收敛到配置边界（来源见 `CONFIG_BOUNDS`，与设置页同一张表）。 */
function clampToBounds(value: number, bounds: readonly [number, number]): number {
  return Math.max(bounds[0], Math.min(bounds[1], value));
}

/**
 * Applies presentation concerns to `<html>`:
 *  - theme (`dark` / `light` / `system` via matchMedia) as `data-theme`
 *  - user-configured font families + sizes as CSS variables
 *
 * Power management (preventScreenOff / preventSleep) intentionally lives in
 * `usePowerManagement` — call it at the app root instead.
 */
const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const theme = useAppStore((s) => s.config.theme);
  const pluginThemeId = useAppStore((s) => s.config.pluginThemeId ?? null);
  const pluginThemeGeneration = useAppStore((s) => s.config.pluginThemeGeneration ?? null);
  useSyncExternalStore(subscribePluginThemes, getPluginThemesSnapshot);
  const activePluginTheme = findPluginTheme(pluginThemeId, pluginThemeGeneration);
  const appliedTokensRef = useRef<string[]>([]);
  const terminalFontSize = useAppStore((s) => s.config.terminalFontSize);
  const terminalFont = useAppStore((s) => s.config.terminalFont);
  const uiFont = useAppStore((s) => s.config.uiFont);
  const uiFontSize = useAppStore((s) => s.config.uiFontSize);
  const backgroundImage = useAppStore((s) => s.config.backgroundImage);
  const backgroundImageEnabled = useAppStore((s) => s.config.backgroundImageEnabled);
  const backgroundImageOpacity = useAppStore((s) => s.config.backgroundImageOpacity);
  const backgroundImageBlur = useAppStore((s) => s.config.backgroundImageBlur);

  useEffect(() => {
    const root = document.documentElement;
    for (const token of appliedTokensRef.current) {
      root.style.removeProperty(token);
    }
    appliedTokensRef.current = [];

    if (activePluginTheme) {
      root.setAttribute('data-theme', activePluginTheme.base);
      const applied: string[] = [];
      for (const [token, value] of Object.entries(activePluginTheme.tokens)) {
        root.style.setProperty(token, value);
        applied.push(token);
      }
      appliedTokensRef.current = applied;
      return () => {
        for (const token of appliedTokensRef.current) {
          root.style.removeProperty(token);
        }
        appliedTokensRef.current = [];
      };
    }

    if (theme === 'system') {
      const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      const applySystemTheme = () => {
        root.setAttribute('data-theme', mediaQuery.matches ? 'dark' : 'light');
      };
      applySystemTheme();
      mediaQuery.addEventListener('change', applySystemTheme);
      return () => mediaQuery.removeEventListener('change', applySystemTheme);
    } else {
      root.setAttribute('data-theme', theme);
    }
  }, [theme, activePluginTheme]);

  useEffect(() => {
    document.documentElement.style.setProperty('--font-size-terminal', `${terminalFontSize}px`);
    document.documentElement.style.setProperty('--font-terminal', terminalFont);
    document.documentElement.style.setProperty('--font-size-ui', `${uiFontSize}px`);
    document.documentElement.style.setProperty('--font-ui', uiFont);
  }, [terminalFontSize, terminalFont, uiFontSize, uiFont]);

  // 不透明度 / 模糊度只改 CSS 变量：与读图分离，连续拖动滑块不会反复读盘
  //（每次读盘是 20MB 上限的 IO）。
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--app-bg-opacity', String(clampToBounds(backgroundImageOpacity, CONFIG_BOUNDS.backgroundImageOpacity) / 100));
    root.style.setProperty('--app-bg-blur', `${clampToBounds(backgroundImageBlur, CONFIG_BOUNDS.backgroundImageBlur)}px`);
  }, [backgroundImageOpacity, backgroundImageBlur]);

  // 自定义背景图（issue #13）：把配置映射到 CSS 变量 + html[data-app-bg] 门控。
  // 图片经后端 read_image_data_url 读为 base64 data URL（dev/prod 一致，无需 asset protocol）；
  // 异步读取期间以 cancelled 防竞态。
  useEffect(() => {
    const root = document.documentElement;
    let cancelled = false;
    const active = backgroundImageEnabled && backgroundImage !== '';
    if (!active) {
      root.removeAttribute('data-app-bg');
      root.style.removeProperty('--app-bg-image');
      return undefined;
    }
    root.setAttribute('data-app-bg', 'on');
    fileService
      .readImageDataUrl(backgroundImage)
      .then((dataUrl) => {
        if (cancelled) return;
        if (!dataUrl) {
          root.style.removeProperty('--app-bg-image');
          return;
        }
        root.style.setProperty('--app-bg-image', `url("${dataUrl}")`);
      })
      .catch(() => {
        if (!cancelled) root.style.removeProperty('--app-bg-image');
      });
    return () => {
      cancelled = true;
    };
  }, [backgroundImage, backgroundImageEnabled]);

  return <>{children}</>;
};

export default ThemeProvider;
