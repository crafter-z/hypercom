import React, { useCallback, useState, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore, getClosingTabIds, getTabPortId, type CloseScope } from '../../stores/useAppStore';
import { releaseUnusedPortState } from '../../stores/releaseTerminalState';
import { collectLeaves } from '../../utils/paneTree';
import { runSequential } from '../../utils/sequential';
import { releaseViewportManager } from '../../utils/terminal/viewportManager';
import { getTabViewPreference, getPluginViewState, dismissPluginTab } from '../../utils/pluginViewRuntime';
import { getRxPipeline } from '../../utils/rxPipeline';
import { getPortCapabilities } from '../../utils/portCapabilities';
import { ttyService } from '../../utils/ttyService';
import { timelineCoordinator } from '../../utils/timeline';
import { closeReplayTab } from '../../utils/replay/replayRuntime';
import { resolvePaneDisplayTabId } from '../../utils/paneTabSelection';
import { useSerialConnection, usePortToolActions } from '../../hooks';
import { notifyError, notifyInfo } from '../../stores/useToastStore';
import { popoutService } from '../../services/tauri';
import TabBar from './TabBar';
import PluginViewSurface from './PluginViewSurface';
import { X, Cable, ExternalLink } from 'lucide-react';
import { useDroppable } from '@dnd-kit/core';

interface PaneProps {
  paneId: string;
  tabIds: string[];
  isFocused: boolean;
  isMultiPane: boolean;
  onFocus: () => void;
}

const Pane: React.FC<PaneProps> = ({ paneId, tabIds, isFocused, isMultiPane, onFocus }) => {
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const paneTree = useAppStore((s) => s.paneTree);
  const { t } = useTranslation();
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const storeCloseTab = useAppStore((s) => s.closeTab);
  const pinTab = useAppStore((s) => s.pinTab);
  const closeTabsToRight = useAppStore((s) => s.closeTabsToRight);
  const closeTabsToLeft = useAppStore((s) => s.closeTabsToLeft);
  const closeOtherTabs = useAppStore((s) => s.closeOtherTabs);
  const moveTabToPane = useAppStore((s) => s.moveTabToPane);
  const splitPane = useAppStore((s) => s.splitPane);
  const setTabPoppedOut = useAppStore((s) => s.setTabPoppedOut);
  const removePane = useAppStore((s) => s.removePane);
  const { openPort, closePort } = useSerialConnection();
  const { runTool, killTool, configTool } = usePortToolActions();

  // Droppable target for the empty pane area — allows tabs to be
  // dragged into this pane even when it has no SortableContext.
  const { setNodeRef: setDropRef, isOver: isDropOver } = useDroppable({
    id: paneId,
    disabled: !isMultiPane,
  });

  const cleanupClosedTab = useCallback((tabId: string, closingTabIds?: ReadonlySet<string>) => {
    const tab = useAppStore.getState().tabs.find(item => item.id === tabId);
    dismissPluginTab(tabId);
    timelineCoordinator.removeMember(tabId);
    if (tab?.kind === 'replay') closeReplayTab(tabId, closingTabIds);
    if (tab?.kind === 'serial') {
      ttyService.detach(tab.portId);
      void popoutService.closePopout('terminal', tab.portId).catch(error => console.debug('[MainDisplay] closePopout', error));
      releaseViewportManager(tab.portId);
      getRxPipeline().discardTerminalQueue(tab.portId);
    }
    return tab ? getTabPortId(tab) : null;
  }, []);

  const closeTab = useCallback((tabId: string) => {
    const portId = cleanupClosedTab(tabId);
    storeCloseTab(tabId);
    if (portId) releaseUnusedPortState(portId);
  }, [cleanupClosedTab, storeCloseTab]);

  const closeScope = useCallback((tabId: string, scope: CloseScope) => {
    const closingIds = getClosingTabIds(tabId, scope);
    const closingSet = new Set(closingIds);
    const portsToRelease = new Set<string>();
    for (const id of closingIds) {
      const portId = cleanupClosedTab(id, closingSet);
      if (portId) portsToRelease.add(portId);
    }
    if (scope === 'toRight') closeTabsToRight(tabId);
    else if (scope === 'toLeft') closeTabsToLeft(tabId);
    else closeOtherTabs(tabId);
    for (const portId of portsToRelease) releaseUnusedPortState(portId);
  }, [cleanupClosedTab, closeTabsToRight, closeTabsToLeft, closeOtherTabs]);
  const handleCloseToRight = useCallback((tabId: string) => closeScope(tabId, 'toRight'), [closeScope]);
  const handleCloseToLeft = useCallback((tabId: string) => closeScope(tabId, 'toLeft'), [closeScope]);
  const handleCloseOthers = useCallback((tabId: string) => closeScope(tabId, 'others'), [closeScope]);

  // 批量打开/断开「所有标签页」对应的串口（issue #2-1）——作用于全局 tabs
  // （跨分屏、含已弹出标签），而非仅本 pane。串行 + 条目间隔是**后端约束**：
  // 并发 open/close 会在后端抢同一个串口句柄，节流实现与 Sidebar 一键开/关
  // 共用 `runSequential`（唯一实现，100ms 默认间隔）。
  const handleConnectAllTabs = useCallback(async () => {
    const state = useAppStore.getState();
    const portIds = [...new Set(state.tabs.map(getTabPortId).filter((id): id is string => id !== null))];
    const targets = portIds.filter(id => {
      const port = state.ports.find(item => item.id === id);
      if (!port) return false;
      const caps = getPortCapabilities(port);
      return caps.canControl && !caps.isLoaned && port.status !== 'connected' && port.status !== 'connecting';
    });
    await runSequential(targets, openPort);
  }, [openPort]);

  const handleDisconnectAllTabs = useCallback(async () => {
    const state = useAppStore.getState();
    const portIds = [...new Set(state.tabs.map(getTabPortId).filter((id): id is string => id !== null))];
    const targets = portIds.filter(id => {
      const port = state.ports.find(item => item.id === id);
      if (!port) return false;
      const caps = getPortCapabilities(port);
      return caps.canControl && !caps.isLoaned && port.status === 'connected';
    });
    await runSequential(targets, closePort);
  }, [closePort]);

  // Global Ctrl/Cmd+W close-active-tab delegation: only the pane that owns
  // the target tab executes cleanupClosedTab + store close.
  useEffect(() => {
    const handleCloseActiveTab = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: string }>).detail;
      const targetId = detail?.tabId ?? useAppStore.getState().activeTabId;
      if (!targetId || !tabIds.includes(targetId)) return;
      const tab = useAppStore.getState().tabs.find((item) => item.id === targetId);
      if (!tab || tab.isPinned) return;
      closeTab(targetId);
    };
    window.addEventListener('hypercom:close-active-tab', handleCloseActiveTab);
    return () => window.removeEventListener('hypercom:close-active-tab', handleCloseActiveTab);
  }, [tabIds, closeTab]);

  // paneTabs must follow the pane's tabIds order, not the global tabs array order.
  // Array.filter preserves original array order, which breaks after reorderPaneTabIds.
  const paneTabs = tabIds.map(id => tabs.find(t => t.id === id)!).filter(Boolean);
  // visibleTabs: Chrome-style detach — popped-out tabs vanish from the main window's
  // TabBar but stay in the data model (tabs + paneTree.tabIds) for reattach-on-close.
  const visibleTabs = paneTabs.filter(tab => tab.kind !== 'serial' || !tab.poppedOut);
  const poppedOutTabs = paneTabs.filter(tab => tab.kind === 'serial' && tab.poppedOut);
  // displayTabId is always a visible (non-popped) tab or null — popped tabs never
  // render their terminal content in the main pane.
  const visibleTabIds = visibleTabs.map(t => t.id);
  const visibleTabKey = visibleTabIds.join('\u0000');
  const [localActiveTabId, setLocalActiveTabId] = useState<string | null>(() =>
    resolvePaneDisplayTabId(activeTabId, null, visibleTabIds),
  );
  const displayTabId = resolvePaneDisplayTabId(activeTabId, localActiveTabId, visibleTabIds);
  const displayTab = visibleTabs.find(t => t.id === displayTabId);

  const otherPanes = useMemo(
    () => collectLeaves(paneTree).filter(l => l.id !== paneId),
    [paneTree, paneId],
  );

  const handleTabClick = useCallback((tabId: string) => {
    onFocus();
    setActiveTab(tabId);
    setLocalActiveTabId(tabId);
  }, [onFocus, setActiveTab]);

  // detach：标记标签弹出 + 开窗（open_popout 对已存在窗口仅聚焦，重复弹出安全）。
  // 若弹出的标签是当前活动/显示标签，焦点迁移到下一个可见（非弹出）标签，
  // 使主窗内容区不会停留在"已被弹出"的空洞状态。
  const handlePopOut = useCallback((tabId: string) => {
    const state = useAppStore.getState();
    const tab = state.tabs.find(item => item.id === tabId);
    if (!tab) return;
    if (tab.kind === 'plugin' || (getTabViewPreference(tab) && getPluginViewState(tab.id).status !== 'unavailable')) {
      notifyInfo('pluginViews.popoutUnsupported');
      return;
    }
    const portId = getTabPortId(tab);
    if (!portId) return;
    if (state.ports.find(port => port.id === portId)?.mode === 'tty') { notifyInfo('tty.popoutUnsupported'); return; }
    setTabPoppedOut(tabId, true);
    if (state.activeTabId === tabId) {
      const next = tabIds.find(id => id !== tabId && state.tabs.some(item => item.id === id && (item.kind !== 'serial' || !item.poppedOut)));
      if (next) { setActiveTab(next); setLocalActiveTabId(next); }
    }
    void popoutService.openPopout('terminal', portId, () => {
      const current = useAppStore.getState().tabs.find(item => item.id === tabId);
      return current?.kind === 'serial' && current.portId === portId && current.poppedOut === true;
    }).catch(error => {
      const current = useAppStore.getState().tabs.find(item => item.id === tabId);
      if (current?.kind !== 'serial' || !current.poppedOut) return;
      setTabPoppedOut(tabId, false);
      notifyError(error);
    });
  }, [setTabPoppedOut, tabIds, setActiveTab]);

  const handleReattach = useCallback((tabId: string) => {
    const tab = useAppStore.getState().tabs.find(item => item.id === tabId);
    if (tab?.kind !== 'serial') return;
    setTabPoppedOut(tabId, false);
    void popoutService.closePopout('terminal', tab.portId).catch(error => console.debug('[MainDisplay] closePopout', error));
  }, [setTabPoppedOut]);

  const handleMoveTabToPane = useCallback((tabId: string, targetPaneId: string) => {
    moveTabToPane(tabId, targetPaneId);
    if (tabId === localActiveTabId && paneTabs.length <= 1) {
      setLocalActiveTabId(null);
    }
  }, [moveTabToPane, localActiveTabId, paneTabs.length]);

  useEffect(() => {
    // Keep the pane-local selection in sync whenever this pane is the source
    // of a global activation (open, keyboard shortcut, output click, etc.).
    // When focus moves to another pane, preserve the last valid local tab.
    setLocalActiveTabId(current => resolvePaneDisplayTabId(activeTabId, current, visibleTabIds));
  }, [activeTabId, visibleTabKey]);

  const handleSplit = useCallback((direction: 'horizontal' | 'vertical') => {
    if (displayTabId) {
      setActiveTab(displayTabId);
    } else {
      onFocus();
    }
    splitPane(direction, paneId);
  }, [displayTabId, setActiveTab, onFocus, splitPane, paneId]);

  return (
    <div
      className={`pane-container-inner${isFocused ? ' pane-focused' : ''}`}
      onClick={onFocus}
    >
      <div
        ref={isMultiPane && paneTabs.length > 0 ? setDropRef : undefined}
        className={`pane-tabbar-header${isMultiPane && paneTabs.length > 0 && isDropOver ? ' drop-active' : ''}`}
      >
        <div className="pane-tabbar-slot">
          <TabBar
            tabs={visibleTabs}
            activeTabId={displayTabId}
            isMultiPane={isMultiPane}
            onTabClick={handleTabClick}
            onTabClose={closeTab}
            onTabPin={pinTab}
            onCloseToRight={handleCloseToRight}
            onCloseToLeft={handleCloseToLeft}
            onCloseOthers={handleCloseOthers}
            onPopOut={handlePopOut}
            moveToPaneTargets={otherPanes}
            onMoveToPane={handleMoveTabToPane}
            onSplitVertical={() => handleSplit('vertical')}
            onSplitHorizontal={() => handleSplit('horizontal')}
            onClosePane={isMultiPane ? () => removePane(paneId) : undefined}
            onConnectAllTabs={handleConnectAllTabs}
            onDisconnectAllTabs={handleDisconnectAllTabs}
            onRunTool={runTool}
            onKillTool={killTool}
            onConfigTool={configTool}
          />
        </div>
      </div>

      {visibleTabs.length > 0 && poppedOutTabs.length > 0 && (
        <div className="pane-popped-strip" role="status">
          <ExternalLink size={12} className="pane-popped-icon" aria-hidden="true" />
          <div className="pane-popped-items">
            {poppedOutTabs.map(pt => (
              <span key={pt.id} className="pane-popped-chip">
                <span>{t('terminalPopout.poppedOutHint', { port: pt.title || pt.id })}</span>
                <button
                  type="button"
                  className="btn btn-sm pane-popped-reattach"
                  onClick={(e) => { e.stopPropagation(); handleReattach(pt.id); }}
                >
                  {t('terminalPopout.reattach')}
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      {visibleTabs.length > 0 && displayTab ? (
        <div
          className="pane-terminal-wrap"
          onClick={() => {
            // Clicking the output area activates the pane's displayed tab,
            // which also moves the operation-panel target (issue #5-8).
            const target = displayTabId;
            if (target && useAppStore.getState().activeTabId !== target) {
              setActiveTab(target); // also sets focusedPaneId via the store action
            }
          }}
        >
          {visibleTabs.map(tab => <PluginViewSurface key={tab.id} tab={tab} hidden={tab.id !== displayTabId} />)}
        </div>
      ) : paneTabs.length > 0 ? (
        // All tabs in this pane are popped out — Chrome-style detach: content area
        // shows per-tab "popped out" hint with an explicit Reattach affordance. This
        // avoids the misleading "double-click to add port" generic empty state.
        <div className="terminal-empty-state">
          <Cable size={30} strokeWidth={1.5} className="empty-state-icon" />
          {paneTabs.filter(tab => tab.kind === 'serial' && tab.poppedOut).map(pt => (
            <div key={pt.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
              <span className="empty-state-text">
                {t('terminalPopout.poppedOutHint', { port: pt.title || pt.id })}
              </span>
              <button
                className="btn btn-sm"
                onClick={(e) => { e.stopPropagation(); handleReattach(pt.id); }}
              >
                {t('terminalPopout.reattach')}
              </button>
            </div>
          ))}
        </div>
      ) : paneTabs.length === 0 ? (
        <div
          ref={isMultiPane ? setDropRef : undefined}
          className={`terminal-empty-state${isDropOver ? ' drop-active' : ''}`}
        >
          <Cable size={30} strokeWidth={1.5} className="empty-state-icon" />
          <span className="empty-state-text">
            {isDropOver ? t('pane.emptyState.dropToMove') : isMultiPane ? t('pane.emptyState.dropOrDoubleClick') : t('pane.emptyState.doubleClick')}
          </span>
          {isMultiPane && (
            <button
              className="btn btn-sm"
              title={t('pane.emptyState.closePane')}
              onClick={(e) => { e.stopPropagation(); removePane(paneId); }}
            >
              <X size={12} /> {t('pane.emptyState.closePaneButton')}
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
};

export default Pane;
