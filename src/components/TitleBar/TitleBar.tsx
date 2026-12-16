import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getActivePortId, useAppStore } from '../../stores/useAppStore';
import { useSystemStore } from '../../stores/useSystemStore';
import { Settings, Search, Keyboard, BookOpen, Minus, Square, X, Minimize2, Pin, PinOff, Info, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { openHelpCenter } from '../../utils/help/helpNavigation';
import { formatPortDisplayLabel } from '../../utils/portCapabilities';

const TitleBar: React.FC<{ onGlobalSearch: () => void }> = ({ onGlobalSearch }) => {
  const toggleConfigModal = useSystemStore((state) => state.toggleConfigModal);
  const setUIState = useSystemStore((state) => state.setUIState);
  const sidebarCollapsed = useSystemStore((state) => state.ui.sidebarCollapsed);
  const rightDockOpen = useSystemStore((state) => state.ui.rightDockOpen);
  const [isMaximized, setIsMaximized] = useState(false);
  const [isPinned, setIsPinned] = useState(false);
  const { t } = useTranslation();

  // Icon-only buttons announce the same action as their tooltip.
  const sidebarToggleLabel = sidebarCollapsed ? t('titleBar.expandSidebar') : t('titleBar.collapseSidebar');
  const pinLabel = isPinned ? t('titleBar.unpinOnTop') : t('titleBar.pinOnTop');
  const maximizeLabel = isMaximized ? t('titleBar.restore') : t('titleBar.maximize');

  // F.5: derive active tab / port info with primitive selectors (no unnecessary re-renders)
  const activeTabTitle = useAppStore((s) => s.tabs.find((tab) => tab.id === s.activeTabId)?.title ?? null);
  const activePortId = useAppStore((s) => getActivePortId(s));
  const activePortLabel = useAppStore((s) => {
    const portId = getActivePortId(s);
    return portId ? formatPortDisplayLabel(s.ports.find((p) => p.id === portId), portId) : null;
  });
  const activePortStatus = useAppStore((s) => {
    const portId = getActivePortId(s);
    return s.ports.find((p) => p.id === portId)?.status ?? 'none';
  });
  const activePortBaudRate = useAppStore((s) => {
    const portId = getActivePortId(s);
    return s.ports.find((p) => p.id === portId)?.baudRate ?? null;
  });

  const titleText = useMemo(() => {
    if (activePortId) {
      const portLabel = activePortLabel ?? activePortId;
      if (activePortStatus === 'connected' && activePortBaudRate != null) {
        return `${portLabel} · ${activePortBaudRate} — HyperCom`;
      }
      if (activePortStatus !== 'none') {
        const statusText = t(`sidebar.port.status.${activePortStatus}`, { defaultValue: activePortStatus });
        return `${portLabel} (${statusText}) — HyperCom`;
      }
      return `${portLabel} — HyperCom`;
    }
    if (activeTabTitle) {
      return `${activeTabTitle} — HyperCom`;
    }
    return 'HyperCom';
  }, [activePortId, activePortLabel, activePortStatus, activePortBaudRate, activeTabTitle, t]);

  // F.5: sync OS-level window title
  useEffect(() => {
    getCurrentWindow().setTitle(titleText).catch((e) => console.debug('[TitleBar] setTitle failed:', e));
  }, [titleText]);

  useEffect(() => {
    const appWindow = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    const setup = async () => {
      try {
        const maximized = await appWindow.isMaximized();
        if (cancelled) return;
        setIsMaximized(maximized);
        unlisten = await appWindow.onResized(async () => {
          const next = await appWindow.isMaximized();
          if (!cancelled) setIsMaximized(next);
        });
        // Retire a late listener before any further native query can reject.
        if (cancelled) {
          unlisten();
          unlisten = undefined;
          return;
        }
        const pinned = await appWindow.isAlwaysOnTop();
        if (!cancelled) setIsPinned(pinned);
      } catch (e) {
        console.debug('[TitleBar] Window state setup failed:', e);
      }
    };
    setup();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const handleMinimize = () => {
    void getCurrentWindow().minimize().catch((e) => console.debug('[TitleBar] minimize failed:', e));
  };

  const handleMaximize = () => {
    void getCurrentWindow().toggleMaximize().catch((e) => console.debug('[TitleBar] maximize failed:', e));
  };

  const handleClose = () => {
    void getCurrentWindow().close().catch((e) => console.debug('[TitleBar] close failed:', e));
  };

  const handleTogglePin = () => {
    const next = !isPinned;
    getCurrentWindow()
      .setAlwaysOnTop(next)
      .then(() => setIsPinned(next))
      .catch((e) => console.debug('[TitleBar] setAlwaysOnTop failed:', e));
  };

  return (
    <div className="titlebar" data-tauri-drag-region>
      <div className="titlebar-left" data-tauri-drag-region>
        <svg width="18" height="18" viewBox="0 0 96 96" fill="none">
          <path d="M25 18 V78 M71 18 V78 M25 48 H36 V38 H48 V58 H60 V48 H71"
                stroke="currentColor" strokeWidth="10" strokeLinecap="round" strokeLinejoin="miter"/>
        </svg>
        <button
          type="button"
          className="btn btn-icon btn-sm titlebar-panel-toggle"
          title={`${sidebarToggleLabel} (Ctrl+B)`}
          aria-label={sidebarToggleLabel}
          aria-expanded={!sidebarCollapsed}
          onClick={() => setUIState({ sidebarCollapsed: !sidebarCollapsed })}
        >
          {sidebarCollapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
        </button>
        <span className="titlebar-title" data-tauri-drag-region>{titleText}</span>
      </div>

      <div className="titlebar-right">
        <button
          type="button"
          className="btn btn-icon btn-sm titlebar-help global-terminal-search-trigger"
          title={t('globalSearch.shortcut')}
          aria-label={t('globalSearch.open')}
          onClick={onGlobalSearch}
        >
          <Search size={15} />
        </button>
        <button
          type="button"
          className={`btn btn-icon btn-sm titlebar-help titlebar-pin${isPinned ? ' active' : ''}`}
          title={pinLabel}
          aria-label={pinLabel}
          aria-pressed={isPinned}
          onClick={handleTogglePin}
        >
          {isPinned ? <PinOff size={15} /> : <Pin size={15} />}
        </button>
        <button
          type="button"
          className={`btn btn-icon btn-sm titlebar-help${rightDockOpen ? ' active' : ''}`}
          title={t('pluginDock.toggle')}
          aria-label={t('pluginDock.toggle')}
          aria-pressed={rightDockOpen}
          onClick={() => setUIState({ rightDockOpen: !rightDockOpen })}
        >
          {rightDockOpen ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
        </button>
        <button
          type="button"
          className="btn btn-icon btn-sm"
          title={`${t('titleBar.settings')} (Ctrl+,)`}
          aria-label={t('titleBar.settings')}
          onClick={() => toggleConfigModal(true)}
        >
          <Settings size={15} />
        </button>
        <div className="titlebar-separator titlebar-separator-subtle" />
        <button
          type="button"
          className="btn btn-icon btn-sm titlebar-help"
          title={`${t('help.title')} (F1)`}
          aria-label={t('help.title')}
          onClick={() => { void openHelpCenter(); }}
        >
          <BookOpen size={15} />
        </button>
        <button
          type="button"
          className="btn btn-icon btn-sm titlebar-help"
          title={`${t('hotkeys.title')} (Ctrl+/)`}
          aria-label={t('hotkeys.title')}
          onClick={() => setUIState({ isHotkeyHelpOpen: true })}
        >
          <Keyboard size={15} />
        </button>
        <button
          type="button"
          className="btn btn-icon btn-sm titlebar-help"
          title={t('titleBar.about')}
          aria-label={t('titleBar.about')}
          onClick={() => setUIState({ isAboutOpen: true })}
        >
          <Info size={15} />
        </button>
        <div className="titlebar-separator" />
        <button type="button" className="titlebar-control" title={t('titleBar.minimize')} aria-label={t('titleBar.minimize')} onClick={handleMinimize}>
          <Minus size={15} />
        </button>
        <button type="button" className="titlebar-control" title={maximizeLabel} aria-label={maximizeLabel} onClick={handleMaximize}>
          {isMaximized ? <Minimize2 size={13} /> : <Square size={13} />}
        </button>
        <button type="button" className="titlebar-control titlebar-close" title={t('titleBar.close')} aria-label={t('titleBar.close')} onClick={handleClose}>
          <X size={15} />
        </button>
      </div>
    </div>
  );
};

export default TitleBar;
