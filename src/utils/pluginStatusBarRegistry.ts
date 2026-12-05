/**
 * pluginStatusBarRegistry — 插件状态栏项注册表（P1）
 *
 * 同时支持 manifest 声明式 `ui.statusItems` 与运行时 `ui.statusBar.set` /
 * `ui.statusBar.remove` 动态更新；同一插件合计最多保留 8 项。
 *
 * 模块单例 + 订阅通知（无 store / pluginHost 依赖）。
 */
import type { PluginUiStatusItem } from '../types';
import { safeCssColor } from './cssColor';

export const MAX_STATUS_ITEMS_PER_PLUGIN = 8;
export const MAX_STATUS_TEXT_CHARS = 64;
export const MAX_STATUS_TOOLTIP_CHARS = 256;

const MAX_ICON_CHARS = 64;
const STATUS_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const SEMANTIC_COLORS = new Set(['accent', 'success', 'warning', 'error', 'muted']);

export interface RegisteredStatusBarItem {
  key: string; // `${pluginId}:${id}`
  pluginId: string;
  pluginName: string;
  id: string;
  text: string;
  tooltip?: string;
  icon?: string;
  /** Semantic token ('accent'|'success'|'warning'|'error'|'muted') or validated CSS color */
  color?: string;
  colorKind?: 'semantic' | 'css';
  alignment: 'left' | 'right';
  priority: number;
  clickable: boolean;
}

export interface PluginStatusBarSnapshot {
  left: readonly RegisteredStatusBarItem[];
  right: readonly RegisteredStatusBarItem[];
}

const manifestItemsByPlugin = new Map<string, Map<string, RegisteredStatusBarItem>>();
const runtimeItemsByPlugin = new Map<string, Map<string, RegisteredStatusBarItem>>();

let snapshot: PluginStatusBarSnapshot = { left: [], right: [] };
const listeners = new Set<() => void>();
let clickDispatcher: ((pluginId: string, itemId: string) => void) | null = null;

function stripControlChars(value: string): string {
  return value.replace(CONTROL_CHARS_RE, '');
}

function parseColor(raw: unknown): { color?: string; colorKind?: 'semantic' | 'css' } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'string') {
    throw new Error('Status bar item color must be a string');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return {};
  if (SEMANTIC_COLORS.has(trimmed)) {
    return { color: trimmed, colorKind: 'semantic' };
  }
  const safe = safeCssColor(trimmed);
  if (!safe) {
    throw new Error(`Invalid status bar item color: ${trimmed}`);
  }
  return { color: safe, colorKind: 'css' };
}

function validateAndNormalizeStatusItem(
  pluginId: string,
  pluginName: string,
  raw: unknown,
): RegisteredStatusBarItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Status bar item must be an object');
  }
  const input = raw as Record<string, unknown>;

  if (typeof input.id !== 'string' || !STATUS_ID_RE.test(input.id)) {
    throw new Error('Status bar item id must be 1..=64 ASCII alphanumeric, "-" or "_" characters');
  }

  if (typeof input.text !== 'string') {
    throw new Error(`Status bar item "${input.id}" text must be a string`);
  }
  const text = stripControlChars(input.text).trim();
  if (text.length === 0 || [...text].length > MAX_STATUS_TEXT_CHARS) {
    throw new Error(
      `Status bar item "${input.id}" text must be 1..=${MAX_STATUS_TEXT_CHARS} characters`,
    );
  }

  let tooltip: string | undefined;
  if (input.tooltip !== undefined && input.tooltip !== null) {
    if (typeof input.tooltip !== 'string') {
      throw new Error(`Status bar item "${input.id}" tooltip must be a string`);
    }
    const cleanTooltip = stripControlChars(input.tooltip).trim();
    if ([...cleanTooltip].length > MAX_STATUS_TOOLTIP_CHARS) {
      throw new Error(
        `Status bar item "${input.id}" tooltip exceeds ${MAX_STATUS_TOOLTIP_CHARS} characters`,
      );
    }
    if (cleanTooltip.length > 0) tooltip = cleanTooltip;
  }

  let icon: string | undefined;
  if (input.icon !== undefined && input.icon !== null) {
    if (typeof input.icon !== 'string') {
      throw new Error(`Status bar item "${input.id}" icon must be a string`);
    }
    const cleanIcon = stripControlChars(input.icon).trim();
    if ([...cleanIcon].length > MAX_ICON_CHARS) {
      throw new Error(`Status bar item "${input.id}" icon exceeds ${MAX_ICON_CHARS} characters`);
    }
    if (cleanIcon.length > 0) icon = cleanIcon;
  }

  const { color, colorKind } = parseColor(input.color);

  let alignment: 'left' | 'right' = 'right';
  if (input.alignment !== undefined && input.alignment !== null) {
    if (input.alignment !== 'left' && input.alignment !== 'right') {
      throw new Error(`Status bar item "${input.id}" alignment must be "left" or "right"`);
    }
    alignment = input.alignment;
  }

  let priority = 0;
  if (input.priority !== undefined && input.priority !== null) {
    if (typeof input.priority !== 'number' || !Number.isInteger(input.priority)) {
      throw new Error(`Status bar item "${input.id}" priority must be a finite integer`);
    }
    priority = input.priority;
  }

  let clickable = false;
  if (input.clickable !== undefined && input.clickable !== null) {
    if (typeof input.clickable !== 'boolean') {
      throw new Error(`Status bar item "${input.id}" clickable must be a boolean`);
    }
    clickable = input.clickable;
  }

  return {
    key: `${pluginId}:${input.id}`,
    pluginId,
    pluginName,
    id: input.id,
    text,
    tooltip,
    icon,
    color,
    colorKind,
    alignment,
    priority,
    clickable,
  };
}

function compareItems(a: RegisteredStatusBarItem, b: RegisteredStatusBarItem): number {
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.pluginId !== b.pluginId) return a.pluginId < b.pluginId ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

function rebuildSnapshotAndNotify(): void {
  const left: RegisteredStatusBarItem[] = [];
  const right: RegisteredStatusBarItem[] = [];

  const allPluginIds = new Set<string>([
    ...manifestItemsByPlugin.keys(),
    ...runtimeItemsByPlugin.keys(),
  ]);

  for (const pluginId of allPluginIds) {
    const merged = new Map<string, RegisteredStatusBarItem>();
    const manifestMap = manifestItemsByPlugin.get(pluginId);
    if (manifestMap) {
      for (const [id, item] of manifestMap) {
        merged.set(id, item);
      }
    }
    const runtimeMap = runtimeItemsByPlugin.get(pluginId);
    if (runtimeMap) {
      for (const [id, item] of runtimeMap) {
        merged.set(id, item);
      }
    }
    for (const item of merged.values()) {
      if (item.alignment === 'left') {
        left.push(item);
      } else {
        right.push(item);
      }
    }
  }

  left.sort(compareItems);
  right.sort(compareItems);
  snapshot = { left, right };
  for (const listener of listeners) listener();
}

export function rebuildPluginManifestStatusItems(
  views: Array<{
    id: string;
    enabled: boolean;
    manifest: { name?: string; ui?: { statusItems?: PluginUiStatusItem[] } | null } | null;
  }>,
): void {
  manifestItemsByPlugin.clear();
  const enabledPlugins = new Set<string>();

  for (const view of views) {
    if (!view.enabled) continue;
    enabledPlugins.add(view.id);
    const rawItems = view.manifest?.ui?.statusItems;
    if (!rawItems || rawItems.length === 0) continue;

    const pluginName = view.manifest?.name?.trim() || view.id;
    const itemMap = new Map<string, RegisteredStatusBarItem>();
    for (const rawItem of rawItems) {
      if (itemMap.size >= MAX_STATUS_ITEMS_PER_PLUGIN) break;
      try {
        const parsed = validateAndNormalizeStatusItem(view.id, pluginName, rawItem);
        if (!itemMap.has(parsed.id)) {
          itemMap.set(parsed.id, parsed);
        }
      } catch {
        // Ignore malformed manifest entries defensively; backend already validates manifests.
      }
    }
    if (itemMap.size > 0) {
      manifestItemsByPlugin.set(view.id, itemMap);
    }
  }

  for (const pluginId of [...runtimeItemsByPlugin.keys()]) {
    if (!enabledPlugins.has(pluginId)) {
      runtimeItemsByPlugin.delete(pluginId);
    }
  }

  rebuildSnapshotAndNotify();
}

export function setPluginRuntimeStatusItem(
  pluginId: string,
  pluginName: string,
  args: unknown,
): RegisteredStatusBarItem {
  const item = validateAndNormalizeStatusItem(pluginId, pluginName || pluginId, args);

  const manifestMap = manifestItemsByPlugin.get(pluginId);
  let runtimeMap = runtimeItemsByPlugin.get(pluginId);

  const combinedIds = new Set<string>();
  if (manifestMap) {
    for (const id of manifestMap.keys()) combinedIds.add(id);
  }
  if (runtimeMap) {
    for (const id of runtimeMap.keys()) combinedIds.add(id);
  }

  if (!combinedIds.has(item.id) && combinedIds.size >= MAX_STATUS_ITEMS_PER_PLUGIN) {
    throw new Error(
      `Plugin "${pluginId}" exceeded maximum of ${MAX_STATUS_ITEMS_PER_PLUGIN} status bar items`,
    );
  }

  if (!runtimeMap) {
    runtimeMap = new Map();
    runtimeItemsByPlugin.set(pluginId, runtimeMap);
  }
  runtimeMap.set(item.id, item);

  rebuildSnapshotAndNotify();
  return item;
}

export function removePluginRuntimeStatusItem(pluginId: string, id: string): boolean {
  const runtimeMap = runtimeItemsByPlugin.get(pluginId);
  if (!runtimeMap || !runtimeMap.has(id)) return false;

  runtimeMap.delete(id);
  if (runtimeMap.size === 0) {
    runtimeItemsByPlugin.delete(pluginId);
  }
  rebuildSnapshotAndNotify();
  return true;
}

export function clearPluginRuntimeStatusItems(pluginId: string): void {
  if (!runtimeItemsByPlugin.has(pluginId)) return;
  runtimeItemsByPlugin.delete(pluginId);
  rebuildSnapshotAndNotify();
}

export function getPluginStatusBarSnapshot(): PluginStatusBarSnapshot {
  return snapshot;
}

export function subscribePluginStatusBar(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function registerStatusBarClickDispatcher(
  fn: ((pluginId: string, itemId: string) => void) | null,
): void {
  clickDispatcher = fn;
}

export function dispatchPluginStatusBarClick(pluginId: string, itemId: string): void {
  clickDispatcher?.(pluginId, itemId);
}

export function resetPluginStatusBarForTest(): void {
  manifestItemsByPlugin.clear();
  runtimeItemsByPlugin.clear();
  snapshot = { left: [], right: [] };
  listeners.clear();
  clickDispatcher = null;
}
