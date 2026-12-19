import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useAppStore } from '../../stores/useAppStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { useRuleStore } from '../../stores/useRuleStore';
import { eventService, popoutEventService, storageService } from '../../services/tauri';
import type { PopoutTerminalRevealPayload, PopoutTimelineSyncPayload, PopoutTimelineTargetPayload } from '../../services/tauri';
import { useSystemStore } from '../../stores/useSystemStore';
import { computeBufferLimits, getViewportManager, normalizeReceivedTerminalLines, replaceTerminalLines, snapshotTerminalLines } from '../../utils/terminal/viewportManager';
import { createPopoutTimelineBridge, timelineCoordinator, type PopoutTimelineBridge } from '../../utils/timeline';
import { usePortSerialFeed } from './usePortSerialFeed';
import TerminalView from '../MainDisplay/TerminalView';
import { TimelineWorkspace } from '../MainDisplay/TimelineControls';

/** 快照交接超时（ms）：超时无条件开闸，见 `openGate` 兜底说明。 */
const SNAPSHOT_FALLBACK_MS = 1000;

interface TerminalPopoutProps {
  portId: string;
}

function ensurePopoutTab(tabId: string, portId: string): void {
  const state = useAppStore.getState();
  const existing = state.tabs.find((t) => t.id === tabId);
  if (!existing) {
    useAppStore.setState({
      tabs: [
        ...state.tabs.filter((t) => !(t.kind === 'serial' && t.portId === portId && t.id.startsWith('popout-terminal:'))),
        {
          id: tabId,
          title: portId,
          kind: 'serial',
          portId,
          isPinned: false,
          splitPaneId: 'main',
        },
      ],
      activeTabId: tabId,
    });
  } else if (state.activeTabId !== tabId) {
    state.setActiveTab(tabId);
  }
}

/**
 * 终端弹出窗内容（detach 语义的独立窗）。复用主窗 `<TerminalView>`——
 * 喂给它**本窗自己的** useTerminalStore 实例即可获得虚拟滚动 / 搜索 / 显示控制 /
 * 协议帧着色 / 时间线联动 / 右键菜单。
 *
 * 架构原则（贯穿柔性工作区）：弹窗与主窗不共享可变前端态，只交换意图/事件。
 * - 历史：终端行是主窗内存态（不在 SQLite）。mount 时发 `popout:terminal:request-snapshot`，
 *   主窗经 `popout:terminal:snapshot` 一次性回推当前缓冲 + 显示态 + 端口元数据（request→reply 避免竞态）。
 * - 实时：后端 `serial:data` 是广播，字节经 `usePortSerialFeed` 交给本窗的 RxPipeline
 *   与 `ProtocolFrameReassembler`；主窗 TX 回显、`serial:external-tx`、`serial:note` 同步写入。
 * - 配置与时间线：加载并订阅规则更新；时间线组与位置通过 `popout:timeline:*` 跨窗双向同步。
 */
const TerminalPopout: React.FC<TerminalPopoutProps> = ({ portId }) => {
  const { t } = useTranslation();
  const [tabId, setTabId] = useState(() => `popout-terminal:${portId}`);
  const tabIdRef = useRef(tabId);
  tabIdRef.current = tabId;
  const timelineBridgeRef = useRef<PopoutTimelineBridge | null>(null);
  const pendingRevealRef = useRef<PopoutTerminalRevealPayload | null>(null);
  const gateOpenedRef = useRef(false);

  // PopoutShell loads the shared config once for this WebView.
  const { openGate, portStatus, applyPortMeta } = usePortSerialFeed(portId);

  useEffect(() => {
    const fallbackId = `popout-terminal:${portId}`;
    setTabId(fallbackId);
    ensurePopoutTab(fallbackId, portId);
  }, [portId]);

  useEffect(() => {
    ensurePopoutTab(tabId, portId);
    timelineBridgeRef.current?.setSlotId(tabId);
  }, [tabId, portId]);

  useEffect(() => {
    // OS window title mirrors the main-window convention: "HyperCom — <portId>"
    // so the user can identify the window from the taskbar/Alt-Tab. Fire-and-forget;
    // a failure (webview not yet attached) only logs at debug level.
    getCurrentWindow()
      .setTitle(`HyperCom — ${portId}`)
      .catch((e) => console.debug('[TerminalPopout] setTitle failed:', e));
  }, [portId]);

  const revealRecord = useCallback(
    (payload: PopoutTerminalRevealPayload) => {
      const vm = getViewportManager(portId);
      if (payload.displayFormat === 'hex') {
        useTerminalStore.getState().setTerminalConfig(portId, { displayFormat: 'hex' });
        vm.updateConfig({ displayFormat: 'hex' });
      }
      useTerminalStore.getState().setTerminalConfig(portId, { scrollLocked: false });
      vm.setLocked(false);

      const currentTabId = tabIdRef.current;
      const group = timelineCoordinator.groupForSlot(currentTabId);
      if (group) {
        const participant = timelineCoordinator.participantForSlot(currentTabId);
        if (participant) {
          const token = timelineCoordinator.beginNavigation(participant.participantId);
          if (token) timelineCoordinator.endNavigation(token, { timeMs: payload.timestamp });
        }
      }

      const lookup = vm.lookupTime(payload.timestamp);
      if (lookup.seq === undefined) return;
      let matchedSeq = lookup.seq;
      if (payload.direction) {
        const firstSeq = vm.buffer.firstSeq;
        const lastSeq = vm.buffer.lastSeq;
        for (let seq = Math.max(firstSeq, lookup.seq - 8); seq <= Math.min(lastSeq, lookup.seq + 8); seq++) {
          const candidate = vm.buffer.getBySeq(seq);
          if (candidate && candidate.timestamp === payload.timestamp && candidate.direction === payload.direction) {
            matchedSeq = seq;
            break;
          }
        }
      }
      const line = vm.buffer.getBySeq(matchedSeq);
      const generation = vm.createSearchSource().getState().generation;
      const spans = (payload.spans ?? [])
        .filter((s) => payload.startSeq === undefined || s.seq === payload.startSeq)
        .map((s) => ({ ...s, seq: matchedSeq }));
      vm.revealSearchHit({
        sourceId: portId,
        generation,
        startSeq: matchedSeq,
        endSeq: matchedSeq,
        spans,
        timestamp: line?.timestamp ?? payload.timestamp,
        direction: line?.direction ?? (payload.direction === 'TX' || payload.direction === 'NOTE' ? payload.direction : 'RX'),
      });
    },
    [portId],
  );

  useEffect(() => {
    useTerminalStore.getState().ensureTerminal(portId);
    getViewportManager(portId);
    let cancelled = false;
    const unlisteners: Array<() => void> = [];
    const retain = (u: () => void) => {
      if (cancelled) u();
      else unlisteners.push(u);
    };

    const applyLimits = () => {
      if (!cancelled) getViewportManager(portId).applyLimits(computeBufferLimits());
    };
    const unsubscribe = useSystemStore.subscribe((state) => {
      if (state.ui.configReady) {
        applyLimits();
        unsubscribe();
      }
    });
    if (useSystemStore.getState().ui.configReady) {
      applyLimits();
      unsubscribe();
    }

    const loadRules = () => {
      if (typeof storageService.loadHighlightSets === 'function') {
        storageService
          .loadHighlightSets()
          .then((sets) => { if (!cancelled) useRuleStore.getState().setHighlightRuleSets(sets); })
          .catch((e) => console.debug('[TerminalPopout] loadHighlightSets failed:', e));
      }
      if (typeof storageService.loadProtocolTemplates === 'function') {
        storageService
          .loadProtocolTemplates()
          .then((templates) => { if (!cancelled) useRuleStore.getState().setProtocolTemplates(templates); })
          .catch((e) => console.debug('[TerminalPopout] loadProtocolTemplates failed:', e));
      }
    };
    loadRules();

    listen('config:changed', () => {
      if (!cancelled) loadRules();
    })
      .then(retain)
      .catch((e) => console.debug('[TerminalPopout] listen config:changed failed:', e));

    if (typeof eventService?.onConfigUpdated === 'function') {
      eventService
        .onConfigUpdated((payload) => {
          if (cancelled || !payload?.config) return;
          useAppStore.getState().setConfig(payload.config);
          useRuleStore.getState().setHighlightRuleSets(payload.config.highlightRuleSets ?? []);
          useRuleStore.getState().setProtocolTemplates(payload.config.protocolTemplates ?? []);
        })
        .then(retain)
        .catch((e) => console.debug('[TerminalPopout] onConfigUpdated failed:', e));
    }

    const bridge = createPopoutTimelineBridge({
      portId,
      slotId: tabIdRef.current,
      emitFromPopout: (payload) => {
        if (typeof popoutEventService?.emitTimelineFromPopout === 'function') {
          return popoutEventService.emitTimelineFromPopout(payload);
        }
        return emit('popout:timeline:from-popout', payload);
      },
    });
    timelineBridgeRef.current = bridge;

    const subscribeTimelineSync = typeof popoutEventService?.onTimelineSync === 'function'
      ? popoutEventService.onTimelineSync
      : (cb: (payload: PopoutTimelineSyncPayload) => void) => listen<PopoutTimelineSyncPayload>('popout:timeline:sync', (e) => cb(e.payload));
    subscribeTimelineSync((payload) => {
      if (cancelled) return;
      bridge.applySync(payload);
    })
      .then(retain)
      .catch((e) => console.debug('[TerminalPopout] onTimelineSync failed:', e));

    const subscribeTimelineTarget = typeof popoutEventService?.onTimelineTarget === 'function'
      ? popoutEventService.onTimelineTarget
      : (cb: (payload: PopoutTimelineTargetPayload) => void) => listen<PopoutTimelineTargetPayload>('popout:timeline:target', (e) => cb(e.payload));
    subscribeTimelineTarget((payload) => {
      if (cancelled) return;
      bridge.applyTarget(payload);
    })
      .then(retain)
      .catch((e) => console.debug('[TerminalPopout] onTimelineTarget failed:', e));

    const subscribeReveal = typeof popoutEventService?.onTerminalReveal === 'function'
      ? popoutEventService.onTerminalReveal
      : (cb: (payload: PopoutTerminalRevealPayload) => void) => listen<PopoutTerminalRevealPayload>('popout:terminal:reveal', (e) => cb(e.payload));
    subscribeReveal((payload) => {
      if (cancelled || payload.portId !== portId) return;
      if (!gateOpenedRef.current) {
        pendingRevealRef.current = payload;
        return;
      }
      revealRecord(payload);
    })
      .then(retain)
      .catch((e) => console.debug('[TerminalPopout] onTerminalReveal failed:', e));

    return () => {
      cancelled = true;
      unsubscribe();
      unlisteners.forEach((u) => u());
      bridge.dispose();
      if (timelineBridgeRef.current === bridge) timelineBridgeRef.current = null;
    };
  }, [portId, revealRecord]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    let gateOpened = false;
    gateOpenedRef.current = false;
    pendingRevealRef.current = null;
    const fallbackTimer = setTimeout(() => openSnapshot(null), SNAPSHOT_FALLBACK_MS);

    /** 交接只做一次：快照到达或兜底超时，先到者胜。 */
    function openSnapshot(lastTs: number | null) {
      if (gateOpened) return;
      gateOpened = true;
      gateOpenedRef.current = true;
      clearTimeout(fallbackTimer);
      openGate(lastTs);
      if (pendingRevealRef.current) {
        const pending = pendingRevealRef.current;
        pendingRevealRef.current = null;
        requestAnimationFrame(() => {
          if (!cancelled) revealRecord(pending);
        });
      }
    }

    void (async () => {
      try {
        // 监听器注册是异步的：必须 await 就绪后再请求快照，否则主窗的 reply
        // 会早于监听器到达而丢失。
        const u = await popoutEventService.onTerminalSnapshot((payload) => {
          if (cancelled) return;
          if (payload.portId !== portId) return;
          if (payload.tabId) {
            setTabId(payload.tabId);
            ensurePopoutTab(payload.tabId, portId);
            timelineBridgeRef.current?.setSlotId(payload.tabId);
          }
          if (payload.portMeta) {
            applyPortMeta(payload.portMeta);
          }
          const { lines: wireLines, ...display } = payload.terminal;
          // Tauri serializes Uint8Array as number[] on the event wire. Rebuild
          // typed arrays before the buffer sees them: decode/render call
          // TextDecoder.decode(rawData) and rawData.subarray(), both of which
          // throw on a plain array.
          const lines = normalizeReceivedTerminalLines(wireLines);
          const { encoding, ...patch } = display;
          const terminal = useTerminalStore.getState();
          // encoding 只经 setTerminalEncoding（store 契约禁止经 setTerminalConfig
          // 写它——渲染器要靠这次切换重解码惰性行）。
          terminal.setTerminalConfig(portId, patch);
          if (encoding) terminal.setTerminalEncoding(portId, encoding);
          const lastTs = lines.length > 0 ? lines[lines.length - 1].timestamp : null;
          if (gateOpened) {
            // The fallback already opened the gate and live RX was written.
            // Merge instead of replacing, keeping only live rows newer than
            // the snapshot's last row (older ones are covered by the snapshot).
            const live = snapshotTerminalLines(portId);
            replaceTerminalLines(portId, [
              ...lines,
              ...(lastTs === null ? live : live.filter((line) => line.timestamp > lastTs)),
            ]);
            return;
          }
          // 闸门打开前管线没写过本窗缓冲，快照是唯一写入者 → 无条件替换。
          replaceTerminalLines(portId, lines);
          openSnapshot(lastTs);
        });
        if (cancelled) {
          u();
          return;
        }
        unlisten = u;
        await popoutEventService.emitTerminalRequestSnapshot({ portId });
      } catch (e) {
        console.debug('[TerminalPopout] snapshot handshake failed:', e);
      }
    })();

    return () => {
      cancelled = true;
      clearTimeout(fallbackTimer);
      unlisten?.();
    };
  }, [portId, openGate, applyPortMeta, revealRecord]);

  return (
    <div className="popout-terminal">
      {(portStatus === 'disconnected' || portStatus === 'error') && (
        <div className={`popout-status-banner is-${portStatus}`} role="status">
          <span className="popout-status-dot" aria-hidden="true" />
          <span>
            {portStatus === 'error'
              ? t('terminalPopout.statusError', { port: portId })
              : t('terminalPopout.statusDisconnected', { port: portId })}
          </span>
        </div>
      )}
      <TerminalView portId={portId} tabId={tabId} />
      <TimelineWorkspace />
    </div>
  );
};

export default TerminalPopout;
