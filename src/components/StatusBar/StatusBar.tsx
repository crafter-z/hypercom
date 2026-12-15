import React, { useState, useEffect, useRef, useCallback, useSyncExternalStore } from 'react';
import { useOutsideDismiss } from '../shared/useOutsideDismiss';
import { usePluginViewOverlay } from '../shared/usePluginViewOverlay';
import { useTranslation } from 'react-i18next';
import i18n from '../../i18n';
import { getActivePortId, useAppStore } from '../../stores/useAppStore';
import { useSystemStore } from '../../stores/useSystemStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { Cpu, MemoryStick, ArrowUpCircle, ArrowDownCircle, PlugZap, Timer, Info } from 'lucide-react';
import { useSystemStatus } from '../../hooks';
import { readJsHeapMb } from '../../utils/jsHeap';
import { trafficStats } from '../../utils/trafficStats';
import { safeCssColor } from '../../utils/cssColor';
import { pad2 } from '../../utils/timeFormat';
import {
  dispatchPluginStatusBarClick,
  getPluginStatusBarSnapshot,
  subscribePluginStatusBar,
  type RegisteredStatusBarItem,
} from '../../utils/pluginStatusBarRegistry';
import { pluginIcon } from '../Sidebar/pluginIcon';
import DisconnectBanner from './DisconnectBanner';
import NotificationCenter from './NotificationCenter';

/** Format bytes/sec with auto-scaling */
function formatRate(bytesPerSec: number): string {
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / 1024 / 1024).toFixed(2)} MB/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

/** Format milliseconds as HH:MM:SS */
function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

interface RateSnapshot {
  ts: number;
  rx: number;
  tx: number;
}

interface RateDisplay {
  duration: string;
  rxRate: number;
  txRate: number;
  peakRx: number;
  peakTx: number;
}

const SEMANTIC_STATUS_COLOR_CLASSES: Record<string, string> = {
  accent: 'is-color-accent',
  success: 'is-color-success',
  warning: 'is-color-warning',
  error: 'is-color-error',
  muted: 'is-color-muted',
};

const PluginStatusBarItem: React.FC<{ item: RegisteredStatusBarItem }> = ({ item }) => {
  const colorClass = item.colorKind === 'semantic' && item.color
    ? SEMANTIC_STATUS_COLOR_CLASSES[item.color] ?? ''
    : '';
  const inlineColor = item.colorKind === 'css' ? safeCssColor(item.color) : null;
  const className = [
    'statusbar-item',
    'statusbar-plugin-item',
    item.clickable ? 'is-clickable' : '',
    colorClass,
  ].filter(Boolean).join(' ');
  const style = inlineColor ? { color: inlineColor } : undefined;
  const title = item.tooltip || `${item.pluginName}: ${item.text}`;

  if (item.clickable) {
    return (
      <button
        type="button"
        className={className}
        style={style}
        title={title}
        aria-label={title}
        onClick={() => dispatchPluginStatusBarClick(item.pluginId, item.id)}
      >
        {item.icon ? pluginIcon(item.icon, 12) : null}
        <span className="statusbar-plugin-item-text">{item.text}</span>
      </button>
    );
  }

  return (
    <span className={className} style={style} title={title}>
      {item.icon ? pluginIcon(item.icon, 12) : null}
      <span className="statusbar-plugin-item-text">{item.text}</span>
    </span>
  );
};

const StatusBar: React.FC = () => {
  const pluginStatus = useSyncExternalStore(subscribePluginStatusBar, getPluginStatusBarSnapshot);
  const systemStatus = useSystemStore((s) => s.systemStatus);
  const activePortId = useAppStore((s) => getActivePortId(s));
  // Subscribe only to the active port's counters. Subscribing to the whole map
  // makes every port's 1s traffic flush re-render the status bar even when the
  // user is looking at a different port.
  const activeTraffic = useSystemStore((s) => activePortId ? s.trafficStats[activePortId] : null);
  const activeConnectedAt = useTerminalStore((s) => activePortId ? s.terminals[activePortId]?.connectedAt ?? null : null);
  const connectedCount = useAppStore((s) => s.ports.reduce(
    (count, port) => count + (port.status === 'connected' ? 1 : 0),
    0,
  ));
  const { t } = useTranslation();

  useSystemStatus(5000);

  const [now, setNow] = useState(new Date());
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsRef = useRef<HTMLDivElement>(null);
  const closeDetails = useCallback(() => setDetailsOpen(false), []);
  useOutsideDismiss(detailsRef, closeDetails, detailsOpen);
  const panelRef = useRef<HTMLDivElement>(null);
  const detailsReady = usePluginViewOverlay(detailsOpen, panelRef);

  // F.4: rate + duration state (updated once per second, NOT on every serial event)
  const [rateDisplay, setRateDisplay] = useState<RateDisplay | null>(null);
  const rateWindowRef = useRef<RateSnapshot[]>([]);
  const peakRef = useRef<{ rx: number; tx: number }>({ rx: 0, tx: 0 });
  const prevConnectedAtRef = useRef<number | null>(null);
  const prevRatePortRef = useRef<string | null>(null);

  const computeRateDisplay = useCallback(() => {
    const portId = getActivePortId(useAppStore.getState());
    if (!portId) {
      setRateDisplay(null);
      prevRatePortRef.current = null;
      prevConnectedAtRef.current = null;
      rateWindowRef.current = [];
      peakRef.current = { rx: 0, tx: 0 };
      return;
    }

    const term = useTerminalStore.getState().terminals[portId];
    const connectedAt = term?.connectedAt ?? null;

    // Reset window + peak on reconnect or port change
    if (portId !== prevRatePortRef.current || connectedAt !== prevConnectedAtRef.current) {
      prevRatePortRef.current = portId;
      prevConnectedAtRef.current = connectedAt;
      rateWindowRef.current = [];
      peakRef.current = { rx: 0, tx: 0 };
    }

    if (connectedAt == null) {
      setRateDisplay(null);
      return;
    }

    const stats = useSystemStore.getState().trafficStats[portId];
    const rx = stats?.rxTotal ?? 0;
    const tx = stats?.txTotal ?? 0;
    const ts = Date.now();

    // Push snapshot, keep last 6 (for 5-second window)
    const window = rateWindowRef.current;
    window.push({ ts, rx, tx });
    if (window.length > 6) window.shift();

    // Compute rate over the window
    let rxRate = 0;
    let txRate = 0;
    if (window.length >= 2) {
      const oldest = window[0];
      const newest = window[window.length - 1];
      const dtSec = (newest.ts - oldest.ts) / 1000;
      if (dtSec > 0) {
        rxRate = Math.max(0, (newest.rx - oldest.rx) / dtSec);
        txRate = Math.max(0, (newest.tx - oldest.tx) / dtSec);
      }
    }

    // Track peak
    if (rxRate > peakRef.current.rx) peakRef.current.rx = rxRate;
    if (txRate > peakRef.current.tx) peakRef.current.tx = txRate;

    setRateDisplay({
      duration: formatDuration(ts - connectedAt),
      rxRate,
      txRate,
      peakRx: peakRef.current.rx,
      peakTx: peakRef.current.tx,
    });
  }, []);

  // Recompute immediately when switching active port or connection state so
  // the previous port's readout never lingers for up to 1 second.
  useEffect(() => {
    computeRateDisplay();
  }, [activePortId, activeConnectedAt, computeRateDisplay]);

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(new Date());
      computeRateDisplay();
    }, 1000);
    return () => clearInterval(timer);
  }, [computeRateDisplay]);

  const handleResetTraffic = useCallback(() => {
    const portId = getActivePortId(useAppStore.getState());
    if (!portId) return;
    trafficStats.flushNow();
    useSystemStore.getState().clearTrafficStats(portId);
    rateWindowRef.current = [];
    peakRef.current = { rx: 0, tx: 0 };
    computeRateDisplay();
  }, [computeRateDisplay]);

  const formatBytes = (bytes: number): string => {
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    return `${bytes} B`;
  };

  const jsHeap = readJsHeapMb();

  return (
    <>
    <DisconnectBanner />
    <footer className="statusbar">
      <div className="statusbar-left">
        {activePortId && (
          <span className="statusbar-item statusbar-value statusbar-primary statusbar-port" title={activePortId}>
            {activePortId}
          </span>
        )}
        <span className="statusbar-item statusbar-secondary statusbar-system-state">
          <span className={systemStatus.status === 'high_load' ? 'statusbar-dot warning' : 'statusbar-dot'} />
          {systemStatus.status === 'high_load' ? t('statusBar.highLoad') : t('statusBar.normal')}
        </span>
        {connectedCount > 0 && (
          <span className="statusbar-item statusbar-connected statusbar-secondary">
            <PlugZap size={12} />
            {t('statusBar.connectedCount', { count: connectedCount })}
          </span>
        )}
        <span
          className="statusbar-item statusbar-secondary statusbar-process"
          title={`${t('statusBar.processMem')} ${systemStatus.memoryUsedMb}MB · CPU ${systemStatus.cpuUsage.toFixed(1)}%`}
          aria-label={`${t('statusBar.processMem')} ${systemStatus.memoryUsedMb}MB · CPU ${systemStatus.cpuUsage.toFixed(1)}%`}
        >
          <MemoryStick size={12} />
          {jsHeap > 0 ? `${t('statusBar.jsHeap')} ${jsHeap}MB · ` : ''}
          {t('statusBar.processMem')} {systemStatus.memoryUsedMb}MB
          <Cpu size={12} /> {systemStatus.cpuUsage.toFixed(1)}%
        </span>
        {pluginStatus.left.map((item) => (
          <PluginStatusBarItem key={item.key} item={item} />
        ))}
      </div>

      <div className="statusbar-right">
        {rateDisplay && (
          <span className="statusbar-item statusbar-rate-group statusbar-secondary" title={t('statusBar.rate.tooltip')}>
            <Timer size={12} />
            <span className="statusbar-duration">{rateDisplay.duration}</span>
            <span className="statusbar-rate-sep">|</span>
            <span className="statusbar-rx">
              {t('statusBar.rate.rx')} {formatRate(rateDisplay.rxRate)}
              <span className="statusbar-peak"> ({t('statusBar.rate.peak')} {formatRate(rateDisplay.peakRx)})</span>
            </span>
            <span className="statusbar-rate-sep">|</span>
            <span className="statusbar-tx">
              {t('statusBar.rate.tx')} {formatRate(rateDisplay.txRate)}
            </span>
          </span>
        )}
        {activeTraffic ? (
          <button
            type="button"
            className="statusbar-traffic-btn statusbar-primary"
            title={t('statusBar.resetTrafficTooltip')}
            aria-label={t('statusBar.resetTrafficTooltip')}
            onClick={handleResetTraffic}
          >
            <span className="statusbar-item statusbar-tx">
              <ArrowUpCircle size={12} />
              TX: {formatBytes(activeTraffic.txTotal)}
            </span>
            <span className="statusbar-item statusbar-rx">
              <ArrowDownCircle size={12} />
              RX: {formatBytes(activeTraffic.rxTotal)}
            </span>
          </button>
        ) : activePortId ? (
          <span className="statusbar-item statusbar-primary">{t('statusBar.noTraffic')}</span>
        ) : (
          <span className="statusbar-item statusbar-primary">{t('statusBar.noPortSelected')}</span>
        )}
        {pluginStatus.right.map((item) => (
          <PluginStatusBarItem key={item.key} item={item} />
        ))}
        <div className="statusbar-details" ref={detailsRef}>
          <button type="button" className="icon-btn" aria-expanded={detailsOpen}
            title={t('statusBar.details')} aria-label={t('statusBar.details')}
            onClick={() => setDetailsOpen(open => !open)}><Info size={13} /></button>
          {detailsOpen && <div ref={panelRef} data-plugin-view-cutout style={{ visibility: detailsReady ? undefined : 'hidden' }} className="statusbar-details-panel" role="dialog" aria-label={t('statusBar.details')}>
            <strong>{t('statusBar.details')}</strong>
            <span>{t('statusBar.processMem')}: {systemStatus.memoryUsedMb} MB · CPU {systemStatus.cpuUsage.toFixed(1)}%</span>
            {jsHeap > 0 && <span>{t('statusBar.jsHeap')}: {jsHeap} MB</span>}
            {rateDisplay && <>
              <span>{rateDisplay.duration}</span>
              <span>{t('statusBar.rate.rx')} {formatRate(rateDisplay.rxRate)} · {t('statusBar.rate.peak')} {formatRate(rateDisplay.peakRx)}</span>
              <span>{t('statusBar.rate.tx')} {formatRate(rateDisplay.txRate)} · {t('statusBar.rate.peak')} {formatRate(rateDisplay.peakTx)}</span>
            </>}
          </div>}
        </div>
        <span className="statusbar-primary"><NotificationCenter /></span>
        <span className="statusbar-item statusbar-secondary">
          {now.toLocaleTimeString(i18n.language === 'en-US' ? 'en-US' : 'zh-CN')}
        </span>
      </div>
    </footer>
    </>
  );
};

export default StatusBar;
