import { describe, expect, it } from 'vitest';
import { useAppStore } from '../stores/useAppStore';
import type { AppConfig } from '../types';
import {
  buildMergedImportConfig,
  createDefaultImportSelection,
  summarizeConfigBundle,
  type BackupImportSelection,
} from './configBackup';
import { DEFAULT_TERMINAL_FONT, DEFAULT_UI_FONT, LEGACY_TERMINAL_FONT, LEGACY_UI_FONT } from './fontDefaults';

function makeBaseConfig(): AppConfig {
  const base = structuredClone(useAppStore.getInitialState().config);
  return {
    ...base,
    revision: 7,
    theme: 'dark',
    language: 'zh-CN',
    autoSaveLog: true,
    logFormat: 'string',
    highlightRuleSets: [
      { id: 'hl-local', name: 'Local HL', isEnabled: true, rules: [] },
      { id: 'hl-shared', name: 'Local Shared', isEnabled: false, rules: [] },
    ],
    sendCommandSets: [
      { id: 'cmd-local', name: 'Local Cmd', commands: [], isLoop: false, loopDelay: 1000, repeatCount: 0 },
    ],
    protocolTemplates: [
      {
        id: 'proto-local',
        name: 'Local Proto',
        isEnabled: true,
        headerBytes: 'AA',
        lengthFieldOffset: 1,
        lengthFieldSize: 1,
        lengthEndian: 'little',
        lengthAdjust: 0,
        checksumAlgorithm: 'none',
        checksumOffset: 0,
        footerBytes: '55',
        colorHeader: '#fff',
        colorLength: '#fff',
        colorPayload: '#fff',
        colorChecksum: '#fff',
        colorFooter: '#fff',
      },
    ],
    triggerRules: [
      {
        id: 'trg-local',
        name: 'Local Trigger',
        isEnabled: true,
        pattern: 'ERR',
        isRegex: false,
        matchType: 'contains',
        actionType: 'alert',
        actionContent: 'Error',
        actionIsHex: false,
      },
    ],
    portPresets: [
      { id: 'pre-local', name: '115200', baudRate: 115200, dataBits: 8, parity: 'None', stopBits: 'One', handshake: 'None', dtr: false, rts: false },
    ],
    portToolConfigs: [
      { id: 'tool-local', name: 'Local Tool', portId: 'COM1', command: 'flash {port}', workdir: '' },
    ],
    portGroups: [
      { id: 'grp-local', name: 'Lab', isExpanded: true, portIds: ['COM1'], order: 0 },
    ],
    portMeta: [
      { portId: 'COM1', alias: 'Sensor', isHidden: false, mode: 'trx' },
    ],
    pluginConfigs: [
      { id: 'plug-local', installGeneration: 'g1', enabled: true, grantedPermissions: ['serial:read'] },
    ],
  };
}

function emptySelection(): BackupImportSelection {
  return {
    generalDisplay: false,
    logging: false,
    highlightRuleSets: false,
    sendCommandSets: false,
    protocolTemplates: false,
    triggerRules: false,
    portPresets: false,
    portToolConfigs: false,
    portGroupsAndMeta: false,
    pluginConfigs: false,
  };
}

describe('configBackup', () => {
  it('summarizes present categories and item counts accurately', () => {
    const partial: Partial<AppConfig> = {
      theme: 'light',
      uiScalePercent: 125,
      autoSaveLog: false,
      logEncoding: 'GBK',
      highlightRuleSets: [{ id: 'h1', name: 'H1', isEnabled: true, rules: [] }],
      portGroups: [{ id: 'g1', name: 'G1', isExpanded: true, portIds: ['COM2'], order: 0 }],
      portMeta: [
        { portId: 'COM2', alias: 'MCU', isHidden: false },
        { portId: 'COM3', alias: 'GPS', isHidden: true },
      ],
    };

    const summary = summarizeConfigBundle(partial);
    expect(summary.generalDisplay).toEqual({ present: true, count: 2 });
    expect(summary.logging).toEqual({ present: true, count: 2 });
    expect(summary.highlightRuleSets).toEqual({ present: true, count: 1 });
    expect(summary.sendCommandSets).toEqual({ present: false, count: 0 });
    expect(summary.portGroupsAndMeta).toEqual({ present: true, count: 3 });
    expect(summary.pluginConfigs).toEqual({ present: false, count: 0 });

    const defaults = createDefaultImportSelection(summary);
    expect(defaults.generalDisplay).toBe(true);
    expect(defaults.logging).toBe(true);
    expect(defaults.highlightRuleSets).toBe(true);
    expect(defaults.sendCommandSets).toBe(false);
    expect(defaults.portGroupsAndMeta).toBe(true);
    expect(defaults.pluginConfigs).toBe(false);
  });

  it('imports only selected categories and preserves current revision and unselected categories', () => {
    const current = makeBaseConfig();
    const imported: Partial<AppConfig> = {
      revision: 99,
      theme: 'light',
      language: 'en-US',
      autoSaveLog: false,
      logDirectory: 'D:/logs',
      highlightRuleSets: [{ id: 'hl-new', name: 'New HL', isEnabled: true, rules: [] }],
      pluginConfigs: [{ id: 'plug-new', installGeneration: 'g2', enabled: false, grantedPermissions: [] }],
    };

    const selection: BackupImportSelection = {
      ...emptySelection(),
      logging: true,
    };

    const merged = buildMergedImportConfig(current, imported, selection, 'replace');
    expect(merged.revision).toBe(7);
    expect(merged.theme).toBe('dark');
    expect(merged.language).toBe('zh-CN');
    expect(merged.autoSaveLog).toBe(false);
    expect(merged.logDirectory).toBe('D:/logs');
    expect(merged.highlightRuleSets).toEqual(current.highlightRuleSets);
    expect(merged.pluginConfigs).toEqual(current.pluginConfigs);
  });

  it('merges entity collections by id and portMeta by portId without dropping local entries', () => {
    const current = makeBaseConfig();
    const imported: Partial<AppConfig> = {
      highlightRuleSets: [
        { id: 'hl-shared', name: 'Updated Shared', isEnabled: true, rules: [] },
        { id: 'hl-imported', name: 'Imported HL', isEnabled: true, rules: [] },
      ],
      portToolConfigs: [
        { id: 'tool-other', name: 'Updated COM1 Tool', portId: 'COM1', command: 'esptool {port}', workdir: '/tmp' },
        { id: 'tool-new', name: 'COM9 Tool', portId: 'COM9', command: 'openocd {port}', workdir: '' },
      ],
      portGroups: [
        { id: 'grp-local', name: 'Lab Renamed', isExpanded: false, portIds: ['COM1', 'COM2'], order: 1 },
        { id: 'grp-new', name: 'Bench', isExpanded: true, portIds: ['COM3'], order: 2 },
      ],
      portMeta: [
        { portId: 'COM1', alias: 'Sensor v2', isHidden: true, mode: 'tty' },
        { portId: 'COM4', alias: 'Debug', isHidden: false, mode: 'trx' },
      ],
      pluginConfigs: [
        { id: 'plug-local', installGeneration: 'g1', enabled: false, grantedPermissions: ['serial:read', 'serial:write'] },
        { id: 'plug-extra', installGeneration: 'g2', enabled: true, grantedPermissions: [] },
      ],
    };

    const selection: BackupImportSelection = {
      ...emptySelection(),
      highlightRuleSets: true,
      portToolConfigs: true,
      portGroupsAndMeta: true,
      pluginConfigs: true,
    };

    const merged = buildMergedImportConfig(current, imported, selection, 'merge');
    expect(merged.highlightRuleSets.map((item) => [item.id, item.name])).toEqual([
      ['hl-local', 'Local HL'],
      ['hl-shared', 'Updated Shared'],
      ['hl-imported', 'Imported HL'],
    ]);
    expect(merged.portToolConfigs).toEqual([
      { id: 'tool-other', name: 'Updated COM1 Tool', portId: 'COM1', command: 'esptool {port}', workdir: '/tmp' },
      { id: 'tool-new', name: 'COM9 Tool', portId: 'COM9', command: 'openocd {port}', workdir: '' },
    ]);
    expect(merged.portGroups).toEqual([
      { id: 'grp-local', name: 'Lab Renamed', isExpanded: false, portIds: ['COM1', 'COM2'], order: 1 },
      { id: 'grp-new', name: 'Bench', isExpanded: true, portIds: ['COM3'], order: 2 },
    ]);
    expect(merged.portMeta).toEqual([
      { portId: 'COM1', alias: 'Sensor v2', isHidden: true, mode: 'tty' },
      { portId: 'COM4', alias: 'Debug', isHidden: false, mode: 'trx' },
    ]);
    expect(merged.pluginConfigs).toEqual([
      { id: 'plug-local', installGeneration: 'g1', enabled: false, grantedPermissions: ['serial:read', 'serial:write'] },
      { id: 'plug-extra', installGeneration: 'g2', enabled: true, grantedPermissions: [] },
    ]);
  });

  it('replaces selected collections when strategy is replace and upgrades legacy font pair', () => {
    const current = makeBaseConfig();
    const imported: Partial<AppConfig> = {
      uiFont: LEGACY_UI_FONT,
      terminalFont: LEGACY_TERMINAL_FONT,
      sendCommandSets: [
        { id: 'cmd-imported', name: 'Imported Cmd', commands: [], isLoop: true, loopDelay: 500, repeatCount: 3 },
      ],
      portGroups: [],
      portMeta: [],
    };

    const selection: BackupImportSelection = {
      ...emptySelection(),
      generalDisplay: true,
      sendCommandSets: true,
      portGroupsAndMeta: true,
    };

    const merged = buildMergedImportConfig(current, imported, selection, 'replace');
    expect(merged.uiFont).toBe(DEFAULT_UI_FONT);
    expect(merged.terminalFont).toBe(DEFAULT_TERMINAL_FONT);
    expect(merged.sendCommandSets).toEqual(imported.sendCommandSets);
    expect(merged.portGroups).toEqual([]);
    expect(merged.portMeta).toEqual([]);
  });
});
