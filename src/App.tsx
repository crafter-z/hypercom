import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-shell';
import i18n from './i18n';
import TitleBar from './components/TitleBar/TitleBar';
import Sidebar from './components/Sidebar/Sidebar';
import MainDisplay from './components/MainDisplay/MainDisplay';
import GlobalTerminalSearchPanel from './components/MainDisplay/GlobalTerminalSearchPanel';
import PluginRightDock from './components/MainDisplay/PluginRightDock';
import OperationPanel from './components/OperationPanel/OperationPanel';
import StatusBar from './components/StatusBar/StatusBar';
import ConfigModal from './components/ConfigModal/ConfigModal';
import ToastContainer from './components/shared/Toast/ToastContainer';
import { useTextEditContextMenu } from './components/shared/TextEditContextMenu';
import HotkeyHelpDialog from './components/shared/HotkeyHelpDialog';
import AboutDialog from './components/shared/AboutDialog';
import UpdateDialog from './components/shared/UpdateDialog';
import PluginPanel from './components/shared/PluginPanel';
import SidebarResizeHandle from './components/shared/SidebarResizeHandle';
import RightDockResizeHandle from './components/shared/RightDockResizeHandle';
import OperationPanelResizeHandle from './components/shared/OperationPanelResizeHandle';
import ThemeProvider from './components/shared/ThemeProvider';
import { useAppInit, useSerialReceive, useToolOutput, usePopoutBridge, useAutoUpdate, useHotkeys, usePowerManagement, usePluginHost } from './hooks';
import { getActivePortId, useAppStore } from './stores/useAppStore';
import { useSystemStore } from './stores/useSystemStore';
import { saveSessionSnapshot, subscribeSessionDescriptors } from './utils/sessionSnapshot';
import { setupDiagLogCapture, setDiagLogForwardEnabled } from './utils/diagLog';
import { computeBufferLimits, getManagerPortIds, getViewportManager } from './utils/terminal/viewportManager';
import { applyUiScale } from './utils/uiScale';
import { DEFAULT_TERMINAL_FONT } from './utils/fontDefaults';
import { getPluginViews, subscribePluginViews } from './utils/pluginConfigSnapshot';
import {
  getAvailablePluginViews,
  getPluginViewState,
  placePluginView,
  retryPluginView,
  RIGHT_DOCK_SLOT_ID,
  selectRightDockView,
  startPluginViewRuntime,
  subscribePluginViewState,
} from './utils/pluginViewRuntime';
import type { PluginViewPreference, PluginViewRect } from './types/pluginViews';
import { startPluginViewOverlayGuard } from './utils/pluginViewOverlay';
import { startHostUiBridge } from './utils/hostUiBridge';
import { EditorLeaveDialog, useEditorWindowClose } from './components/shared/EditorLeaveDialog';
// 模块加载即安装前端 console 捕获（幂等），尽早收集前端诊断日志。
setupDiagLogCapture();

// ==================== Error Boundary ====================
// Inline styles are intentional: this must render even if CSS fails to load.

interface ErrorBoundaryState { hasError: boolean; error: Error | null; }
class AppErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, error: null };
  static getDerivedStateFromError(error: Error) { return { hasError: true, error }; }
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[AppErrorBoundary] Render crash:', error, info.componentStack);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div style={{ width: '100vw', height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#1e1e1e', color: '#ccc', fontFamily: DEFAULT_TERMINAL_FONT, fontSize: 14, flexDirection: 'column', gap: 12 }}>
          <div style={{ color: '#f48771', fontSize: 18, fontWeight: 'bold' }}>{i18n.t('app.errorBoundary.title')}</div>
          <div style={{ maxWidth: 600, background: '#2d2d30', padding: 16, borderRadius: 6, overflow: 'auto', maxHeight: '50vh' }}>
            <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
              {this.state.error?.message}
            </pre>
          </div>
          <button
            className="btn btn-primary"
            style={{ marginTop: 8 }}
            onClick={() => this.setState({ hasError: false, error: null })}
          >
            {i18n.t('app.errorBoundary.retry')}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const RightDockHost: React.FC = () => {
  const rightDockOpen = useSystemStore((s) => s.ui.rightDockOpen);
  const rightDockWidth = useSystemStore((s) => s.ui.rightDockWidth);
  const preference = useAppStore((s) => s.config.rightDockView ?? null);
  const zoomPercent = useAppStore((s) => s.config.uiScalePercent);
  const activePortId = useAppStore((s) => getActivePortId(s));
  useSyncExternalStore(subscribePluginViews, getPluginViews);
  const state = useSyncExternalStore(subscribePluginViewState, () => getPluginViewState(RIGHT_DOCK_SLOT_ID));

  const handleSelect = useCallback((next: PluginViewPreference | null) => {
    selectRightDockView(next);
  }, []);
  const handleClose = useCallback(() => {
    useSystemStore.getState().setUIState({ rightDockOpen: false });
  }, []);
  const handleRetry = useCallback(() => {
    retryPluginView(RIGHT_DOCK_SLOT_ID);
  }, []);
  const handleOpenSettings = useCallback(() => {
    const ui = useSystemStore.getState();
    ui.setConfigActiveTab('plugins');
    ui.toggleConfigModal(true);
  }, []);
  const handlePlace = useCallback((rect: PluginViewRect, visible: boolean) => {
    placePluginView(RIGHT_DOCK_SLOT_ID, rect, visible);
  }, []);

  if (!rightDockOpen) return null;

  const portChoices = activePortId ? getAvailablePluginViews(activePortId, 'right-dock') : [];
  const choices = [...getAvailablePluginViews(null, 'right-dock'), ...portChoices]
    .filter((choice, index, all) => all.findIndex((item) =>
      `${item.preference.pluginId}/${item.preference.installGeneration}/${item.preference.viewId}` ===
      `${choice.preference.pluginId}/${choice.preference.installGeneration}/${choice.preference.viewId}`) === index)
    .sort((a, b) => `${a.pluginName}/${a.declaration.label}`.localeCompare(`${b.pluginName}/${b.declaration.label}`));

  return (
    <>
      <RightDockResizeHandle />
      <PluginRightDock
        width={rightDockWidth}
        choices={choices}
        preference={preference}
        state={state}
        zoomPercent={zoomPercent}
        onSelect={handleSelect}
        onClose={handleClose}
        onRetry={handleRetry}
        onOpenSettings={handleOpenSettings}
        onPlace={handlePlace}
      />
    </>
  );
};

const App: React.FC = () => {
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [globalSearchInitialQuery, setGlobalSearchInitialQuery] = useState<string | undefined>(undefined);
  const openGlobalSearch = useCallback((query?: string) => {
    setGlobalSearchInitialQuery(typeof query === 'string' ? query : undefined);
    setGlobalSearchOpen(true);
  }, []);
  const handleGlobalSearchTrigger = useCallback(() => openGlobalSearch(), [openGlobalSearch]);
  const sidebarAsideRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const handleOpenGlobalSearch = (event: Event) => {
      const query = (event as CustomEvent<{ query?: string }>).detail?.query;
      openGlobalSearch(typeof query === 'string' ? query : undefined);
    };
    window.addEventListener('hypercom:open-global-search', handleOpenGlobalSearch);
    return () => window.removeEventListener('hypercom:open-global-search', handleOpenGlobalSearch);
  }, [openGlobalSearch]);
  useEditorWindowClose();
  useAppInit();
  // Serial event listeners (onSerialData / onSerialStatus /
  // onSerialReconnectHint) are set up once at app root.
  // Send actions live on useSerialSend in OperationPanel — see SRP split in useTauri.ts.
  useSerialReceive();
  useToolOutput();
  usePopoutBridge();
  useHotkeys();
  usePowerManagement();
  const helpLanguage = useAppStore((s) => s.config.language);
  const helpTheme = useAppStore((s) => s.config.theme);
  const helpUiScalePercent = useAppStore((s) => s.config.uiScalePercent);
  const helpSettingsRef = useRef({ language: helpLanguage, theme: helpTheme, uiScalePercent: helpUiScalePercent });
  helpSettingsRef.current = { language: helpLanguage, theme: helpTheme, uiScalePercent: helpUiScalePercent };
  // Help popouts have no shell capability. The main window validates and relays
  // explicit user-clicked external links on their behalf.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen('help:settings-request', () => {
      if (!disposed) void emit('help:settings', helpSettingsRef.current);
    }).then(stop => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(error => console.debug('[App] Help settings listener failed:', error));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    void emit('help:settings', helpSettingsRef.current).catch(error => console.debug('[App] Help settings broadcast failed:', error));
  }, [helpLanguage, helpTheme, helpUiScalePercent]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const isSafeExternalUrl = (value: unknown): value is string => {
      if (typeof value !== 'string' || value.length > 2048) return false;
      try {
        const url = new URL(value);
        return url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:';
      } catch {
        return false;
      }
    };
    void listen<{ url?: unknown }>('help:external-link', event => {
      if (disposed || !isSafeExternalUrl(event.payload?.url)) return;
      void open(event.payload.url).catch(error => console.debug('[App] Help external link failed:', error));
    }).then(stop => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(error => console.debug('[App] Help external-link listener failed:', error));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  // issue #12：启动自动更新检查（仅主窗）。
  useAutoUpdate();
  // issue #17：插件宿主装配（主窗单例——worker 生命周期 + RX 批转发 + config 同步）。
  usePluginHost();
  useEffect(() => {
    const stop = startPluginViewRuntime();
    const stopOverlayGuard = startPluginViewOverlayGuard();
    const stopHostUiBridge = startHostUiBridge();
    return () => { stopHostUiBridge(); stopOverlayGuard(); stop(); };
  }, []);
  // issue #7-10：全局自定义右键菜单——可编辑元素（输入框/文本域/可编辑区）显示
  // 应用自己的 剪切/复制/粘贴/全选 菜单（替代 webview 原生菜单），其余元素一律
  // 屏蔽原生菜单。取代了旧版"仅屏蔽非输入元素"的 contextmenu effect。
  const { element: textEditMenuElement } = useTextEditContextMenu();
  const sidebarWidth = useSystemStore((s) => s.ui.sidebarWidth);
  const sidebarCollapsed = useSystemStore((s) => s.ui.sidebarCollapsed);
  useLayoutEffect(() => {
    const el = sidebarAsideRef.current;
    if (!el) return;
    if (sidebarCollapsed) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }, [sidebarCollapsed]);
  const configReady = useSystemStore((s) => s.ui.configReady);
  // ConfigModal edits the store as a draft. Only apply the loaded value here;
  // saved changes are applied after a successful save in ConfigModal.
  useEffect(() => {
    if (configReady) void applyUiScale(useAppStore.getState().config.uiScalePercent);
  }, [configReady]);

  // 诊断日志开关：随 config.diagLogEnabled 同步前端日志转发（issue #5-2 对齐 wire 名）。
  const diagLogEnabled = useAppStore((s) => s.config.diagLogEnabled);
  useEffect(() => {
    setDiagLogForwardEnabled(diagLogEnabled);
  }, [diagLogEnabled]);

  // F.3: persist the session snapshot incrementally whenever tabs/paneTree
  // change (debounced). The WebView may terminate before an async invoke
  // resolves during shutdown, so the debounced save is the primary
  // persistence path — beforeunload below is only a best-effort final flush.
  useEffect(() => {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const scheduleSave = () => {
      if (timeoutId !== null) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        timeoutId = null;
        saveSessionSnapshot();
      }, 500);
    };
    const unsubscribe = useAppStore.subscribe((state, prevState) => {
      if (state.tabs === prevState.tabs && state.paneTree === prevState.paneTree) return;
      scheduleSave();
    });
    // Descriptors only: preview, ACK, playback ticks and owner changes never save.
    const unsubscribeDescriptors = subscribeSessionDescriptors(scheduleSave);
    return () => {
      unsubscribe();
      unsubscribeDescriptors();
      if (timeoutId !== null) clearTimeout(timeoutId);
    };
  }, []);

  // F.3: best-effort flush on window close (failures caught — the WebView
  // may not wait for the invoke to resolve).
  useEffect(() => {
    const handleBeforeUnload = () => {
      saveSessionSnapshot();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // 方案B（issue #14）：内存预算由每端口环形缓冲区容量承载。配置变更时把
  // 新上限同步到所有已存在的端口实例（尚未创建的实例在创建时读取最新配置）。
  const maxDisplayLines = useAppStore((s) => s.config.maxDisplayLines);
  useEffect(() => {
    const limits = computeBufferLimits();
    for (const portId of getManagerPortIds()) {
      getViewportManager(portId).applyLimits(limits);
    }
  }, [maxDisplayLines]);

  return (
    <AppErrorBoundary>
      <ThemeProvider>
        <div className="app-root">
          <h1 className="sr-only">HyperCom</h1>
          <div className="app-background" aria-hidden="true" />
          <TitleBar onGlobalSearch={handleGlobalSearchTrigger} />

          <main className="app-main">
            <aside
              ref={sidebarAsideRef}
              className="app-sidebar-col"
              aria-hidden={sidebarCollapsed}
              style={{ width: sidebarCollapsed ? 0 : sidebarWidth }}
            >
              <div style={{ width: sidebarWidth, height: '100%' }}>
                <Sidebar />
              </div>
            </aside>
            {!sidebarCollapsed && <SidebarResizeHandle />}

            <div className="app-content-col">
              <MainDisplay onGlobalSearch={handleGlobalSearchTrigger} />
              <OperationPanelResizeHandle />
              <OperationPanel />
              <PluginPanel />
            </div>
            <RightDockHost />
          </main>

          <StatusBar />
          <GlobalTerminalSearchPanel
            open={globalSearchOpen}
            initialQuery={globalSearchInitialQuery}
            onClose={() => { setGlobalSearchOpen(false); setGlobalSearchInitialQuery(undefined); }}
          />
          <ConfigModal />
          <HotkeyHelpDialog />
          <AboutDialog />
          <UpdateDialog />
          <ToastContainer />
          <EditorLeaveDialog />
          {textEditMenuElement}
        </div>
      </ThemeProvider>
    </AppErrorBoundary>
  );
};

export default App;
