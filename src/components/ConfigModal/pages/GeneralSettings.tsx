import React, { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { RotateCcw } from 'lucide-react';
import { useAppStore } from '../../../stores/useAppStore';
import { configService } from '../../../services/tauri';
import { updateTiming } from '../../../utils/updateService';
import type { AppConfig, UpdateCheckMode } from '../../../types';
import { CONFIG_BOUNDS } from '../../../utils/bounds';
import { NumericInput } from '../../shared/NumericInput';
import {
  findPluginTheme,
  getPluginThemesSnapshot,
  subscribePluginThemes,
} from '../../../utils/pluginThemeRegistry';

const GeneralSettings: React.FC = () => {
  const { t } = useTranslation();
  const closeBehaviorId = useId();
  const maxDisplayLinesId = useId();
  const languageId = useId();
  const themeId = useId();
  const pluginThemeSelectId = useId();
  const maxRetriesId = useId();
  const terminalFontId = useId();
  const uiFontId = useId();
  const uiScaleId = useId();
  const closeBehavior = useAppStore(s => s.config.closeBehavior);
  const maxDisplayLines = useAppStore(s => s.config.maxDisplayLines);
  const language = useAppStore(s => s.config.language);
  const theme = useAppStore(s => s.config.theme);
  const pluginThemeId = useAppStore(s => s.config.pluginThemeId ?? null);
  const pluginThemeGeneration = useAppStore(s => s.config.pluginThemeGeneration ?? null);
  const pluginThemes = useSyncExternalStore(subscribePluginThemes, getPluginThemesSnapshot);
  const matchedPluginTheme = findPluginTheme(pluginThemeId, pluginThemeGeneration);
  const isPluginThemeUnavailable = Boolean(pluginThemeId) && matchedPluginTheme === null;
  const pluginThemeSelectValue = isPluginThemeUnavailable
    ? `__unavailable__:${pluginThemeId}`
    : (pluginThemeId ?? '');
  const preventScreenOff = useAppStore(s => s.config.preventScreenOff);
  const preventSleep = useAppStore(s => s.config.preventSleep);
  const restoreSession = useAppStore(s => s.config.restoreSession);
  const sendOnEnter = useAppStore(s => s.config.sendOnEnter);
  const autoReconnect = useAppStore(s => s.config.autoReconnect);
  const maxRetries = useAppStore(s => s.config.maxRetries);
  const terminalFont = useAppStore(s => s.config.terminalFont);
  const terminalFontSize = useAppStore(s => s.config.terminalFontSize);
  const uiFont = useAppStore(s => s.config.uiFont);
  const uiFontSize = useAppStore(s => s.config.uiFontSize);
  const uiScalePercent = useAppStore(s => s.config.uiScalePercent);
  const updateCheckMode = useAppStore(s => s.config.updateCheckMode);
  const setConfig = useAppStore((s) => s.setConfig);

  const [configPath, setConfigPath] = useState('');
  // issue #12 二轮：上次自动检查时间（localStorage 记账，挂载时读取——页面卸载
  // 重挂即刷新，保存边界触发的后台检查落账后下次打开可见）。
  const [lastCheckAt] = useState<number | null>(() => updateTiming.getLastCheckAt());
  useEffect(() => {
    configService.getConfigPath().then(setConfigPath).catch(() => {});
  }, []);

  const handleResetDefaults = () => {
    const defaults = useAppStore.getInitialState().config;
    setConfig({
      closeBehavior: defaults.closeBehavior,
      maxDisplayLines: defaults.maxDisplayLines,
      language: defaults.language,
      theme: defaults.theme,
      pluginThemeId: defaults.pluginThemeId,
      pluginThemeGeneration: defaults.pluginThemeGeneration,
      preventScreenOff: defaults.preventScreenOff,
      preventSleep: defaults.preventSleep,
      restoreSession: defaults.restoreSession,
      sendOnEnter: defaults.sendOnEnter,
      autoReconnect: defaults.autoReconnect,
      maxRetries: defaults.maxRetries,
      terminalFont: defaults.terminalFont,
      terminalFontSize: defaults.terminalFontSize,
      uiFont: defaults.uiFont,
      uiFontSize: defaults.uiFontSize,
      uiScalePercent: defaults.uiScalePercent,
      updateCheckMode: defaults.updateCheckMode,
    });
  };

  return (
    <div className="config-page">
      <div className="config-page-top-bar">
        <p className="config-page-summary">{t('generalSettings.summary')}</p>
        <button type="button" className="btn btn-sm" onClick={handleResetDefaults}>
          <RotateCcw size={13} aria-hidden="true" />
          {t('configModal.resetPageDefaults')}
        </button>
      </div>
      <div className="config-row">
        <label htmlFor={closeBehaviorId}>{t('generalSettings.closeBehaviorLabel')}</label>
        <select
          id={closeBehaviorId}
          className="select"
          value={closeBehavior}
          onChange={(e) => setConfig({ closeBehavior: e.target.value as AppConfig['closeBehavior'] })}
        >
          <option value="minimize">{t('generalSettings.closeBehavior.minimize')}</option>
          <option value="exit">{t('generalSettings.closeBehavior.exit')}</option>
        </select>
      </div>

      {/* issue #16：每端口终端最大显示行数，超限逐行覆盖最旧 */}
      <div className="config-row" title={t('generalSettings.maxDisplayLinesHint')}>
        <label htmlFor={maxDisplayLinesId}>{t('generalSettings.maxDisplayLinesLabel')}</label>
        <NumericInput
          id={maxDisplayLinesId}
          className="input"
          value={maxDisplayLines}
          onCommit={(value) => setConfig({ maxDisplayLines: value })}
          min={CONFIG_BOUNDS.maxDisplayLines[0]}
          max={CONFIG_BOUNDS.maxDisplayLines[1]}
          step={1000}
        />
      </div>

      <div className="config-row">
        <label htmlFor={languageId}>{t('generalSettings.languageLabel')}</label>
        <select
          id={languageId}
          className="select"
          value={language}
          onChange={(e) => setConfig({ language: e.target.value as AppConfig['language'] })}
        >
          <option value="zh-CN">{t('generalSettings.language.zhCN')}</option>
          <option value="en-US">{t('generalSettings.language.enUS')}</option>
        </select>
      </div>

      <div className="config-row">
        <label htmlFor={themeId}>{t('generalSettings.themeLabel')}</label>
        <select
          id={themeId}
          className="select"
          value={theme}
          onChange={(e) => setConfig({ theme: e.target.value as AppConfig['theme'] })}
        >
          <option value="light">{t('generalSettings.theme.light')}</option>
          <option value="dark">{t('generalSettings.theme.dark')}</option>
          <option value="system">{t('generalSettings.theme.system')}</option>
        </select>
      </div>

      {(pluginThemes.length > 0 || Boolean(pluginThemeId)) && (
        <>
          <div className="config-row">
            <label htmlFor={pluginThemeSelectId}>{t('pluginThemes.label')}</label>
            <select
              id={pluginThemeSelectId}
              className="select"
              value={pluginThemeSelectValue}
              onChange={(e) => {
                const item = pluginThemes.find((theme) => theme.key === e.target.value);
                setConfig({
                  pluginThemeId: item?.key ?? null,
                  pluginThemeGeneration: item?.installGeneration ?? null,
                });
              }}
            >
              <option value="">{t('pluginThemes.builtin')}</option>
              {isPluginThemeUnavailable && pluginThemeId && (
                <option value={`__unavailable__:${pluginThemeId}`}>{pluginThemeId}</option>
              )}
              {pluginThemes.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.name} ({item.pluginName})
                </option>
              ))}
            </select>
          </div>
          {isPluginThemeUnavailable && (
            <p className="config-field-warning">{t('pluginThemes.unavailable')}</p>
          )}
          <p className="settings-hint">{t('pluginThemes.hint')}</p>
        </>
      )}

      <div className="config-row">
        <label className="checkbox-wrapper">
          <input type="checkbox" checked={preventScreenOff} onChange={(e) => setConfig({ preventScreenOff: e.target.checked })} />
          {t('generalSettings.preventScreenOff')}
        </label>
        <label className="checkbox-wrapper">
          <input type="checkbox" checked={preventSleep} onChange={(e) => setConfig({ preventSleep: e.target.checked })} />
          {t('generalSettings.preventSleep')}
        </label>
        <label className="checkbox-wrapper">
          <input type="checkbox" checked={restoreSession} onChange={(e) => setConfig({ restoreSession: e.target.checked })} />
          {t('generalSettings.restoreSession')}
        </label>
      </div>

      <div className="config-row">
        <label className="checkbox-wrapper" title={t('generalSettings.enterNewline.hint')}>
          <input
            type="checkbox"
            checked={!sendOnEnter}
            onChange={(e) => setConfig({ sendOnEnter: !e.target.checked })}
          />
          {t('generalSettings.enterNewline')}
        </label>
      </div>

      <div className="divider-h" />
      <h4 className="config-section-title">{t('settings.reconnect.sectionTitle')}</h4>

      <div className="config-row">
        <label className="checkbox-wrapper">
          <input
            type="checkbox"
            checked={autoReconnect}
            onChange={(e) => setConfig({ autoReconnect: e.target.checked })}
          />
          {t('settings.reconnect.autoReconnect.label')}
        </label>
      </div>

      <div className={`config-row config-row-dependent${autoReconnect ? '' : ' is-disabled'}`} title={!autoReconnect ? t('settings.reconnect.maxRetriesDisabledHint') : undefined}>
        <label htmlFor={maxRetriesId}>{t('settings.reconnect.maxRetries.label')}:</label>
        <NumericInput
          id={maxRetriesId}
          className="input config-number-input"
          value={maxRetries}
          onCommit={(value) => setConfig({ maxRetries: value })}
          min={CONFIG_BOUNDS.maxRetries[0]}
          max={CONFIG_BOUNDS.maxRetries[1]}
          step={1}
          disabled={!autoReconnect}
          aria-describedby={!autoReconnect ? 'reconnect-disabled-hint' : undefined}
        />
        {!autoReconnect && <span id="reconnect-disabled-hint" className="config-field-hint">{t('settings.reconnect.maxRetriesDisabledHint')}</span>}
      </div>

      <div className="divider-h" />
      <h4 className="config-section-title">{t('update.sectionTitle')}</h4>

      {/* issue #12：自动更新三态模式。模式变更的清账副作用（clearSnooze +
          clearLastCheck）在 ConfigModal.handleSave 保存边界执行——取消时不泄漏。 */}
      <div className="config-row" title={t('update.periodHint')}>
        <span className="config-row-label">{t('update.modeLabel')}</span>
        <div className="config-option-stack" role="radiogroup" aria-label={t('update.modeLabel')}>
          {(['none', 'stable', 'preview'] as UpdateCheckMode[]).map((mode) => (
            <label key={mode} className="checkbox-wrapper">
              <input
                type="radio"
                name="updateCheckMode"
                value={mode}
                checked={updateCheckMode === mode}
                onChange={() => setConfig({ updateCheckMode: mode })}
              />
              {t(`update.mode.${mode}`)}
            </label>
          ))}
        </div>
      </div>
      <p className="settings-hint">{t('update.pluginCheckHint')}</p>

      <div className="config-row">
        <span className="config-row-label">{t('update.lastCheckLabel')}</span>
        <span className="config-value-hint">
          {lastCheckAt === null ? t('update.lastCheckNever') : new Date(lastCheckAt).toLocaleString()}
        </span>
      </div>

      <div className="divider-h" />
      <h4 className="config-section-title">{t('generalSettings.fontSectionTitle')}</h4>

      <div className="config-row">
        <label htmlFor={terminalFontId}>{t('generalSettings.terminalFontLabel')}</label>
        <input id={terminalFontId} className="input" value={terminalFont} onChange={(e) => setConfig({ terminalFont: e.target.value })} />
        <NumericInput
          className="input config-number-input"
          aria-label={`${t('generalSettings.terminalFontLabel')} (${t('generalSettings.pxUnit')})`}
          value={terminalFontSize}
          onCommit={(value) => setConfig({ terminalFontSize: value })}
          min={CONFIG_BOUNDS.terminalFontSize[0]}
          max={CONFIG_BOUNDS.terminalFontSize[1]}
          style={{ width: 60 }}
        />
        <span className="config-unit">{t('generalSettings.pxUnit')}</span>
      </div>

      <div className="config-row">
        <label htmlFor={uiFontId}>{t('generalSettings.uiFontLabel')}</label>
        <input id={uiFontId} className="input" value={uiFont} onChange={(e) => setConfig({ uiFont: e.target.value })} />
        <NumericInput
          className="input config-number-input"
          aria-label={`${t('generalSettings.uiFontLabel')} (${t('generalSettings.pxUnit')})`}
          value={uiFontSize}
          onCommit={(value) => setConfig({ uiFontSize: value })}
          min={CONFIG_BOUNDS.uiFontSize[0]}
          max={CONFIG_BOUNDS.uiFontSize[1]}
          style={{ width: 60 }}
        />
        <span className="config-unit">{t('generalSettings.pxUnit')}</span>
      </div>
      <div className="divider-h" />
      <h4 className="config-section-title">{t('generalSettings.uiScaleSectionTitle')}</h4>
      <div className="config-row" title={t('generalSettings.uiScaleHint')}>
        <label htmlFor={uiScaleId}>{t('generalSettings.uiScaleLabel')}</label>
        <select id={uiScaleId} className="select" value={uiScalePercent} onChange={(e) => setConfig({ uiScalePercent: Number(e.target.value) })}>
          {[80, 90, 100, 110, 120, 125, 130, 140, 150, 175, 200].map((percent) => (
            <option key={percent} value={percent}>{percent}%</option>
          ))}
        </select>
      </div>

      <div className="config-path-hint">
        {t('general.configPath')}: {configPath}
      </div>
    </div>
  );
};

export default GeneralSettings;
