import React from 'react';
import { useTranslation } from 'react-i18next';
import { RotateCcw } from 'lucide-react';
import { useAppStore } from '../../../stores/useAppStore';
import { useRuleStore } from '../../../stores/useRuleStore';
import { configService, fileService, pluginService } from '../../../services/tauri';
import type { AppConfig, PortMetaEntry } from '../../../types';
import i18n from '../../../i18n';
import { notifyError, notifySuccess } from '../../../stores/useToastStore';
import { syncPluginListSnapshot } from '../../../utils/pluginConfigSnapshot';
import { requestEditorLeave } from '../../../utils/editorLeave';
import { adoptEntityEditorBaselineFromConfig } from '../../../utils/entityEditor';
import { getOrdinaryConfigDefaults, markOrdinaryConfigSaved, useConfigPersistence } from '../../../hooks/useConfigPersistence';
import { enqueueConfigWrite } from '../../../utils/configWriteQueue';
import { applyUiScale } from '../../../utils/uiScale';
import {
  BACKUP_IMPORT_CATEGORIES,
  buildMergedImportConfig,
  createDefaultImportSelection,
  summarizeConfigBundle,
  type BackupImportCategory,
  type BackupImportSelection,
  type ConfigBundleSummary,
  type EntityImportStrategy,
} from '../../../utils/configBackup';
import { SegmentedControl } from '../../shared/SegmentedControl';
import ConfirmDialog from '../../shared/ConfirmDialog';

/** 配置 bundle 标记，导入时校验文件来源 */
const BUNDLE_APP = 'hypercom';
const BUNDLE_VERSION = 2;

/**
 * 配置导出 bundle 结构。
 * v2（config.json 单一数据源后）：全部设置实体已内嵌于 AppConfig，
 * 因此 bundle 只需包裹一份完整 config，不再有顶层冗余实体数组。
 */
interface ConfigBundle {
  app?: string;
  version?: number;
  exportedAt?: string;
  config?: Partial<AppConfig>;
}

interface PendingImportBundle {
  exportedAt?: string;
  imported: Partial<AppConfig>;
  summary: ConfigBundleSummary;
}

const ARRAY_FIELDS = [
  'highlightRuleSets',
  'sendCommandSets',
  'protocolTemplates',
  'triggerRules',
  'portPresets',
  'portToolConfigs',
  'portGroups',
  'portMeta',
  'pluginConfigs',
] as const;

const CATEGORY_FALLBACK_LABELS: Record<BackupImportCategory, string> = {
  generalDisplay: 'General & Display Settings',
  logging: 'Logging Settings',
  highlightRuleSets: 'Highlight Rule Sets',
  sendCommandSets: 'Send Command Sets',
  protocolTemplates: 'Protocol Templates',
  triggerRules: 'Trigger Rules',
  portPresets: 'Port Presets',
  portToolConfigs: 'External Tool Configs',
  portGroupsAndMeta: 'Port Groups & Metadata',
  pluginConfigs: 'Plugin Configs',
};

/** Validate an imported config bundle's config section. Returns localized error message or null if valid. */
function validateConfigBundle(
  bundle: ConfigBundle,
  t: (key: string, options?: Record<string, unknown>) => string,
): string | null {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    return t('backupSettings.validation.invalidBundle');
  }
  if (bundle.config !== undefined) {
    const c = bundle.config;
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      return t('backupSettings.validation.invalidBundle');
    }
    if (c.maxDisplayLines !== undefined && typeof c.maxDisplayLines !== 'number') {
      return t('backupSettings.validation.invalidField', { field: 'maxDisplayLines', type: 'number' });
    }
    if (c.theme !== undefined && typeof c.theme !== 'string') {
      return t('backupSettings.validation.invalidField', { field: 'theme', type: 'string' });
    }
    if (c.language !== undefined && typeof c.language !== 'string') {
      return t('backupSettings.validation.invalidField', { field: 'language', type: 'string' });
    }
    if (c.terminalFontSize !== undefined && typeof c.terminalFontSize !== 'number') {
      return t('backupSettings.validation.invalidField', { field: 'terminalFontSize', type: 'number' });
    }
    if (c.uiScalePercent !== undefined && typeof c.uiScalePercent !== 'number') {
      return t('backupSettings.validation.invalidField', { field: 'uiScalePercent', type: 'number' });
    }
    if (c.autoSaveLog !== undefined && typeof c.autoSaveLog !== 'boolean') {
      return t('backupSettings.validation.invalidField', { field: 'autoSaveLog', type: 'boolean' });
    }
    for (const field of ARRAY_FIELDS) {
      if (c[field] !== undefined && !Array.isArray(c[field])) {
        return t('backupSettings.validation.invalidField', { field, type: 'array' });
      }
    }
  }
  return null;
}

function applyHotImportedConfig(fresh: AppConfig): void {
  const appState = useAppStore.getState();
  appState.setConfig(fresh);

  const groups = fresh.portGroups ?? [];
  appState.setGroups(groups);

  const groupByPort = new Map<string, string>();
  for (const group of groups) {
    for (const portId of group.portIds) {
      groupByPort.set(portId, group.id);
    }
  }
  const metaByPort = new Map<string, PortMetaEntry>();
  for (const meta of fresh.portMeta ?? []) {
    metaByPort.set(meta.portId, meta);
  }
  const currentPorts = appState.ports;
  if (currentPorts.length > 0) {
    appState.setPorts(
      currentPorts.map((port) => {
        const meta = metaByPort.get(port.id);
        return {
          ...port,
          groupId: groupByPort.get(port.id),
          alias: meta?.alias,
          isHidden: meta?.isHidden ?? false,
          mode: meta?.mode ?? port.mode ?? 'trx',
          displayView: meta?.displayView,
        };
      }),
    );
  }

  const ruleState = useRuleStore.getState();
  ruleState.setHighlightRuleSets(fresh.highlightRuleSets ?? []);
  ruleState.setSendCommandSets(fresh.sendCommandSets ?? []);
  ruleState.setProtocolTemplates(fresh.protocolTemplates ?? []);
  ruleState.setTriggerRules(fresh.triggerRules ?? []);
  ruleState.setPortToolConfigs(fresh.portToolConfigs ?? []);

  adoptEntityEditorBaselineFromConfig(fresh);
  markOrdinaryConfigSaved(fresh);

  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    if (fresh.terminalFont) root.style.setProperty('--font-terminal', fresh.terminalFont);
    if (typeof fresh.terminalFontSize === 'number') {
      root.style.setProperty('--font-size-terminal', `${fresh.terminalFontSize}px`);
    }
    if (fresh.uiFont) root.style.setProperty('--font-ui', fresh.uiFont);
    if (typeof fresh.uiFontSize === 'number') {
      root.style.setProperty('--font-size-ui', `${fresh.uiFontSize}px`);
    }
  }
}

const BackupSettings: React.FC = () => {
  const { t } = useTranslation();
  const { saveConfig } = useConfigPersistence();
  const importInFlight = React.useRef(false);
  const [picking, setPicking] = React.useState(false);
  const [importing, setImporting] = React.useState(false);
  const [pendingImport, setPendingImport] = React.useState<PendingImportBundle | null>(null);
  const [selection, setSelection] = React.useState<BackupImportSelection | null>(null);
  const [strategy, setStrategy] = React.useState<EntityImportStrategy>('merge');
  const [confirmReset, setConfirmReset] = React.useState(false);
  const [resetting, setResetting] = React.useState(false);
  const busy = picking || importing || resetting;

  const handleExport = async () => {
    try {
      // Export committed backend state, never unfinished editor drafts.
      const currentConfig = await configService.getConfig();
      const bundle: ConfigBundle = {
        app: BUNDLE_APP,
        version: BUNDLE_VERSION,
        exportedAt: new Date().toISOString(),
        config: currentConfig,
      };
      const saved = await fileService.pickTextFileAndWrite(JSON.stringify(bundle, null, 2), {
        defaultFileName: `hypercom-config-${new Date().toISOString().slice(0, 10)}.json`,
        filters: [{ name: 'HyperCom Config', extensions: ['json'] }],
      });
      if (saved === null) return;
      notifySuccess('backupSettings.exportSuccess');
    } catch (e) {
      notifyError(e);
    }
  };

  const handlePickImportFile = async () => {
    if (importInFlight.current) return;
    importInFlight.current = true;
    setPicking(true);
    try {
      const content = await fileService.pickTextFileAndRead({
        filters: [{ name: 'HyperCom Config', extensions: ['json'] }],
      });
      if (content === null) return;
      const bundle = JSON.parse(content) as ConfigBundle;
      if (!bundle || bundle.app !== BUNDLE_APP) {
        notifyError(new Error(t('backupSettings.importInvalid')));
        return;
      }
      const validationError = validateConfigBundle(bundle, t);
      if (validationError) {
        notifyError(new Error(validationError));
        return;
      }
      if (!bundle.config || typeof bundle.config !== 'object' || Array.isArray(bundle.config)) {
        notifyError(new Error(t('backupSettings.importInvalid')));
        return;
      }
      const summary = summarizeConfigBundle(bundle.config);
      setPendingImport({
        exportedAt: typeof bundle.exportedAt === 'string' ? bundle.exportedAt : undefined,
        imported: bundle.config,
        summary,
      });
      setSelection(createDefaultImportSelection(summary));
      setStrategy('merge');
    } catch (e) {
      notifyError(e);
    } finally {
      importInFlight.current = false;
      setPicking(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!pendingImport || !selection || importInFlight.current) return;
    importInFlight.current = true;
    setImporting(true);
    try {
      if (!(await requestEditorLeave())) return;
      const { imported } = pendingImport;
      const selectedCategories = { ...selection };
      const chosenStrategy = strategy;
      let fresh!: AppConfig;

      await enqueueConfigWrite(async () => {
        let committed = false;
        for (let attempt = 0; attempt < 5; attempt++) {
          const persisted = await configService.getConfig();
          const merged = buildMergedImportConfig(persisted, imported, selectedCategories, chosenStrategy);
          // Only the backend can decide whether grants still name installed code.
          if (await configService.setConfig(merged, selectedCategories.pluginConfigs, persisted.revision)) {
            committed = true;
            break;
          }
        }
        if (!committed) throw new Error(t('editor.saveFailed'));
        fresh = await configService.getConfig();
        applyHotImportedConfig(fresh);
      });

      await applyUiScale(fresh.uiScalePercent);
      if (fresh.language && i18n.language !== fresh.language && typeof i18n.changeLanguage === 'function') {
        await i18n.changeLanguage(fresh.language);
      }
      if (selectedCategories.pluginConfigs) {
        syncPluginListSnapshot(await pluginService.listPlugins());
      }
      setPendingImport(null);
      setSelection(null);
      notifySuccess('backupSettings.importAppliedSuccess');
    } catch (e) {
      notifyError(e);
    } finally {
      importInFlight.current = false;
      setImporting(false);
    }
  };

  const handleCancelImport = () => {
    if (busy) return;
    setPendingImport(null);
    setSelection(null);
  };

  const handleResetAll = async () => {
    setConfirmReset(false);
    setResetting(true);
    try {
      const defaults = getOrdinaryConfigDefaults();
      if (!(await saveConfig(defaults, true))) return;
      useAppStore.getState().setConfig(defaults);
      if (typeof defaults.uiScalePercent === 'number') {
        void applyUiScale(defaults.uiScalePercent);
      }
      notifySuccess('backupSettings.resetSuccess');
    } catch (e) {
      notifyError(e);
    } finally {
      setResetting(false);
    }
  };

  const hasSelectedCategory = selection !== null && Object.values(selection).some(Boolean);

  return (
    <div className="config-page">
      <p className="config-page-summary">{t('backupSettings.exportImportHint')}</p>
      <div className="backup-actions-grid">
        <section className="backup-action-card" aria-labelledby="backup-export-title">
          <h3 id="backup-export-title" className="config-section-title">{t('backupSettings.exportTitle')}</h3>
          <p className="config-field-hint">{t('backupSettings.exportHint')}</p>
          <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={handleExport}>{t('backupSettings.exportButton')}</button>
        </section>
        <section className="backup-action-card backup-action-card-warning" aria-labelledby="backup-import-title">
          <h3 id="backup-import-title" className="config-section-title">{t('backupSettings.importTitle')}</h3>
          <p className="config-field-hint">{t('backupSettings.importHint')}</p>
          <p className="config-field-warning">{t('backupSettings.importRisk')}</p>
          <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={handlePickImportFile}>{t('backupSettings.importButton')}</button>
        </section>
      </div>
      {pendingImport && selection && (
        <section className="backup-preview-panel" aria-labelledby="backup-preview-title">
          <div className="backup-preview-header">
            <div>
              <h3 id="backup-preview-title" className="config-section-title">
                {t('backupSettings.preview.title', 'Import Preview')}
              </h3>
              <p className="config-field-hint backup-preview-meta">
                {t('backupSettings.preview.exportedAt', 'Exported at: {{time}}', {
                  time: pendingImport.exportedAt ?? t('backupSettings.preview.unknownTime', 'Unknown'),
                })}
              </p>
            </div>
            <div className="backup-preview-strategy">
              <span className="backup-preview-strategy-label">
                {t('backupSettings.preview.strategyLabel', 'Rule & entity import mode')}
              </span>
              <SegmentedControl<EntityImportStrategy>
                value={strategy}
                disabled={busy}
                aria-label={t('backupSettings.preview.strategyLabel', 'Rule & entity import mode')}
                onChange={setStrategy}
                options={[
                  { value: 'merge', label: t('backupSettings.preview.strategyMerge', 'Merge') },
                  { value: 'replace', label: t('backupSettings.preview.strategyReplace', 'Replace') },
                ]}
              />
            </div>
          </div>
          <div className="backup-preview-categories" role="group" aria-label={t('backupSettings.preview.categoriesLabel', 'Categories to import')}>
            {BACKUP_IMPORT_CATEGORIES.map((category) => {
              const info = pendingImport.summary[category];
              return (
                <label
                  key={category}
                  className={`checkbox-wrapper backup-preview-category${info.present ? '' : ' is-absent'}`}
                >
                  <input
                    type="checkbox"
                    checked={selection[category]}
                    disabled={busy || !info.present}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setSelection((prev) => (prev ? { ...prev, [category]: checked } : prev));
                    }}
                  />
                  <span className="backup-preview-category-name">
                    {t(`backupSettings.category.${category}`, CATEGORY_FALLBACK_LABELS[category])}
                  </span>
                  <span className="backup-preview-category-count">
                    {t('backupSettings.preview.itemCount', '{{count}} items', { count: info.count })}
                  </span>
                </label>
              );
            })}
          </div>
          <div className="backup-preview-actions">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={handleCancelImport}>
              {t('backupSettings.preview.cancelButton', 'Cancel')}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={busy || !hasSelectedCategory}
              onClick={() => { void handleConfirmImport(); }}
            >
              {t('backupSettings.preview.confirmButton', 'Confirm Import')}
            </button>
          </div>
        </section>
      )}
      <section className="backup-action-card backup-action-card-danger" aria-labelledby="backup-reset-title">
        <h3 id="backup-reset-title" className="config-section-title">{t('backupSettings.resetTitle')}</h3>
        <p className="config-field-hint">{t('backupSettings.resetHint')}</p>
        <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => setConfirmReset(true)}>
          <RotateCcw size={13} aria-hidden="true" />
          {t('backupSettings.resetButton')}
        </button>
      </section>
      <ConfirmDialog
        open={confirmReset}
        title={t('backupSettings.resetConfirmTitle')}
        message={t('backupSettings.resetConfirmMessage')}
        confirmLabel={t('backupSettings.resetButton')}
        cancelLabel={t('confirmDialog.cancel')}
        danger
        onConfirm={() => { void handleResetAll(); }}
        onCancel={() => setConfirmReset(false)}
      />
    </div>
  );
};

export default BackupSettings;
