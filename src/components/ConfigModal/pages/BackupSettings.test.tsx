// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BackupSettings from './BackupSettings';
import { configService, fileService, pluginService } from '../../../services/tauri';
import { notifyError, notifySuccess } from '../../../stores/useToastStore';
import { requestEditorLeave } from '../../../utils/editorLeave';
import { adoptEntityEditorBaselineFromConfig } from '../../../utils/entityEditor';
import { enqueueConfigWrite } from '../../../utils/configWriteQueue';
import { applyUiScale } from '../../../utils/uiScale';
import { syncPluginListSnapshot } from '../../../utils/pluginConfigSnapshot';
import { markOrdinaryConfigSaved } from '../../../hooks/useConfigPersistence';
import { useAppStore } from '../../../stores/useAppStore';
import { useRuleStore } from '../../../stores/useRuleStore';
import { resetStoresForTests } from '../../../stores/resetStores';
import i18n from '../../../i18n';

const mocks = vi.hoisted(() => ({
  saveConfig: vi.fn(async () => true),
  changeLanguage: vi.fn(async () => {}),
}));
vi.mock('react-i18next', () => ({ initReactI18next: { type: '3rdParty', init: () => {} }, useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }) }));
vi.mock('../../../i18n', () => ({ default: { language: 'zh-CN', changeLanguage: mocks.changeLanguage } }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ confirm: vi.fn(async () => true) }));
vi.mock('../../../services/tauri', () => ({
  configService: { setConfig: vi.fn(), getConfig: vi.fn() },
  fileService: { pickTextFileAndRead: vi.fn(), pickTextFileAndWrite: vi.fn() },
  pluginService: { listPlugins: vi.fn() },
}));
vi.mock('../../../stores/useToastStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../stores/useToastStore')>();
  return { ...actual, notifyError: vi.fn(), notifySuccess: vi.fn() };
});
vi.mock('../../../utils/editorLeave', () => ({ requestEditorLeave: vi.fn(async () => true) }));
vi.mock('../../../utils/entityEditor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/entityEditor')>();
  return { ...actual, adoptEntityEditorBaselineFromConfig: vi.fn() };
});
vi.mock('../../../utils/uiScale', () => ({ applyUiScale: vi.fn(async () => {}) }));
vi.mock('../../../hooks/useConfigPersistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../hooks/useConfigPersistence')>();
  return {
    ...actual,
    markOrdinaryConfigSaved: vi.fn(),
    useConfigPersistence: () => ({ saveConfig: mocks.saveConfig }),
    getOrdinaryConfigDefaults: () => ({ theme: 'dark', uiScalePercent: 100 }),
  };
});
vi.mock('../../../utils/pluginConfigSnapshot', () => ({ syncPluginListSnapshot: vi.fn() }));

let host: HTMLDivElement;
let root: Root;
const pickButton = () => host.querySelector<HTMLButtonElement>('.backup-action-card-warning button')!;
const previewPanel = () => host.querySelector<HTMLElement>('.backup-preview-panel');
const confirmImportButton = () => host.querySelector<HTMLButtonElement>('.backup-preview-actions .btn-primary')!;
const cancelImportButton = () => host.querySelector<HTMLButtonElement>('.backup-preview-actions .btn:not(.btn-primary)')!;

beforeEach(async () => {
  vi.clearAllMocks();
  resetStoresForTests();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const baseConfig = { ...useAppStore.getState().config, revision: 1 };
  useAppStore.getState().setConfig(baseConfig);
  vi.mocked(fileService.pickTextFileAndRead).mockResolvedValue(
    JSON.stringify({ app: 'hypercom', version: 2, exportedAt: '2026-12-01T10:00:00.000Z', config: baseConfig }),
  );
  vi.mocked(configService.getConfig).mockResolvedValue(baseConfig);
  vi.mocked(configService.setConfig).mockResolvedValue(false);
  vi.mocked(requestEditorLeave).mockResolvedValue(true);
  vi.mocked(pluginService.listPlugins).mockResolvedValue({ revision: 2, pluginConfigs: [], plugins: [] });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<BackupSettings />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('backup restore preview and hot apply', () => {
  it('shows inline preview panel after picking a valid bundle and closes cleanly on Cancel', async () => {
    await act(async () => pickButton().click());
    const panel = previewPanel();
    expect(panel).not.toBeNull();
    expect(configService.setConfig).not.toHaveBeenCalled();
    expect(panel!.querySelectorAll('.backup-preview-category')).toHaveLength(10);

    await act(async () => cancelImportButton().click());
    expect(previewPanel()).toBeNull();
    expect(configService.setConfig).not.toHaveBeenCalled();
  });

  it('never publishes, hot-applies or reports success when the backend rejects the write', async () => {
    const previous = useAppStore.getState().config;
    await act(async () => pickButton().click());
    await act(async () => confirmImportButton().click());
    expect(configService.setConfig).toHaveBeenCalledTimes(5);
    expect(adoptEntityEditorBaselineFromConfig).not.toHaveBeenCalled();
    expect(pluginService.listPlugins).not.toHaveBeenCalled();
    expect(notifySuccess).not.toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalledOnce();
    expect(useAppStore.getState().config).toBe(previous);
    expect(previewPanel()).not.toBeNull();
  });

  it('waits for an earlier ordinary/entity write instead of bypassing the common queue', async () => {
    await act(async () => pickButton().click());
    let release!: () => void;
    const blocker = enqueueConfigWrite(() => new Promise<void>((resolve) => { release = resolve; }));
    await Promise.resolve();
    try {
      await act(async () => confirmImportButton().click());
      expect(configService.setConfig).not.toHaveBeenCalled();
      expect(confirmImportButton().disabled).toBe(true);
    } finally {
      await act(async () => { release(); await blocker; });
    }
    expect(configService.setConfig).toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalledOnce();
  });

  it('admits only one file pick before React publishes the disabled button', async () => {
    let cancel!: (value: null) => void;
    vi.mocked(fileService.pickTextFileAndRead).mockImplementationOnce(() => new Promise((resolve) => { cancel = resolve; }));
    await act(async () => { pickButton().click(); pickButton().click(); });
    expect(fileService.pickTextFileAndRead).toHaveBeenCalledOnce();
    expect(pickButton().disabled).toBe(true);
    await act(async () => cancel(null));
    expect(configService.setConfig).not.toHaveBeenCalled();
    expect(pickButton().disabled).toBe(false);
  });

  it('hot-applies selective merge/replace import across stores, ports, rules, fonts, scale, language, and plugins without page reload', async () => {
    const initial = useAppStore.getState().config;
    useAppStore.getState().setPorts([
      { id: 'COM1', name: 'COM1', status: 'disconnected', type: 'real', isHidden: false },
    ]);
    const currentPersisted = {
      ...initial,
      revision: 4,
      language: 'zh-CN' as const,
      highlightRuleSets: [{ id: 'hl-local', name: 'Local', isEnabled: true, rules: [] }],
      pluginConfigs: [{ id: 'p-local', installGeneration: 'g1', enabled: true, grantedPermissions: [] }],
    };
    const importedBundle = {
      app: 'hypercom',
      version: 2,
      exportedAt: '2026-12-10T08:30:00.000Z',
      config: {
        ...initial,
        language: 'en-US' as const,
        theme: 'light' as const,
        uiScalePercent: 125,
        terminalFont: 'JetBrains Mono, monospace',
        terminalFontSize: 16,
        uiFont: 'Segoe UI, sans-serif',
        uiFontSize: 15,
        highlightRuleSets: [{ id: 'hl-imported', name: 'Imported', isEnabled: true, rules: [] }],
        portGroups: [{ id: 'grp-1', name: 'Bench', isExpanded: true, portIds: ['COM1'], order: 0 }],
        portMeta: [{ portId: 'COM1', alias: 'Main MCU', isHidden: false, mode: 'tty' as const }],
        pluginConfigs: [{ id: 'p-imported', installGeneration: 'g2', enabled: true, grantedPermissions: ['serial:read'] }],
      },
    };
    const freshAfterCommit = {
      ...importedBundle.config,
      revision: 5,
      highlightRuleSets: [...currentPersisted.highlightRuleSets, ...importedBundle.config.highlightRuleSets],
      pluginConfigs: currentPersisted.pluginConfigs,
    };

    vi.mocked(fileService.pickTextFileAndRead).mockResolvedValueOnce(JSON.stringify(importedBundle));
    vi.mocked(configService.getConfig)
      .mockResolvedValueOnce(currentPersisted)
      .mockResolvedValueOnce(freshAfterCommit);
    vi.mocked(configService.setConfig).mockResolvedValueOnce(true);

    await act(async () => pickButton().click());

    // Uncheck pluginConfigs so plugin grant restore is false
    const checkboxes = [...host.querySelectorAll<HTMLInputElement>('.backup-preview-category input[type="checkbox"]')];
    const pluginCheckbox = checkboxes[checkboxes.length - 1];
    expect(pluginCheckbox.checked).toBe(true);
    await act(async () => pluginCheckbox.click());
    expect(pluginCheckbox.checked).toBe(false);

    await act(async () => confirmImportButton().click());

    expect(configService.setConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        language: 'en-US',
        highlightRuleSets: [...currentPersisted.highlightRuleSets, ...importedBundle.config.highlightRuleSets],
        pluginConfigs: currentPersisted.pluginConfigs,
      }),
      false,
      4,
    );
    expect(useAppStore.getState().config).toEqual(freshAfterCommit);
    expect(useAppStore.getState().groups).toEqual(freshAfterCommit.portGroups);
    expect(useAppStore.getState().ports[0]).toMatchObject({
      id: 'COM1',
      groupId: 'grp-1',
      alias: 'Main MCU',
      mode: 'tty',
    });
    expect(useRuleStore.getState().highlightRuleSets).toEqual(freshAfterCommit.highlightRuleSets);
    expect(adoptEntityEditorBaselineFromConfig).toHaveBeenCalledWith(freshAfterCommit);
    expect(markOrdinaryConfigSaved).toHaveBeenCalledWith(freshAfterCommit);
    expect(applyUiScale).toHaveBeenCalledWith(125);
    expect(i18n.changeLanguage).toHaveBeenCalledWith('en-US');
    expect(document.documentElement.style.getPropertyValue('--font-terminal')).toBe('JetBrains Mono, monospace');
    expect(document.documentElement.style.getPropertyValue('--font-size-terminal')).toBe('16px');
    expect(document.documentElement.style.getPropertyValue('--font-ui')).toBe('Segoe UI, sans-serif');
    expect(document.documentElement.style.getPropertyValue('--font-size-ui')).toBe('15px');
    expect(syncPluginListSnapshot).not.toHaveBeenCalled();
    expect(notifySuccess).toHaveBeenCalledWith('backupSettings.importAppliedSuccess');
    expect(previewPanel()).toBeNull();
  });

  it('syncs plugin snapshot when pluginConfigs category is selected and supports replace strategy', async () => {
    const initial = useAppStore.getState().config;
    const currentPersisted = {
      ...initial,
      revision: 8,
      highlightRuleSets: [{ id: 'hl-old', name: 'Old', isEnabled: true, rules: [] }],
      pluginConfigs: [{ id: 'p-old', installGeneration: 'g1', enabled: true, grantedPermissions: [] }],
    };
    const importedConfig = {
      ...initial,
      highlightRuleSets: [{ id: 'hl-new', name: 'New', isEnabled: true, rules: [] }],
      pluginConfigs: [{ id: 'p-new', installGeneration: 'g2', enabled: true, grantedPermissions: ['serial:read'] }],
    };
    const freshAfterCommit = { ...importedConfig, revision: 9 };

    vi.mocked(fileService.pickTextFileAndRead).mockResolvedValueOnce(
      JSON.stringify({ app: 'hypercom', version: 2, config: importedConfig }),
    );
    vi.mocked(configService.getConfig)
      .mockResolvedValueOnce(currentPersisted)
      .mockResolvedValueOnce(freshAfterCommit);
    vi.mocked(configService.setConfig).mockResolvedValueOnce(true);

    await act(async () => pickButton().click());
    const replaceRadio = host.querySelectorAll<HTMLButtonElement>('.backup-preview-strategy [role="radio"]')[1];
    await act(async () => replaceRadio.click());
    await act(async () => confirmImportButton().click());

    expect(configService.setConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        highlightRuleSets: importedConfig.highlightRuleSets,
        pluginConfigs: importedConfig.pluginConfigs,
      }),
      true,
      8,
    );
    expect(pluginService.listPlugins).toHaveBeenCalledOnce();
    expect(syncPluginListSnapshot).toHaveBeenCalledOnce();
  });

  it('guards resetting all settings with ConfirmDialog and persists via saveConfig', async () => {
    mocks.saveConfig.mockResolvedValueOnce(true);
    const resetBtn = host.querySelector<HTMLButtonElement>('.backup-action-card-danger button')!;
    expect(resetBtn).not.toBeNull();
    await act(async () => resetBtn.click());
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(mocks.saveConfig).not.toHaveBeenCalled();

    const confirmBtn = dialog!.querySelector<HTMLButtonElement>('.btn-danger-solid')!;
    await act(async () => confirmBtn.click());
    expect(mocks.saveConfig).toHaveBeenCalledWith({ theme: 'dark', uiScalePercent: 100 }, true);
    expect(notifySuccess).toHaveBeenCalledWith('backupSettings.resetSuccess');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });
});
