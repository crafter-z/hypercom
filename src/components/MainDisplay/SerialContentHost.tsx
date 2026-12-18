import React, { useEffect, useSyncExternalStore } from 'react';
import { useAppStore } from '../../stores/useAppStore';
import { getTabContentPlacements, subscribeTabContentPlacement } from '../../utils/tabContentPlacement';
import { getTabViewPreference } from '../../utils/pluginViewRuntime';
import { getViewportManager } from '../../utils/terminal/viewportManager';
import { registerGlobalTerminalSearch } from './globalTerminalSearch';
import TerminalView from './TerminalView';
import ReplayView from './ReplayView';

const TtyView = React.lazy(() => import('./TtyView'));

const PoppedOutSearchRegistration: React.FC<{ tabId: string; portId: string }> = ({ tabId, portId }) => {
  useEffect(() => {
    const vm = getViewportManager(portId);
    return registerGlobalTerminalSearch({
      id: portId,
      tabId,
      portId,
      manager: vm,
      onReveal: (hit) => {
        useAppStore.getState().setActiveTab(tabId);
        if (vm.isSearchHitValid(hit)) vm.revealSearchHit(hit);
      },
    });
  }, [tabId, portId]);
  return null;
};

/** Own stock source instances outside the changing pane tree. */
const SerialContentHost: React.FC = () => {
  const tabs = useAppStore(state => state.tabs);
  const ports = useAppStore(state => state.ports);
  const placements = useSyncExternalStore(subscribeTabContentPlacement, getTabContentPlacements);
  return <div className="serial-content-host">
    {tabs.map(tab => {
      if (tab.kind === 'plugin') return null;
      const portId = tab.kind === 'serial' ? tab.portId : undefined;
      const tty = ports.find(port => port.id === portId)?.mode === 'tty';
      if (tab.kind === 'serial' && tab.poppedOut) {
        return !tty && !getTabViewPreference(tab)
          ? <PoppedOutSearchRegistration key={tab.id} tabId={tab.id} portId={tab.portId} />
          : null;
      }
      const placement = placements[tab.id];
      const visible = placement?.visible === true && placement.stockVisible;
      const rect = placement?.rect ?? { x: 0, y: 0, width: 0, height: 0 };
      return <div key={tab.id} className="serial-content-layer" data-port-id={portId} data-tab-id={tab.id} style={{
        left: rect.x, top: rect.y, width: rect.width, height: rect.height,
        display: visible ? 'flex' : 'none',
      }} onPointerDown={() => useAppStore.getState().setActiveTab(tab.id)}>
        {tab.kind === 'replay' ? <ReplayView tab={tab} hidden={!visible} />
          : tty ? <React.Suspense fallback={null}><TtyView portId={tab.portId} hidden={!visible} /></React.Suspense>
          : <TerminalView tabId={tab.id} portId={tab.portId} timelineEnabled={placement?.stockVisible !== false} hidden={!visible} />}
      </div>;
    })}
  </div>;
};
export default SerialContentHost;
