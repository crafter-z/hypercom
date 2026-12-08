/**
 * pluginThemeRegistry — 插件声明式设计 token 主题注册表（P1）
 *
 * 仅接受白名单内的设计 token，并在前端再次校验 token 值语法（纵深防御），
 * 供 `ThemeProvider` 与 `GeneralSettings` 订阅使用。
 *
 * 模块单例 + 订阅通知（无 store 依赖）。
 */
import type { PluginUiTheme } from '../types';

/** 与 `src-tauri/src/plugin/mod.rs` `ALLOWED_THEME_TOKENS` 严格对齐的 42 个安全 token 白名单。 */
export const ALLOWED_PLUGIN_THEME_TOKENS: ReadonlySet<string> = new Set([
  '--bg-primary',
  '--bg-secondary',
  '--bg-tertiary',
  '--bg-elevated',
  '--bg-hover',
  '--bg-active',
  '--bg-input',
  '--bg-border',
  '--bg-titlebar',
  '--bg-sidebar',
  '--bg-panel',
  '--bg-dialog',
  '--bg-dialog-muted',
  '--accent-color',
  '--accent-emphasis',
  '--accent-emphasis-hover',
  '--text-primary',
  '--text-secondary',
  '--text-tertiary',
  '--text-active',
  '--text-link',
  '--text-error',
  '--text-warning',
  '--text-success',
  '--text-on-accent',
  '--status-connected',
  '--status-connecting',
  '--status-disconnected',
  '--status-error',
  '--terminal-tx-color',
  '--terminal-rx-color',
  '--terminal-tool-color',
  '--terminal-tool-stderr-color',
  '--border-color',
  '--border-subtle',
  '--border-radius',
  '--radius-sm',
  '--radius-lg',
  '--space-1',
  '--space-2',
  '--space-3',
  '--space-4',
]);

const MAX_THEMES_PER_PLUGIN = 8;
const MAX_THEME_TOKEN_VALUE_LEN = 64;
const THEME_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_CSS_CHARS_RE = /[\u0000-\u001f\u007f;{}\\]/;
const CSS_NUMBER_RE = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function isDimensionToken(key: string): boolean {
  return (
    key === '--border-radius'
    || key === '--radius-sm'
    || key === '--radius-lg'
    || key.startsWith('--space-')
  );
}

function isBoundedCssNumber(num: string, max: number): boolean {
  if (!CSS_NUMBER_RE.test(num)) return false;
  const parsed = Number(num);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= max;
}

function isSafeFunctionalColor(lowerTrimmed: string): boolean {
  const prefixes = ['rgba(', 'rgb(', 'hsla(', 'hsl('] as const;
  let inner: string | null = null;
  for (const prefix of prefixes) {
    if (lowerTrimmed.startsWith(prefix) && lowerTrimmed.endsWith(')')) {
      inner = lowerTrimmed.slice(prefix.length, -1);
      break;
    }
  }
  if (inner === null) return false;

  let i = 0;
  let hasDigit = false;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch >= '0' && ch <= '9') {
      hasDigit = true;
      i += 1;
    } else if (
      ch === ' '
      || ch === ','
      || ch === '.'
      || ch === '%'
      || ch === '/'
      || ch === '-'
      || ch === '+'
    ) {
      i += 1;
    } else if (
      inner.startsWith('deg', i)
      && i > 0
      && inner[i - 1] >= '0'
      && inner[i - 1] <= '9'
      && (i + 3 >= inner.length || !/[a-z0-9]/i.test(inner[i + 3]))
    ) {
      i += 3;
    } else {
      return false;
    }
  }
  return hasDigit;
}

/**
 * 纵深防御：前端再次校验主题 token 值（防 CSS 注入，限定合法尺寸或颜色语法）。
 */
export function isSafeThemeTokenValue(key: string, value: string): boolean {
  if (typeof key !== 'string' || typeof value !== 'string') return false;
  if (!ALLOWED_PLUGIN_THEME_TOKENS.has(key)) return false;

  const trimmed = value.trim();
  if (trimmed.length === 0 || value.length > MAX_THEME_TOKEN_VALUE_LEN) return false;
  if (UNSAFE_CSS_CHARS_RE.test(value)) return false;

  const lower = trimmed.toLowerCase();
  if (
    lower.includes('url')
    || lower.includes('expression')
    || lower.includes('import')
    || lower.includes('javascript:')
  ) {
    return false;
  }

  if (isDimensionToken(key)) {
    if (trimmed === '0') return true;
    if (trimmed.endsWith('px')) {
      return isBoundedCssNumber(trimmed.slice(0, -2), 48);
    }
    if (trimmed.endsWith('rem')) {
      return isBoundedCssNumber(trimmed.slice(0, -3), 3);
    }
    return false;
  }

  if (trimmed.startsWith('#')) {
    return HEX_COLOR_RE.test(trimmed);
  }
  return isSafeFunctionalColor(lower);
}

export interface RegisteredPluginTheme {
  /** Composite key: `${pluginId}/${id}` */
  key: string;
  pluginId: string;
  installGeneration?: string;
  pluginName: string;
  id: string;
  name: string;
  base: 'dark' | 'light';
  tokens: Record<string, string>;
}

let snapshot: readonly RegisteredPluginTheme[] = [];
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export function rebuildPluginThemes(
  views: Array<{
    id: string;
    installGeneration?: string;
    enabled: boolean;
    manifest: { name?: string; ui?: { themes?: PluginUiTheme[] } | null } | null;
  }>,
): void {
  const next: RegisteredPluginTheme[] = [];

  for (const view of views) {
    if (!view.enabled || !view.manifest?.ui?.themes) continue;
    const pluginName = view.manifest.name?.trim() || view.id;
    const seenIds = new Set<string>();
    let countForPlugin = 0;

    for (const theme of view.manifest.ui.themes) {
      if (countForPlugin >= MAX_THEMES_PER_PLUGIN) break;
      if (typeof theme?.id !== 'string' || !THEME_ID_RE.test(theme.id)) continue;
      if (seenIds.has(theme.id)) continue;
      if (typeof theme.name !== 'string') continue;
      const trimmedName = theme.name.trim();
      if (trimmedName.length === 0 || [...trimmedName].length > 64) continue;
      if (theme.base !== 'dark' && theme.base !== 'light') continue;
      if (!theme.tokens || typeof theme.tokens !== 'object' || Array.isArray(theme.tokens)) continue;

      const validTokens: Record<string, string> = {};
      for (const [tokenKey, tokenValue] of Object.entries(theme.tokens)) {
        if (!ALLOWED_PLUGIN_THEME_TOKENS.has(tokenKey)) continue;
        if (typeof tokenValue !== 'string' || !isSafeThemeTokenValue(tokenKey, tokenValue)) continue;
        validTokens[tokenKey] = tokenValue.trim();
      }

      if (Object.keys(validTokens).length === 0) continue;

      seenIds.add(theme.id);
      countForPlugin += 1;
      next.push({
        key: `${view.id}/${theme.id}`,
        pluginId: view.id,
        ...(view.installGeneration ? { installGeneration: view.installGeneration } : {}),
        pluginName,
        id: theme.id,
        name: trimmedName,
        base: theme.base,
        tokens: validTokens,
      });
    }
  }

  snapshot = next;
  notifyListeners();
}

export function getPluginThemesSnapshot(): readonly RegisteredPluginTheme[] {
  return snapshot;
}

export function findPluginTheme(key: string | null | undefined, generation?: string | null): RegisteredPluginTheme | null {
  if (!key) return null;
  return snapshot.find((theme) => theme.key === key && (generation === undefined || (theme.installGeneration ?? '') === (generation ?? ''))) ?? null;
}

export function subscribePluginThemes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetPluginThemesForTest(): void {
  snapshot = [];
  listeners.clear();
}
