import type { AppConfig, PortToolConfig } from '../types';
import { migrateLegacyFontConfig } from './fontDefaults';

export const LOGGING_CONFIG_KEYS = [
  'autoSaveLog',
  'logDirectory',
  'logFilenameFormat',
  'logFormat',
  'logEncoding',
  'logSplitEnabled',
  'logSplitSizeMb',
  'logIncludeTimestamp',
  'logIncludeDirection',
  'logSubdirMode',
  'logNewFilePerSession',
] as const satisfies ReadonlyArray<keyof AppConfig>;

export const GENERAL_DISPLAY_CONFIG_KEYS = [
  'closeBehavior',
  'maxDisplayLines',
  'language',
  'theme',
  'preventScreenOff',
  'preventSleep',
  'autoReconnect',
  'maxRetries',
  'terminalFont',
  'terminalFontSize',
  'uiFont',
  'uiFontSize',
  'uiScalePercent',
  'backgroundImage',
  'backgroundImageEnabled',
  'backgroundImageOpacity',
  'backgroundImageBlur',
  'defaultBaudRates',
  'defaultLineEnding',
  'sendPrefix',
  'showPortType',
  'sendOnEnter',
  'clearSendInputAfterSend',
  'quickSendInlineCount',
  'ignoreEmptyChars',
  'fileSendChunkSize',
  'fileSendDelayMs',
  'flowPulseMs',
  'ttyScrollback',
  'timestampMode',
  'timestampFormat',
  'restoreSession',
  'diagLogEnabled',
  'updateCheckMode',
  'pluginProxy',
  'pluginProxyEnabled',
  'pluginMarketplaceUrl',
  'pluginThemeId',
  'pluginThemeGeneration',
  'rightDockView',
  'quickSendView',
] as const satisfies ReadonlyArray<keyof AppConfig>;

export const BACKUP_IMPORT_CATEGORIES = [
  'generalDisplay',
  'logging',
  'highlightRuleSets',
  'sendCommandSets',
  'protocolTemplates',
  'triggerRules',
  'portPresets',
  'portToolConfigs',
  'portGroupsAndMeta',
  'pluginConfigs',
] as const;

export type BackupImportCategory = (typeof BACKUP_IMPORT_CATEGORIES)[number];
export type BackupImportSelection = Record<BackupImportCategory, boolean>;
export type EntityImportStrategy = 'merge' | 'replace';

export interface CategorySummary {
  present: boolean;
  count: number;
}

export type ConfigBundleSummary = Record<BackupImportCategory, CategorySummary>;

const ENTITY_ARRAY_CATEGORIES = [
  'highlightRuleSets',
  'sendCommandSets',
  'protocolTemplates',
  'triggerRules',
  'portPresets',
] as const;

function cloneValue<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}

function mergeByKey<T>(
  existing: readonly T[],
  incoming: readonly T[],
  keyOf: (item: T) => string,
): T[] {
  const next = existing.map((item) => cloneValue(item));
  const indexByKey = new Map<string, number>();
  next.forEach((item, index) => {
    indexByKey.set(keyOf(item), index);
  });
  for (const item of incoming) {
    const key = keyOf(item);
    const existingIndex = indexByKey.get(key);
    if (existingIndex !== undefined) {
      next[existingIndex] = cloneValue(item);
    } else {
      indexByKey.set(key, next.length);
      next.push(cloneValue(item));
    }
  }
  return next;
}

function mergePortToolConfigs(
  existing: readonly PortToolConfig[],
  incoming: readonly PortToolConfig[],
): PortToolConfig[] {
  const next = existing.map((item) => cloneValue(item));
  const byId = new Map<string, number>();
  const byPortId = new Map<string, number>();
  next.forEach((item, index) => {
    byId.set(item.id, index);
    byPortId.set(item.portId, index);
  });
  for (const item of incoming) {
    const existingIndex = byId.get(item.id) ?? byPortId.get(item.portId);
    const copy = cloneValue(item);
    if (existingIndex !== undefined) {
      const prior = next[existingIndex];
      if (prior.id !== copy.id) byId.delete(prior.id);
      if (prior.portId !== copy.portId) byPortId.delete(prior.portId);
      next[existingIndex] = copy;
      byId.set(copy.id, existingIndex);
      byPortId.set(copy.portId, existingIndex);
    } else {
      const index = next.length;
      next.push(copy);
      byId.set(copy.id, index);
      byPortId.set(copy.portId, index);
    }
  }
  return next;
}

/** Summarize which backup categories exist in an imported config object and their item counts. */
export function summarizeConfigBundle(imported: Partial<AppConfig>): ConfigBundleSummary {
  const generalCount = GENERAL_DISPLAY_CONFIG_KEYS.reduce(
    (count, key) => count + (imported[key] !== undefined ? 1 : 0),
    0,
  );
  const loggingCount = LOGGING_CONFIG_KEYS.reduce(
    (count, key) => count + (imported[key] !== undefined ? 1 : 0),
    0,
  );
  const hasGroups = Array.isArray(imported.portGroups);
  const hasMeta = Array.isArray(imported.portMeta);
  return {
    generalDisplay: { present: generalCount > 0, count: generalCount },
    logging: { present: loggingCount > 0, count: loggingCount },
    highlightRuleSets: {
      present: Array.isArray(imported.highlightRuleSets),
      count: Array.isArray(imported.highlightRuleSets) ? imported.highlightRuleSets.length : 0,
    },
    sendCommandSets: {
      present: Array.isArray(imported.sendCommandSets),
      count: Array.isArray(imported.sendCommandSets) ? imported.sendCommandSets.length : 0,
    },
    protocolTemplates: {
      present: Array.isArray(imported.protocolTemplates),
      count: Array.isArray(imported.protocolTemplates) ? imported.protocolTemplates.length : 0,
    },
    triggerRules: {
      present: Array.isArray(imported.triggerRules),
      count: Array.isArray(imported.triggerRules) ? imported.triggerRules.length : 0,
    },
    portPresets: {
      present: Array.isArray(imported.portPresets),
      count: Array.isArray(imported.portPresets) ? imported.portPresets.length : 0,
    },
    portToolConfigs: {
      present: Array.isArray(imported.portToolConfigs),
      count: Array.isArray(imported.portToolConfigs) ? imported.portToolConfigs.length : 0,
    },
    portGroupsAndMeta: {
      present: hasGroups || hasMeta,
      count:
        (hasGroups ? imported.portGroups!.length : 0) +
        (hasMeta ? imported.portMeta!.length : 0),
    },
    pluginConfigs: {
      present: Array.isArray(imported.pluginConfigs),
      count: Array.isArray(imported.pluginConfigs) ? imported.pluginConfigs.length : 0,
    },
  };
}

/** Build the default selection map (all categories present in the bundle enabled). */
export function createDefaultImportSelection(summary: ConfigBundleSummary): BackupImportSelection {
  return {
    generalDisplay: summary.generalDisplay.present,
    logging: summary.logging.present,
    highlightRuleSets: summary.highlightRuleSets.present,
    sendCommandSets: summary.sendCommandSets.present,
    protocolTemplates: summary.protocolTemplates.present,
    triggerRules: summary.triggerRules.present,
    portPresets: summary.portPresets.present,
    portToolConfigs: summary.portToolConfigs.present,
    portGroupsAndMeta: summary.portGroupsAndMeta.present,
    pluginConfigs: summary.pluginConfigs.present,
  };
}

/** Build a merged `AppConfig` from persisted state, imported bundle, selected categories, and strategy. */
export function buildMergedImportConfig(
  current: AppConfig,
  imported: Partial<AppConfig>,
  selection: BackupImportSelection,
  strategy: EntityImportStrategy,
): AppConfig {
  let next: AppConfig = cloneValue(current);
  const target = next as unknown as Record<string, unknown>;
  const source = imported as unknown as Record<string, unknown>;

  if (selection.generalDisplay) {
    for (const key of GENERAL_DISPLAY_CONFIG_KEYS) {
      if (source[key] !== undefined) {
        target[key] = cloneValue(source[key]);
      }
    }
  }

  if (selection.logging) {
    for (const key of LOGGING_CONFIG_KEYS) {
      if (source[key] !== undefined) {
        target[key] = cloneValue(source[key]);
      }
    }
  }

  for (const key of ENTITY_ARRAY_CATEGORIES) {
    if (!selection[key]) continue;
    const incoming = imported[key];
    if (!Array.isArray(incoming)) continue;
    const currentList = (next[key] ?? []) as Array<{ id: string }>;
    target[key] = strategy === 'replace'
      ? cloneValue(incoming)
      : mergeByKey(currentList, incoming as Array<{ id: string }>, (item) => item.id);
  }

  if (selection.portToolConfigs && Array.isArray(imported.portToolConfigs)) {
    next.portToolConfigs = strategy === 'replace'
      ? cloneValue(imported.portToolConfigs)
      : mergePortToolConfigs(next.portToolConfigs ?? [], imported.portToolConfigs);
  }

  if (selection.portGroupsAndMeta) {
    if (Array.isArray(imported.portGroups)) {
      next.portGroups = strategy === 'replace'
        ? cloneValue(imported.portGroups)
        : mergeByKey(next.portGroups ?? [], imported.portGroups, (group) => group.id);
    }
    if (Array.isArray(imported.portMeta)) {
      next.portMeta = strategy === 'replace'
        ? cloneValue(imported.portMeta)
        : mergeByKey(next.portMeta ?? [], imported.portMeta, (entry) => entry.portId);
    }
  }

  if (selection.pluginConfigs && Array.isArray(imported.pluginConfigs)) {
    next.pluginConfigs = strategy === 'replace'
      ? cloneValue(imported.pluginConfigs)
      : mergeByKey(next.pluginConfigs ?? [], imported.pluginConfigs, (entry) => entry.id);
  }

  if (selection.generalDisplay) {
    next = migrateLegacyFontConfig(next);
  }

  if (current.revision !== undefined) {
    next.revision = current.revision;
  } else {
    delete next.revision;
  }

  return next;
}
