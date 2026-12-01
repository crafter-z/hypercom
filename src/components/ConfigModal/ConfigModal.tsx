import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../../stores/useAppStore';
import { useSystemStore } from '../../stores/useSystemStore';
import { popoutEventService } from '../../services/tauri';
import {
  useConfigPersistence,
  isOrdinaryConfigDirty,
  getDirtyOrdinaryConfigKeys,
  discardOrdinaryConfigDraft,
} from '../../hooks/useConfigPersistence';
import { getCommittedUpdateMode, runAutoCheck } from '../../utils/updateService';
import { runPluginAutoCheck } from '../../utils/pluginUpdateService';
import { applyUiScale } from '../../utils/uiScale';
import { listDirtyEntityKinds, subscribeEntityEditor, type EntityKey } from '../../utils/entityEditor';
import { registerEditorParticipant, requestEditorLeave } from '../../utils/editorLeave';
import { flushFocusedEditor } from '../../utils/flushFocusedEditor';
import type { AppConfig } from '../../types';
import {
  Settings, FileText, HardDrive, Monitor, Palette, Send, Code2, Wrench, Zap, Plug, Bot, Globe, X, Maximize2, Minimize2, Search, Check,
} from 'lucide-react';
import GeneralSettings from './pages/GeneralSettings';
import LogSettings from './pages/LogSettings';
import BackupSettings from './pages/BackupSettings';
import DisplaySettings from './pages/DisplaySettings';
import HighlightSettings from './pages/HighlightSettings';
import CommandSettings from './pages/CommandSettings';
import ProtocolSettings from './pages/ProtocolSettings';
import ToolSettings from './pages/ToolSettings';
import TriggerSettings from './pages/TriggerSettings';
import PluginSettings from './pages/PluginSettings';
import CollaborationSettings from './pages/CollaborationSettings';
import RemoteSettings from './pages/RemoteSettings';
import Modal from '../shared/Modal';
import HelpContextButton from '../Help/HelpContextButton';

import { usePluginViewOverlay } from '../shared/usePluginViewOverlay';

interface NavItem {
  id: string;
  labelKey: string;
  keywordsKey: string;
  groupId: NavGroupId;
  icon: React.ReactNode;
}

type NavGroupId = 'generalDisplay' | 'loggingBackup' | 'rulesAutomation' | 'plugins';

interface NavGroup {
  id: NavGroupId;
  labelKey: string;
}

const navGroups: NavGroup[] = [
  { id: 'generalDisplay', labelKey: 'configModal.group.generalDisplay' },
  { id: 'loggingBackup', labelKey: 'configModal.group.loggingBackup' },
  { id: 'rulesAutomation', labelKey: 'configModal.group.rulesAutomation' },
  { id: 'plugins', labelKey: 'configModal.group.plugins' },
];

const navItems: NavItem[] = [
  { id: 'general', labelKey: 'configModal.nav.general', keywordsKey: 'configModal.navKeywords.general', groupId: 'generalDisplay', icon: <Settings size={15} /> },
  { id: 'display', labelKey: 'configModal.nav.display', keywordsKey: 'configModal.navKeywords.display', groupId: 'generalDisplay', icon: <Monitor size={15} /> },
  { id: 'log', labelKey: 'configModal.nav.log', keywordsKey: 'configModal.navKeywords.log', groupId: 'loggingBackup', icon: <FileText size={15} /> },
  { id: 'backup', labelKey: 'configModal.nav.backup', keywordsKey: 'configModal.navKeywords.backup', groupId: 'loggingBackup', icon: <HardDrive size={15} /> },
  { id: 'highlight', labelKey: 'configModal.nav.highlight', keywordsKey: 'configModal.navKeywords.highlight', groupId: 'rulesAutomation', icon: <Palette size={15} /> },
  { id: 'commands', labelKey: 'configModal.nav.commands', keywordsKey: 'configModal.navKeywords.commands', groupId: 'rulesAutomation', icon: <Send size={15} /> },
  { id: 'protocol', labelKey: 'configModal.nav.protocol', keywordsKey: 'configModal.navKeywords.protocol', groupId: 'rulesAutomation', icon: <Code2 size={15} /> },
  { id: 'triggers', labelKey: 'config.triggerSettings', keywordsKey: 'configModal.navKeywords.triggers', groupId: 'rulesAutomation', icon: <Zap size={15} /> },
  { id: 'tools', labelKey: 'configModal.nav.tools', keywordsKey: 'configModal.navKeywords.tools', groupId: 'rulesAutomation', icon: <Wrench size={15} /> },
  { id: 'plugins', labelKey: 'configModal.nav.plugins', keywordsKey: 'configModal.navKeywords.plugins', groupId: 'plugins', icon: <Plug size={15} /> },
  { id: 'collaboration', labelKey: 'configModal.nav.collaboration', keywordsKey: 'configModal.navKeywords.collaboration', groupId: 'plugins', icon: <Bot size={15} /> },
  { id: 'remote', labelKey: 'configModal.nav.remote', keywordsKey: 'configModal.navKeywords.remote', groupId: 'plugins', icon: <Globe size={15} /> },
];

const ENTITY_TO_TAB: Record<EntityKey, string> = {
  highlightRuleSets: 'highlight',
  sendCommandSets: 'commands',
  protocolTemplates: 'protocol',
  portToolConfigs: 'tools',
  triggerRules: 'triggers',
};

const ORDINARY_KEY_TO_TAB: Partial<Record<keyof AppConfig, string>> = {
  autoSaveLog: 'log',
  logIncludeTimestamp: 'log',
  logIncludeDirection: 'log',
  logDirectory: 'log',
  logFilenameFormat: 'log',
  logSubdirMode: 'log',
  logNewFilePerSession: 'log',
  logFormat: 'log',
  logEncoding: 'log',
  logSplitEnabled: 'log',
  logSplitSizeMb: 'log',
  defaultBaudRates: 'display',
  showPortType: 'display',
  defaultLineEnding: 'display',
  sendPrefix: 'display',
  timestampMode: 'display',
  timestampFormat: 'display',
  backgroundImage: 'display',
  backgroundImageEnabled: 'display',
  backgroundImageOpacity: 'display',
  backgroundImageBlur: 'display',
  pluginProxyEnabled: 'plugins',
  pluginProxy: 'plugins',
  pluginMarketplaceUrl: 'plugins',
};

function computeDirtyTabs(): Set<string> {
  const tabs = new Set<string>();
  for (const kind of listDirtyEntityKinds()) {
    tabs.add(ENTITY_TO_TAB[kind]);
  }
  for (const key of getDirtyOrdinaryConfigKeys()) {
    tabs.add(ORDINARY_KEY_TO_TAB[key] ?? 'general');
  }
  return tabs;
}

const SAVED_PILL_DURATION_MS = 2500;

const navTabId = (id: string) => `config-tab-${id}`;
const navPanelId = (id: string) => `config-tabpanel-${id}`;
const CONFIG_HELP_ARTICLES: Record<string, string> = {
  general: 'settings',
  log: 'logging',
  backup: 'settings',
  display: 'settings',
  highlight: 'rules',
  commands: 'rules',
  protocol: 'rules',
  tools: 'tools',
  triggers: 'rules',
  plugins: 'plugins',
  collaboration: 'collaboration',
  remote: 'collaboration',
};
const CONFIG_TITLE_ID = 'config-modal-title';

function isNumericEditorTarget(target: EventTarget | null): target is HTMLInputElement {
  return target instanceof HTMLInputElement && target.type === 'number';
}

const ConfigModal: React.FC = () => {
  const { t } = useTranslation();
  const isConfigOpen = useSystemStore((s) => s.ui.isConfigOpen);
  const configActiveTab = useSystemStore((s) => s.ui.configActiveTab);
  const isHotkeyHelpOpen = useSystemStore((s) => s.ui.isHotkeyHelpOpen);
  const overlayReady = usePluginViewOverlay(isConfigOpen);
  const toggleConfigModal = useSystemStore((s) => s.toggleConfigModal);
  const setConfigActiveTab = useSystemStore((s) => s.setConfigActiveTab);
  const { saveConfig } = useConfigPersistence();
  // Overlay click must only close on a click whose press *and* release were both
  // on the overlay: dragging a text selection that starts inside the dialog and
  // ends over the overlay synthesises a click there, which used to dismiss the
  // dialog mid-selection.
  const dialogRef = useRef<HTMLDivElement>(null);
  const mouseDownInsideDialogRef = useRef(false);
  const navRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeNavRef = useRef<HTMLButtonElement | null>(null);
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [navSearch, setNavSearch] = useState('');
  const [savedPill, setSavedPill] = useState(false);
  const savedPillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearSavedPill = useCallback(() => {
    if (savedPillTimerRef.current !== null) {
      clearTimeout(savedPillTimerRef.current);
      savedPillTimerRef.current = null;
    }
    setSavedPill(false);
  }, []);
  useEffect(() => {
    if (!isConfigOpen) {
      setExpanded(false);
      setNavSearch('');
      clearSavedPill();
    }
  }, [isConfigOpen, clearSavedPill]);
  useEffect(() => clearSavedPill, [clearSavedPill]);
  const [dirty, setDirty] = useState(false);
  const [dirtyTabs, setDirtyTabs] = useState<Set<string>>(() => new Set());
  // NumericInput keeps an uncommitted raw buffer until blur/Enter. Track that
  // buffer independently so a clean footer still exposes Save while typing.
  const [focusedEditorPending, setFocusedEditorPending] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const savingRef = useRef(false);
  const editorFocusSequenceRef = useRef(0);
  const sessionRef = useRef(0);
  const mountedRef = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = useSystemStore.subscribe((state, previous) => {
      if (state.ui.isConfigOpen === previous.ui.isConfigOpen) return;
      sessionRef.current++;
    });
    return () => {
      mountedRef.current = false;
      sessionRef.current++;
      unsubscribe();
    };
  }, []);

  useEffect(() => registerEditorParticipant('config-ordinary', {
    isDirty: isOrdinaryConfigDirty,
    save: () => saveConfig(),
    discard: () => { discardOrdinaryConfigDraft(); },
    label: () => 'configModal.title',
  }), [saveConfig]);
  useEffect(() => {
    if (contentRef.current) contentRef.current.inert = saving;
  }, [saving, isConfigOpen, overlayReady]);

  // Each settings page owns the same scroll container. Reset it when the user
  // switches pages (or reopens the modal) so a long page can't leave the next
  // page scrolled into its middle.
  useEffect(() => {
    if (isConfigOpen && contentRef.current) contentRef.current.scrollTop = 0;
  }, [configActiveTab, isConfigOpen]);

  // Track where the press started so a drag that ends over the overlay does not
  // count as an overlay click. Capture phase sees the press before any handler
  // in the content can stop it.
  useEffect(() => {
    if (!isConfigOpen) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      mouseDownInsideDialogRef.current =
        dialogRef.current?.contains(event.target as Node) ?? false;
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [isConfigOpen]);

  const handleEditorFocusCapture = useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    if (!isNumericEditorTarget(event.target)) return;
    editorFocusSequenceRef.current++;
    // A focused NumericInput may still hold a raw buffer, so keep the external
    // save action available until the input commits on blur/Enter.
    setFocusedEditorPending(true);
  }, []);
  const handleEditorBlurCapture = useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    if (!isNumericEditorTarget(event.target)) return;
    const sequence = ++editorFocusSequenceRef.current;
    // Let NumericInput's own onBlur commit its raw draft before hiding the
    // pending action surface. If focus moved to another numeric editor, its
    // focus handler advances the sequence and keeps the surface visible.
    queueMicrotask(() => {
      if (sequence === editorFocusSequenceRef.current) setFocusedEditorPending(false);
    });
  }, []);

  const handleCancel = useCallback(() => {
    if (savingRef.current) return;
    flushFocusedEditor();
    void requestEditorLeave(['config-ordinary', 'entity-editor']).then(allowed => {
      if (!allowed || savingRef.current) return;
      toggleConfigModal(false);
    });
  }, [toggleConfigModal]);

  const handleOverlayClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    // Clicks on dialog content bubble here; only an overlay-targeted click can
    // dismiss. Keyboard activation of a nav button has no pointer press, so the
    // press guard alone would not be enough.
    if (event.target !== event.currentTarget) return;
    if (mouseDownInsideDialogRef.current) {
      mouseDownInsideDialogRef.current = false;
      return;
    }
    handleCancel();
  }, [handleCancel]);

  const normalizedSearch = navSearch.trim().toLocaleLowerCase();
  const visibleNavItems = useMemo(() => {
    if (!normalizedSearch) return navItems;
    return navItems.filter((item) => {
      const label = t(item.labelKey).toLocaleLowerCase();
      const keywords = t(item.keywordsKey, { defaultValue: '' }).toLocaleLowerCase();
      return label.includes(normalizedSearch) || keywords.includes(normalizedSearch) || item.id.includes(normalizedSearch);
    });
  }, [normalizedSearch, t]);

  const visibleNavGroups = useMemo(() => {
    return navGroups
      .map((group) => ({
        group,
        items: visibleNavItems.filter((item) => item.groupId === group.id),
      }))
      .filter((section) => section.items.length > 0);
  }, [visibleNavItems]);

  const focusNavItem = useCallback((index: number) => {
    const count = visibleNavItems.length;
    if (count === 0) return;
    navRefs.current[((index % count) + count) % count]?.focus();
  }, [visibleNavItems.length]);

  const selectConfigTab = useCallback((id: string) => {
    if (savingRef.current) return;
    flushFocusedEditor();
    setConfigActiveTab(id);
  }, [setConfigActiveTab]);

  const handleNavKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusNavItem(index + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusNavItem(index - 1);
        break;
      case 'Home':
        event.preventDefault();
        focusNavItem(0);
        break;
      case 'End':
        event.preventDefault();
        focusNavItem(visibleNavItems.length - 1);
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (visibleNavItems[index]) selectConfigTab(visibleNavItems[index].id);
        break;
      default:
        break;
    }
  }, [focusNavItem, selectConfigTab, visibleNavItems]);

  useEffect(() => {
    if (!isConfigOpen) return undefined;
    const refresh = () => {
      const nextDirty = isOrdinaryConfigDirty() || listDirtyEntityKinds().length > 0;
      setDirty(nextDirty);
      setDirtyTabs(computeDirtyTabs());
      if (nextDirty) clearSavedPill();
    };
    refresh();
    const unsubscribeConfig = useAppStore.subscribe(refresh);
    const unsubscribeEntities = subscribeEntityEditor(refresh);
    return () => { unsubscribeConfig(); unsubscribeEntities(); };
  }, [isConfigOpen, configActiveTab, clearSavedPill]);

  const handleSave = async () => {
    if (savingRef.current) return;
    flushFocusedEditor();
    savingRef.current = true;
    setSaving(true);
    setSaveFailed(false);
    clearSavedPill();
    const session = sessionRef.current;
    const current = useAppStore.getState().config;
    const modeChanged = getCommittedUpdateMode() !== current.updateCheckMode;
    try {
      if (!(await saveConfig())) { setSaveFailed(true); return; }
      if (!mountedRef.current || session !== sessionRef.current || !useSystemStore.getState().ui.isConfigOpen) return;
      if (isOrdinaryConfigDirty() || listDirtyEntityKinds().length > 0) { setSaveFailed(true); return; }
      setDirty(false);
      setDirtyTabs(new Set());
      setFocusedEditorPending(false);
      setSavedPill(true);
      savedPillTimerRef.current = setTimeout(() => {
        savedPillTimerRef.current = null;
        if (mountedRef.current) setSavedPill(false);
      }, SAVED_PILL_DURATION_MS);
      const latest = useAppStore.getState().config;
      void applyUiScale(latest.uiScalePercent);
      void popoutEventService.emitUiScaleChanged(latest.uiScalePercent)
        .catch((error) => console.debug('[ConfigModal] Failed to broadcast UI scale:', error));
      if (modeChanged && getCommittedUpdateMode() !== 'none') {
        void runAutoCheck();
        // 更新模式变化即显式意图：插件市场更新检查与软件检查同步触发。
        void runPluginAutoCheck();
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const renderContent = () => {
    switch (configActiveTab) {
      case 'general': return <GeneralSettings />;
      case 'log': return <LogSettings />;
      case 'backup': return <BackupSettings />;
      case 'display': return <DisplaySettings />;
      case 'highlight': return <HighlightSettings />;
      case 'commands': return <CommandSettings />;
      case 'protocol': return <ProtocolSettings />;
      case 'tools': return <ToolSettings />;
      case 'triggers': return <TriggerSettings />;
      case 'plugins': return <PluginSettings />;
      case 'collaboration': return <CollaborationSettings />;
      case 'remote': return <RemoteSettings />;
      default: return <GeneralSettings />;
    }
  };

  const activeNav = navItems.find(n => n.id === configActiveTab);
  const showGlobalActions = dirty || focusedEditorPending || saving || saveFailed;

  return (
    <Modal
      open={isConfigOpen && overlayReady}
      onClose={handleCancel}
      disableEscape={isHotkeyHelpOpen}
      labelledBy={CONFIG_TITLE_ID}
      overlayClassName="animate-fade-in"
      dialogClassName={`animate-slide-up${expanded ? ' modal-dialog-expanded' : ''}`}
      dialogRef={dialogRef}
      initialFocusRef={activeNavRef}
      onOverlayClick={handleOverlayClick}
    >
      <div className="modal-nav">
        <div className="modal-nav-header">
          <h2 className="modal-nav-title" id={CONFIG_TITLE_ID}>{t('configModal.title')}</h2>
          <div className="modal-nav-search">
            <Search size={12} className="modal-nav-search-icon" aria-hidden="true" />
            <input
              type="search"
              className="input modal-nav-search-input"
              value={navSearch}
              onChange={(event) => setNavSearch(event.target.value)}
              placeholder={t('configModal.searchPlaceholder')}
              aria-label={t('configModal.searchPlaceholder')}
              disabled={saving}
            />
            {navSearch && (
              <button
                type="button"
                className="icon-btn modal-nav-search-clear"
                onClick={() => setNavSearch('')}
                title={t('sidebar.search.clear')}
                aria-label={t('sidebar.search.clear')}
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>
        <div
          className="modal-nav-list"
          role="tablist"
          aria-label={t('configModal.title')}
          aria-orientation="vertical"
        >
          {visibleNavGroups.length === 0 ? (
            <div className="modal-nav-empty" role="status">{t('configModal.searchEmpty')}</div>
          ) : (
            visibleNavGroups.map(({ group, items }) => (
              <div key={group.id} className="modal-nav-group">
                <div className="modal-nav-group-label">{t(group.labelKey)}</div>
                <div className="modal-nav-group-items">
                  {items.map((item) => {
                    const flatIndex = visibleNavItems.indexOf(item);
                    const selected = configActiveTab === item.id;
                    const tabDirty = dirtyTabs.has(item.id);
                    return (
                      <button
                        key={item.id}
                        ref={(element) => {
                          navRefs.current[flatIndex] = element;
                          if (selected) activeNavRef.current = element;
                        }}
                        type="button"
                        role="tab"
                        id={navTabId(item.id)}
                        aria-selected={selected}
                        aria-controls={selected ? navPanelId(item.id) : undefined}
                        tabIndex={selected || (!visibleNavItems.some((v) => v.id === configActiveTab) && flatIndex === 0) ? 0 : -1}
                        className={`modal-nav-item${selected ? ' active' : ''}`}
                        onClick={() => selectConfigTab(item.id)}
                        onKeyDown={(event) => handleNavKeyDown(event, flatIndex)}
                      >
                        <span className="modal-nav-icon">{item.icon}</span>
                        <span className="modal-nav-label">{t(item.labelKey)}</span>
                        {tabDirty && (
                          <span
                            className="editor-dirty-dot modal-nav-dirty-dot"
                            title={t('configModal.unsaved')}
                            aria-label={t('configModal.unsaved')}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="modal-content-area">
        <div className="modal-content-header">
          <div className="modal-content-heading">
            <span className="modal-content-title">
              {activeNav ? t(activeNav.labelKey) : ''}
            </span>
          </div>
          <div className="modal-header-actions">
            <HelpContextButton articleId={CONFIG_HELP_ARTICLES[configActiveTab] ?? 'settings'} />
            <button type="button" className="btn btn-icon" onClick={() => setExpanded(value => !value)}
              aria-pressed={expanded} title={t(expanded ? 'configModal.compact' : 'configModal.expand')}
              aria-label={t(expanded ? 'configModal.compact' : 'configModal.expand')}>
              {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
            <button className="btn btn-icon" disabled={saving} onClick={handleCancel} title={t('configModal.close')} aria-label={t('configModal.close')}>
              <X size={16} />
            </button>
          </div>
        </div>

        <div
          className="modal-content-body"
          id={navPanelId(configActiveTab)}
          role="tabpanel"
          aria-labelledby={navTabId(configActiveTab)}
          ref={contentRef}
          aria-busy={saving}
          onClickCapture={(event) => { if (savingRef.current) { event.preventDefault(); event.stopPropagation(); } }}
          onChangeCapture={(event) => { if (savingRef.current) event.stopPropagation(); }}
          onFocusCapture={handleEditorFocusCapture}
          onBlurCapture={handleEditorBlurCapture}
        >
          {renderContent()}
        </div>

        {saveFailed && (
          <div className="modal-save-error" role="alert">{t('configModal.saveFailed')}</div>
        )}
        <div className="modal-content-footer">
          {showGlobalActions ? <>
            <span className="modal-save-scope" title={t('configModal.scope.globalSaveHint')}>
              {t('configModal.scope.allDrafts')}
            </span>
            {dirty && !saving && <span className="modal-dirty-hint">{t('configModal.unsaved')}</span>}
          </> : savedPill ? (
            <span className="modal-saved-pill" role="status" aria-live="polite">
              <Check size={13} aria-hidden="true" />
              {t('configModal.saved')}
            </span>
          ) : null}
          <button className="btn" disabled={saving} onClick={handleCancel}>
            {t(showGlobalActions ? 'configModal.cancel' : 'configModal.close')}
          </button>
          {showGlobalActions && <button className="btn btn-primary" disabled={saving} onClick={handleSave}>
            {t('configModal.globalSave')}
          </button>}
        </div>
      </div>
    </Modal>
  );
};

export default ConfigModal;
