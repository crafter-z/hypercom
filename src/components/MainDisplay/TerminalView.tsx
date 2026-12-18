/**
 * TerminalView — terminal container shell (方案B, issue #14).
 *
 * The line buffer + row DOM moved OUT of React into the viewport manager
 * (`TerminalViewportManager` ring buffer + `TerminalRenderer` direct-DOM
 * engine). This component is a thin shell that:
 * - hosts the scroll container + attach/detach of the renderer
 * - syncs display config (font/format/encoding/timestamps/highlight rules)
 *   from the stores into the manager's renderer
 * - owns the UI-local interactive state: filter bar, search bar, selection,
 *   context menu, gestures (scroll-lock follow), quick-jump buttons
 * - renders the protocol-template picker strip
 *
 * Data flows: RxPipeline rAF tick → manager.appendLines → renderer.render
 * (same frame). React does NOT participate in row rendering — the content
 * layer inside the container is imperative DOM that survives shell
 * re-renders (React leaves non-React children alone).
 *
 * TRX tabs are persistently mounted by Pane (`hidden` prop = display:none);
 * the buffer + renderer instance survive tab switches — switching back just
 * re-runs the rAF render after the container gains real dimensions.
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUpToLine, ArrowDownToLine, BookmarkPlus, Cable, Globe, Lock, RotateCcw, X } from 'lucide-react';
import { useAppStore } from '../../stores/useAppStore';
import { useRuleStore } from '../../stores/useRuleStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { useSerialConnection } from '../../hooks';
import { scheduleQuickPreferenceSave } from '../../hooks/useConfigPersistence';
import { controlService, serialService } from '../../services/tauri';
import { isRemotePortId } from '../../utils/portCapabilities';
import '../../styles/terminal-empty.css';
import { getViewportManager, type TerminalViewportManager } from '../../utils/terminal/viewportManager';
import type { TerminalLine, TerminalState } from '../../types';
import { TerminalRenderer, type RendererConfig } from '../../utils/terminal/TerminalRenderer';
import { CONFIG_BOUNDS } from '../../utils/bounds';
import { isAtBottom } from '../../utils/followLogic';
import { readTerminalTextSelection, terminalSelectionRanges } from '../../utils/terminal/terminalSelection';
import { getSearchableText } from '../../utils/terminalSearch';
import { getAvailablePluginViews, getTabViewPreference, selectSerialPluginView } from '../../utils/pluginViewRuntime';
import { notifyError, notifySuccess } from '../../stores/useToastStore';
import ContextMenu, { type ContextMenuEntry } from '../shared/ContextMenu';
import PluginViewPicker from '../shared/PluginViewPicker';
import { buildTerminalContextMenuItems } from './terminalContextMenu';
import { writeClipboardText } from '../../utils/clipboard';
import { useTerminalDisplay } from './useTerminalDisplay';
import { useTerminalSearch } from './useTerminalSearch';
import TerminalSearchBar from './TerminalSearchBar';
import TerminalFilterBar from './TerminalFilterBar';
import { createTrxTimelineAdapter, timelineCoordinator, type TimelineNavigationToken } from '../../utils/timeline';
import { TerminalNavigationLifecycle } from '../../utils/terminalNavigation';
import { TimelineButton, useTimelineMembership } from './TimelineControls';
import { registerGlobalTerminalSearch } from './globalTerminalSearch';

export interface TerminalViewProps {
  /** Only real serial sources provide a port; replay never fabricates one. */
  portId?: string;
  tabId?: string;
  sourceId?: string;
  manager?: TerminalViewportManager;
  terminalConfig?: Partial<TerminalState>;
  onTerminalConfigChange?: (patch: Partial<TerminalState>) => void;
  timelineClockId?: string;
  timelineEnabled?: boolean;
  onUserNavigation?: () => void;
  /** true = inactive tab (display:none, buffer+renderer stay alive). */
  hidden?: boolean;
}

const SETTLE_MS = 120;

const TerminalView: React.FC<TerminalViewProps> = ({ portId, tabId, sourceId, manager, terminalConfig, onTerminalConfigChange, timelineClockId, timelineEnabled = true, onUserNavigation, hidden }) => {
  const { t } = useTranslation();
  const portStatus = useAppStore((s) => (portId ? s.ports.find((port) => port.id === portId)?.status : undefined));
  const portType = useAppStore((s) => (portId ? s.ports.find((port) => port.id === portId)?.type : undefined));
  const portHostLabel = useAppStore((s) => (portId ? s.ports.find((port) => port.id === portId)?.hostLabel : undefined));
  const portRemoteId = useAppStore((s) => (portId ? s.ports.find((port) => port.id === portId)?.remotePortId : undefined));
  const portRemoteRole = useAppStore((s) => (portId ? s.ports.find((port) => port.id === portId)?.remoteRole : undefined));
  const portRemoteAllowLoan = useAppStore((s) => (portId ? s.ports.find((port) => port.id === portId)?.remoteAllowLoan : undefined));
  const portLoan = useAppStore((s) => (portId ? s.ports.find((port) => port.id === portId)?.loan : undefined));
  const { toggleConnection } = useSerialConnection();
  const [reclaimingLoan, setReclaimingLoan] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; items: ContextMenuEntry[] } | null>(null);
  const [, forceRender] = useState(0);

  // Display config from the stores (selector-grained — only these re-render
  // the shell; row content is rendered by the manager).
  const liveConfig = useTerminalStore((s) => portId ? s.terminals[portId] : undefined);
  const scrollLocked = terminalConfig?.scrollLocked ?? liveConfig?.scrollLocked ?? false;
  const showTimestamp = terminalConfig?.showTimestamp ?? liveConfig?.showTimestamp ?? true;
  const displayFormat = terminalConfig?.displayFormat ?? liveConfig?.displayFormat ?? 'string';
  const encoding = terminalConfig?.encoding ?? liveConfig?.encoding ?? 'UTF-8';
  const wordWrap = terminalConfig?.wordWrap ?? liveConfig?.wordWrap ?? false;
  const hideAsciiNoise = terminalConfig?.hideAsciiNoise ?? liveConfig?.hideAsciiNoise ?? false;
  const effectiveHideAsciiNoise = hideAsciiNoise && displayFormat === 'string';
  const connectedAt = terminalConfig?.connectedAt ?? liveConfig?.connectedAt ?? null;
  const updateTerminalConfig = useCallback((patch: Partial<TerminalState>) => {
    if (onTerminalConfigChange) onTerminalConfigChange(patch);
    else if (portId) useTerminalStore.getState().setTerminalConfig(portId, patch);
  }, [portId, onTerminalConfigChange]);
  const timestampFormat = useAppStore((s) => s.config.timestampFormat);
  const timestampMode = useAppStore((s) => s.config.timestampMode);
  const terminalFontSize = useAppStore((s) => s.config.terminalFontSize);
  const terminalFont = useAppStore((s) => s.config.terminalFont);
  const highlightRuleSets = useRuleStore((s) => s.highlightRuleSets);
  const protocolTemplates = useRuleStore((s) => s.protocolTemplates);
  const protocolTemplateId = useAppStore((s) => s.ports.find((p) => p.id === portId)?.protocolTemplateId);

  // Stable per-port manager (module registry — same instance across remounts).
  if (!manager && !portId) throw new Error('TerminalView requires a real port or an independent manager');
  const vm = manager ?? getViewportManager(portId!);
  const groupId = useTimelineMembership(tabId);
  // Primitive subscriptions: LIVE ticks/ACKs never redraw the terminal shell.
  const groupLive = useSyncExternalStore(timelineCoordinator.subscribe,
    () => !!tabId && timelineCoordinator.groupForSlot(tabId)?.mode === 'live');
  const canGroupLive = useSyncExternalStore(timelineCoordinator.subscribe,
    () => !groupId || timelineCoordinator.canSetLive(groupId));
  const effectiveScrollLocked = groupId ? groupLive : scrollLocked;
  const groupIdRef = useRef(groupId);
  groupIdRef.current = groupId;
  const adapterRef = useRef<ReturnType<typeof createTrxTimelineAdapter> | null>(null);
  const navigationRef = useRef<TerminalNavigationLifecycle<{ timeMs: number; recordKey?: string }> | null>(null);
  const configRef = useRef({ scrollLocked, updateTerminalConfig, onUserNavigation });
  configRef.current = { scrollLocked, updateTerminalConfig, onUserNavigation };

  useEffect(() => {
    if (!tabId || !timelineEnabled) return; // no popout/hidden replacement raw participant
    const adapter = createTrxTimelineAdapter({ slotId: tabId, portId, sourceId, manager: vm,
      sourceKind: portId ? 'live' : 'replay', clockId: timelineClockId,
      visible: !hidden, onUserNavigation: () => configRef.current.onUserNavigation?.(),
    });
    adapterRef.current = adapter;
    return () => { navigationRef.current?.cancel(); adapter.dispose(); adapterRef.current = null; };
  }, [tabId, portId, sourceId, vm, timelineClockId, timelineEnabled]);

  useEffect(() => {
    adapterRef.current?.setAvailability({ available: true, visible: !hidden });
    if (hidden) {
      navigationRef.current?.release();
      vm.clearSelection();
      setContextMenu(null);
    }
  }, [hidden, vm, tabId]);

  const previousGroup = useRef<string | null>(null);
  useEffect(() => {
    // Exiting a group holds the current viewport; independent Pin is opt-in again.
    if (previousGroup.current && !groupId) {
      navigationRef.current?.cancel();
      vm.setLocked(false);
      updateTerminalConfig({ scrollLocked: false });
    }
    previousGroup.current = groupId;
  }, [groupId, vm, updateTerminalConfig]);

  const buildConfig = useCallback(
    (): RendererConfig => ({
      rowHeight: Math.round(terminalFontSize * 1.5),
      fontFamily: terminalFont,
      wordWrap,
      showTimestamp: showTimestamp !== false,
      displayFormat: displayFormat ?? 'string',
      encoding: encoding ?? 'UTF-8',
      timestampFormat,
      timestampMode,
      highlightRuleSets,
      connectedAt: connectedAt ?? null,
    }),
    [terminalFontSize, terminalFont, wordWrap, showTimestamp, displayFormat, encoding, timestampFormat, timestampMode, highlightRuleSets, connectedAt],
  );

  // Attach the renderer to the container on mount (re-attach on pane move).
  // issue #15：useLayoutEffect 保证 attach/detach 在 React 提交阶段同步完成。
  // 跨 Pane 位移（splitPane 嵌套分支）时旧 TerminalView 卸载的布局 cleanup
  // （detachRenderer）在 mutation 阶段先于新实例的布局 create（attachRenderer）
  // 执行——「先 detach 旧容器、再 attach 新容器」被确定性保证，rAF render 无法
  // 插进双挂载窗口（提交全程同步，浏览器不在中途跑 rAF）。useEffect 的清理在
  // passive 阶段、且时序不保证，attach/detach 交错会让渲染器在同一帧内对着
  // 已移除的旧 layer 与新容器渲染（旧 active 行脱链 → insertBefore 崩溃）。
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    vm.attachRenderer(el, buildConfig());
    return () => vm.detachRenderer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vm]);

  // Display config changes → live-update the renderer (re-decodes rows on
  // encoding switch; repositions on font change).
  useEffect(() => {
    vm.updateConfig(buildConfig());
  }, [vm, buildConfig]);

  // Store scrollLocked → manager follow state; engage jumps to the bottom.
  const prevLockedRef = useRef<boolean | undefined>(undefined);
  const previousLockGroup = useRef(groupId);
  useEffect(() => {
    // The exit effect clears the stored lock, but its state update is not
    // visible in this render. Never briefly re-enable the pre-group lock.
    const leftGroup = !!previousLockGroup.current && !groupId;
    previousLockGroup.current = groupId;
    const locked = !groupId && !leftGroup && scrollLocked === true;
    const prev = prevLockedRef.current;
    prevLockedRef.current = locked;
    vm.setLocked(locked);
    if (prev !== locked && locked && !groupId) vm.scrollToBottom();
  }, [scrollLocked, vm, groupId]);

  // Refresh readouts (match count / search index) on manager render passes.
  useEffect(() => {
    return vm.subscribeReadouts(() => {
      adapterRef.current?.refreshSource();
      if (!hidden) forceRender((v) => v + 1);
    });
  }, [vm, hidden]);

  // Direction/keyword filter + pause (UI-local state, manager-backed).
  const {
    directionFilter, setDirectionFilter, keywordInput, setKeywordInput,
    debouncedKeyword, filterRegex, toggleFilterRegex, filterExclude,
    toggleFilterExclude, filterRegexError, paused, togglePause,
  } = useTerminalDisplay({ vm, hideAsciiNoise: effectiveHideAsciiNoise });

  const localViewKey = JSON.stringify([directionFilter, debouncedKeyword, filterRegex, filterExclude, paused, encoding, displayFormat, effectiveHideAsciiNoise]);
  const previousLocalViewKey = useRef(localViewKey);
  useEffect(() => {
    const changed = previousLocalViewKey.current !== localViewKey;
    previousLocalViewKey.current = localViewKey;
    if (changed && tabId && groupId) timelineCoordinator.realign(tabId);
  }, [tabId, groupId, localViewKey]);

  const resumeHeldAlignment = useCallback(() => {
    const adapter = adapterRef.current;
    if (!tabId || !adapter || timelineCoordinator.participantForSlot(tabId)?.participantId !== adapter.participantId) return;
    const group = timelineCoordinator.groupForSlot(tabId);
    if (group?.members.find(member => member.slotId === tabId)?.status === 'held' && group.ownerParticipantId !== adapter.participantId) timelineCoordinator.realign(tabId);
  }, [tabId]);
  useEffect(() => {
    let hadTextSelection = vm.hasTextSelection;
    const realignAfterSelection = () => {
      const hasTextSelection = vm.hasTextSelection;
      if (!hidden && hadTextSelection && !vm.hasSelection) resumeHeldAlignment();
      hadTextSelection = hasTextSelection;
    };
    document.addEventListener('selectionchange', realignAfterSelection);
    return () => document.removeEventListener('selectionchange', realignAfterSelection);
  }, [hidden, vm, resumeHeldAlignment]);

  const onSearchNavigate = useCallback(() => {
    navigationRef.current?.cancel();
    if (groupIdRef.current) {
      // Acquire browsing authority before seeking; a LIVE tick must not undo the hit.
      navigationRef.current?.commitPosition();
    } else {
      configRef.current.onUserNavigation?.();
      vm.setLocked(false);
      configRef.current.updateTerminalConfig({ scrollLocked: false });
    }
  }, [vm]);

  // Search (UI-local options; match arrays remain in the viewport/worker session).
  const {
    searchOpen, searchQuery, caseSensitive, currentMatch, searchMatchCount,
    setSearchQuery, toggleCase, openSearch, closeSearch,
    nextMatch, prevMatch, searchOptions, setSearchOptions, searchSnapshot, cancelSearch,
  } = useTerminalSearch({ vm, onNavigate: onSearchNavigate });

  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const openOrFocusSearch = useCallback(() => {
    if (searchOpen) setSearchFocusSeq((n) => n + 1);
    else openSearch();
  }, [searchOpen, openSearch]);

  const canInsertNote = Boolean(portId && !vm.readonlySource);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [noteSubmitting, setNoteSubmitting] = useState(false);
  const noteInputRef = useRef<HTMLInputElement>(null);

  const openNoteInput = useCallback(() => {
    if (!canInsertNote) return;
    setNoteOpen(true);
    window.setTimeout(() => {
      noteInputRef.current?.focus();
      noteInputRef.current?.select();
    }, 0);
  }, [canInsertNote]);

  const closeNoteInput = useCallback(() => {
    setNoteOpen(false);
    containerRef.current?.focus({ preventScroll: true });
  }, []);

  const toggleNoteInput = useCallback(() => {
    if (noteOpen) closeNoteInput();
    else openNoteInput();
  }, [noteOpen, closeNoteInput, openNoteInput]);

  const handleSubmitNote = useCallback(async () => {
    const trimmed = noteText.trim();
    if (!portId || !trimmed || noteSubmitting) return;
    setNoteSubmitting(true);
    try {
      await serialService.insertSerialNote(portId, trimmed, 'USER');
      setNoteText('');
      setNoteOpen(false);
      containerRef.current?.focus({ preventScroll: true });
    } catch (err) {
      notifyError(err);
    } finally {
      setNoteSubmitting(false);
    }
  }, [noteText, portId, noteSubmitting]);

  useEffect(() => {
    if (!tabId) return;
    const onOpenTerminalSearch = () => {
      if (tabId === useAppStore.getState().activeTabId) {
        openOrFocusSearch();
      }
    };
    window.addEventListener('hypercom:open-terminal-search', onOpenTerminalSearch);
    return () => window.removeEventListener('hypercom:open-terminal-search', onOpenTerminalSearch);
  }, [tabId, openOrFocusSearch]);

  useEffect(() => {
    if (!tabId || !canInsertNote) return;
    const onOpenTerminalNote = () => {
      if (tabId === useAppStore.getState().activeTabId) {
        openNoteInput();
      }
    };
    window.addEventListener('hypercom:open-terminal-note', onOpenTerminalNote);
    return () => window.removeEventListener('hypercom:open-terminal-note', onOpenTerminalNote);
  }, [tabId, canInsertNote, openNoteInput]);

  // Track the highest sequence number seen while pinned/at bottom so we can
  // surface a compact "+N" unread badge on the bottom-jump button when detached.
  const seenSeqRef = useRef<number>(vm.buffer.lastSeq);
  const prevVmForSeenRef = useRef(vm);
  if (prevVmForSeenRef.current !== vm) {
    prevVmForSeenRef.current = vm;
    seenSeqRef.current = vm.buffer.lastSeq;
  }
  if (effectiveScrollLocked || vm.buffer.lastSeq < seenSeqRef.current) {
    seenSeqRef.current = vm.buffer.lastSeq;
  }

  const searchableRawView = useAppStore(state => {
    const tab = state.tabs.find(item => item.id === tabId);
    return !tab || tab.kind === 'replay' || (tab.kind === 'serial' && !getTabViewPreference(tab));
  });
  useEffect(() => {
    if (!searchableRawView) return;
    let frame: number | null = null;
    const unregister = registerGlobalTerminalSearch({
      id: sourceId ?? portId ?? tabId ?? vm.createSearchSource().id, tabId, portId, manager: vm,
      onReveal: (hit, spec) => {
        if (!vm.isSearchHitValid(hit)) return;
        if (frame !== null) cancelAnimationFrame(frame);
        const sourceGeneration = vm.sourceGeneration;
        if (spec?.mode === 'hex') {
          configRef.current.updateTerminalConfig({ displayFormat: 'hex' });
          vm.updateConfig({ displayFormat: 'hex' });
        }
        if (tabId) useAppStore.getState().setActiveTab(tabId);
        // Hidden tabs need a committed layout before the shared renderer can
        // seek. Rebase HEX only for display/noise changes on the same source;
        // clear/replace/retirement can never revive the old hit.
        frame = requestAnimationFrame(() => {
          frame = null;
          if (vm.sourceGeneration !== sourceGeneration) return;
          if (spec?.mode === 'hex') hit = { ...hit, generation: vm.createSearchSource().getState().generation };
          if (!vm.isSearchHitValid(hit)) return;
          onSearchNavigate();
          vm.revealSearchHit(hit);
          containerRef.current?.focus({ preventScroll: true });
        });
      },
    });
    return () => { if (frame !== null) cancelAnimationFrame(frame); unregister(); };
  }, [vm, sourceId, portId, tabId, onSearchNavigate, searchableRawView]);

  // Explicit intent owns the lease. Bare scroll only samples that lease, never
  // acquires ownership or writes scrollLocked (including trusted programmatic scroll).
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    let token: TimelineNavigationToken | null = null;
    const lifecycle = new TerminalNavigationLifecycle<{ timeMs: number; recordKey?: string }>({
      quietMs: SETTLE_MS,
      readScrollTop: () => element.scrollTop,
      canUseLastAnchor: () => document.visibilityState === 'hidden' || element.clientHeight === 0,
      isCurrent: () => {
        if (!token) return true;
        const group = timelineCoordinator.getSnapshot().groups.find(item => item.id === token!.groupId);
        return group?.ownerParticipantId === token.participantId && group.navigationEpoch === token.navigationEpoch;
      },
      readAnchor: () => {
        if (document.visibilityState === 'hidden' || element.clientHeight === 0) return null;
        const anchor = vm.readTimelineAnchor();
        return anchor?.timeMs != null ? { timeMs: anchor.timeMs, recordKey: anchor.recordKey } : null;
      },
      onBegin: () => {
        vm.beginGesture();
        configRef.current.onUserNavigation?.();
        token = adapterRef.current?.beginNavigation() ?? null;
      },
      onPreview: anchor => { if (token) adapterRef.current?.updateNavigation(token, anchor); },
      onCommit: anchor => {
        // End the follow suppression only AFTER updating the manager's lock.
        // Waiting for React's effect leaves a frame where the old true lock
        // pins an explicitly scrolled viewport back to the tail.
        if (!groupIdRef.current) {
          const atBottom = isAtBottom(element.scrollTop, element.clientHeight, element.scrollHeight);
          vm.setLocked(atBottom);
          if (atBottom !== configRef.current.scrollLocked) configRef.current.updateTerminalConfig({ scrollLocked: atBottom });
        }
        vm.endGesture();
        if (token) adapterRef.current?.endNavigation(token, anchor);
        token = null;
      },
      onCancel: () => {
        vm.endGesture();
        if (token) adapterRef.current?.cancelNavigation(token);
        token = null;
      },
    });
    navigationRef.current = lifecycle;
    const scroll = () => {
      if (isAtBottom(element.scrollTop, element.clientHeight, element.scrollHeight)) {
        seenSeqRef.current = vm.buffer.lastSeq;
      }
      lifecycle.scroll();
    };
    const pointerEnd = (event: PointerEvent) => lifecycle.release(event.pointerId);
    const mouseEnd = () => lifecycle.release();
    const visibility = () => { if (document.visibilityState === 'hidden') lifecycle.release(); };
    element.addEventListener('scroll', scroll, { passive: true });
    window.addEventListener('pointerup', pointerEnd, true);
    window.addEventListener('pointercancel', pointerEnd, true);
    window.addEventListener('mouseup', mouseEnd, true);
    window.addEventListener('blur', mouseEnd);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      lifecycle.dispose(); navigationRef.current = null;
      element.removeEventListener('scroll', scroll);
      window.removeEventListener('pointerup', pointerEnd, true);
      window.removeEventListener('pointercancel', pointerEnd, true);
      window.removeEventListener('mouseup', mouseEnd, true);
      window.removeEventListener('blur', mouseEnd);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [vm]);
  const beginGesture = useCallback(() => navigationRef.current?.commitPosition(), []);

  // Ctrl+wheel font zoom, mirrored to the --font-size-terminal var. Bounds come
  // from CONFIG_BOUNDS (the single source of numeric limits, K2) — a local 8/48
  // copy silently drifts the moment the real bounds move.
  const handleWheel = useCallback(
    (e: WheelEvent) => {
      if (!e.ctrlKey) {
        if (e.deltaY !== 0 && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) beginGesture();
        return;
      }
      e.preventDefault();
      const store = useAppStore.getState();
      const current = store.config.terminalFontSize;
      const delta = e.deltaY > 0 ? -1 : 1;
      const next = Math.max(
        CONFIG_BOUNDS.terminalFontSize[0],
        Math.min(CONFIG_BOUNDS.terminalFontSize[1], current + delta),
      );
      if (next !== current) {
        document.documentElement.style.setProperty('--font-size-terminal', `${next}px`);
        scheduleQuickPreferenceSave({ terminalFontSize: next });
      }
    },
    [beginGesture],
  );

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    // React's delegated wheel listener is passive. A local non-passive listener
    // is required to suppress browser Ctrl+wheel zoom without console errors.
    element.addEventListener('wheel', handleWheel, { passive: false });
    return () => element.removeEventListener('wheel', handleWheel);
  }, [vm, handleWheel]);

  // Scrollbar drag / middle-click autoscroll: hold the gesture until pointer-up.
  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const element = e.currentTarget;
      const rect = element.getBoundingClientRect();
      const verticalScrollbar = e.target === element && e.clientX >= rect.left + element.clientWidth && e.clientY < rect.top + element.clientHeight;
      if (e.button === 1 || (e.button === 0 && verticalScrollbar)) navigationRef.current?.begin(e.pointerId);
      // Native drag and Shift+click both detach independent follow. Shift+click
      // is a whole-row action, not a browser text-range extension.
      if (e.button === 0 && TerminalRenderer.seqFromEventTarget(e.target) !== null) {
        if (e.shiftKey) {
          e.preventDefault();
          element.focus({ preventScroll: true });
        } else if (vm.hasRowSelection) vm.setSelectedRange(null);
        // 拖选 = 主动浏览/选择历史数据：脱离滚动锁定。否则 follow pin 在
        // 数据快速刷新时每帧把 scrollTop 钉在增长中的底部，被选中行随内容
        // 增长滚出视口 → 输出区空白。解锁后视口固定，选区稳定；settle 不
        // 参与拖选（非 gesture 路径），用户停在哪锁定就保持在哪，点底部
        // 按钮可重新跟随。
        if (scrollLocked) updateTerminalConfig({ scrollLocked: false });
        vm.setLocked(false);
      }
    },
    [vm, scrollLocked, updateTerminalConfig],
  );

  const handlePointerUp = useCallback((event: React.PointerEvent) => navigationRef.current?.release(event.pointerId), []);

  const handleRowClick = useCallback((e: React.MouseEvent) => {
    vm.selectRow(TerminalRenderer.seqFromEventTarget(e.target), e.shiftKey);
    if (!vm.hasSelection) resumeHeldAlignment();
  }, [vm, resumeHeldAlignment]);

  const handleSelectAll = useCallback(() => {
    containerRef.current?.focus({ preventScroll: true });
    vm.selectAllVisibleRows();
  }, [vm]);

  const formatRowSelection = (lines: readonly TerminalLine[]) =>
    lines.map(line => getSearchableText(line, displayFormat, encoding)).join('\n');
  const readNativeSelection = (output: HTMLElement) => readTerminalTextSelection(output, function* (from, to) {
    for (const { seq, line } of vm.visibleRecords(from, to)) {
      yield { seq, text: getSearchableText(line, displayFormat, encoding) };
    }
  });

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const native = readNativeSelection(e.currentTarget);
    const row = TerminalRenderer.seqFromEventTarget(e.target);
    const logical = native.seqs.length ? [] : vm.snapshotSelectedRows();
    const selectedLines = logical.length ? logical : (native.seqs.length ? native.seqs : row === null ? [] : [row])
      .flatMap(seq => {
        const line = vm.buffer.getBySeq(seq);
        return line ? [line] : [];
      });
    const { firstSeq, lastSeq } = vm.buffer;
    const generation = vm.sourceGeneration;
    const items = buildTerminalContextMenuItems({
      portId: portId ?? sourceId ?? tabId ?? 'replay', // export label, never a send target
      hasLines: vm.buffer.length > 0,
      hasVisibleRows: vm.getVisibleCount() > 0,
      getLines: () => vm.sourceGeneration === generation ? vm.buffer.snapshot(firstSeq, lastSeq) : [],
      selectedLines,
      selection: native.text ? () => native.text : logical.length ? () => formatRowSelection(logical) : null,
      timestampMode,
      connectedAt: connectedAt ?? null,
      timestampFormat,
      encoding,
      t,
      onSelectAll: handleSelectAll,
      onFind: openOrFocusSearch,
      onClear: portId && !vm.readonlySource ? () => vm.clear() : undefined,
    });
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const handleCopy = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    const text = readNativeSelection(event.currentTarget).text || formatRowSelection(vm.snapshotSelectedRows());
    if (!text) return;
    // Handle native selections via the copy event, leaving editable controls
    // and shortcuts in the rest of the app alone.
    event.preventDefault();
    void writeClipboardText(text).catch(notifyError);
  };

  const handleSearchClose = useCallback(() => {
    closeSearch();
    containerRef.current?.focus({ preventScroll: true });
  }, [closeSearch]);

  // Search shortcuts belong to the whole terminal shell: the search input and
  // its buttons are siblings of the output, and must use the same navigation.
  const handleSearchKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      e.stopPropagation();
      openOrFocusSearch();
    } else if (e.key === 'F3') {
      e.preventDefault();
      e.stopPropagation();
      if (!searchOpen) openSearch();
      if (e.shiftKey) prevMatch();
      else nextMatch();
    } else if (e.key === 'Escape' && searchOpen) {
      e.preventDefault();
      e.stopPropagation();
      handleSearchClose();
    }
  }, [searchOpen, openSearch, openOrFocusSearch, handleSearchClose, nextMatch, prevMatch]);

  // Output-only shortcuts must not clear from editable toolbar fields, or
  // bubble to the global active-tab handler and clear a different pane.
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.target !== e.currentTarget) return;
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
      if (key === 'a') {
        e.preventDefault();
        handleSelectAll();
        return;
      }
      // With no native Range, the browser need not dispatch a copy event.
      if (key === 'c' && vm.hasRowSelection && !terminalSelectionRanges(e.currentTarget).length) {
        e.preventDefault();
        const text = formatRowSelection(vm.snapshotSelectedRows());
        if (text) void writeClipboardText(text).catch(notifyError);
        return;
      }
    }
    if (key === 'escape' && !searchOpen && vm.hasSelection) {
      e.preventDefault();
      vm.clearSelection();
      resumeHeldAlignment();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'l' || e.key === 'L')) {
      e.preventDefault();
      e.stopPropagation();
      if (portId) vm.clear(); // imported documents are read-only
      return;
    }
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) beginGesture();
  };

  const setScrollLock = useCallback((locked: boolean) => {
    // Pin and jump-to-bottom are new explicit intents: an old wheel/scrollbar
    // settle must not overwrite their group transport or independent lock.
    navigationRef.current?.cancel();
    const group = tabId ? timelineCoordinator.groupForSlot(tabId) : undefined;
    if (group) {
      try { timelineCoordinator.setMode(group.id, locked ? 'live' : 'browse'); } catch (error) { notifyError(error); }
      return;
    }
    vm.setLocked(locked);
    configRef.current.updateTerminalConfig({ scrollLocked: locked });
    if (locked) vm.scrollToBottom();
  }, [tabId, vm]);

  const toggleScrollLock = useCallback(() => {
    const group = tabId ? timelineCoordinator.groupForSlot(tabId) : undefined;
    setScrollLock(group ? group.mode !== 'live' : !configRef.current.scrollLocked);
  }, [tabId, setScrollLock]);

  const jumpToTop = useCallback(() => {
    beginGesture();
    if (!groupId) updateTerminalConfig({ scrollLocked: false });
    vm.setLocked(false);
    vm.scrollToTop();
    navigationRef.current?.commitPosition();
  }, [groupId, updateTerminalConfig, beginGesture, vm]);

  const jumpToBottom = useCallback(() => {
    seenSeqRef.current = vm.buffer.lastSeq;
    const group = tabId ? timelineCoordinator.groupForSlot(tabId) : undefined;
    if (!group || timelineCoordinator.canSetLive(group.id)) {
      // Ensure follow, never toggle it off. Group LIVE owns time mapping and
      // native tail-follow authorization; don't override it with a local seek.
      setScrollLock(true);
      return;
    }
    // Replay/mixed-clock groups cannot follow live, but still support a single
    // bottom jump and its linked browsing position (also pauses playback).
    beginGesture();
    vm.scrollToBottom();
    navigationRef.current?.commitPosition();
  }, [tabId, setScrollLock, beginGesture, vm]);

  // FilterBar readout (visible rows under filter/pause) — refreshed via the
  // manager subscription above.
  const matchCount = vm.getVisibleCount();
  const pausedBufferedCount = paused
    ? Math.max(0, vm.buffer.lastSeq - vm.createSearchSource().getState().lastSeq)
    : 0;
  const unreadCount = !effectiveScrollLocked && !paused
    ? Math.max(0, vm.buffer.lastSeq - seenSeqRef.current)
    : 0;
  const isDetached = !effectiveScrollLocked && vm.buffer.length > 0;

  const isRemote = portType === 'remote' || isRemotePortId(portId);
  const canControlPort = !isRemote || portRemoteRole === 'control';
  const canReclaimLoan = !isRemote || (Boolean(portRemoteAllowLoan) && portRemoteRole === 'control');

  const handleReclaimLoan = useCallback(async () => {
    if (!portId || reclaimingLoan) return;
    setReclaimingLoan(true);
    try {
      const res = await controlService.reclaimPortLoan(portId);
      if (res.error) notifyError(res.error);
      else notifySuccess('collaboration.loan.reclaimed');
    } catch (err) {
      notifyError(err);
    } finally {
      setReclaimingLoan(false);
    }
  }, [portId, reclaimingLoan]);

  return (
    <div className="terminal-view-container" style={hidden ? { display: 'none' } : undefined} onKeyDown={handleSearchKeyDown}>
      {portId && isRemote && (
        <div className="terminal-remote-strip" role="status">
          <Globe size={12} aria-hidden="true" />
          <span className="terminal-remote-strip-text">
            {portHostLabel ? `${portHostLabel} · ` : ''}{portRemoteId ?? portId}
          </span>
          {portRemoteRole && (
            <span className={`terminal-remote-role-pill role-${portRemoteRole}`}>
              {t(`collaboration.role.${portRemoteRole}`)}
            </span>
          )}
        </div>
      )}
      {portId && portLoan && (
        <div className="terminal-status-banner terminal-loan-banner" role="status">
          <Lock size={12} aria-hidden="true" />
          <span className="terminal-status-banner-text">
            {t('terminal.loan.banner', { holder: portLoan.holder })}
            {portLoan.reason ? ` · ${portLoan.reason}` : ''}
            {' · '}
            {portLoan.autoReopen ? t('terminal.loan.autoReopen') : t('terminal.loan.manualReopen')}
          </span>
          <button
            type="button"
            className="btn btn-sm terminal-status-banner-action"
            disabled={reclaimingLoan || !canReclaimLoan}
            title={!canReclaimLoan ? t('sidebar.port.remoteControlRequired') : undefined}
            onClick={() => { void handleReclaimLoan(); }}
          >
            <RotateCcw size={11} aria-hidden="true" />
            {reclaimingLoan ? t('terminal.loan.reclaiming') : t('terminal.loan.reclaim')}
          </button>
        </div>
      )}
      {portId && protocolTemplates.length > 0 && (
        <div className="terminal-protocol-bar">
          <span className="eyebrow">{t('terminalView.protocolLabel')}</span>
          <select
            className="select terminal-bar-select"
            value={protocolTemplateId || ''}
            onChange={(e) => {
              useAppStore.getState().updatePort(portId, { protocolTemplateId: e.target.value || undefined });
            }}
          >
            <option value="">{t('terminalView.protocolNone')}</option>
            {protocolTemplates.filter((tpl) => tpl.isEnabled).map((tpl) => (
              <option key={tpl.id} value={tpl.id}>{tpl.name}</option>
            ))}
          </select>
        </div>
      )}
      {vm.isLoading && <div className="terminal-status-banner" role="status">{t('timeline.status.loading')}</div>}
      <TerminalFilterBar
        portId={portId}
        configId={tabId ?? sourceId ?? portId}
        grouped={!!groupId}
        onToggleScrollLock={toggleScrollLock}
        scrollLockDisabled={!!groupId && !groupLive && !canGroupLive}
        timelineControl={tabId ? <TimelineButton tabId={tabId} /> : undefined}
        onConfigChange={updateTerminalConfig}
        encoding={encoding}
        scrollLocked={effectiveScrollLocked}
        showTimestamp={showTimestamp}
        displayFormat={displayFormat}
        hideAsciiNoise={hideAsciiNoise}
        wordWrap={wordWrap}
        direction={directionFilter}
        onDirectionChange={setDirectionFilter}
        keyword={keywordInput}
        onKeywordChange={setKeywordInput}
        filterRegex={filterRegex}
        onToggleFilterRegex={toggleFilterRegex}
        filterExclude={filterExclude}
        onToggleFilterExclude={toggleFilterExclude}
        filterRegexError={filterRegexError}
        matchCount={matchCount}
        showMatchCount={debouncedKeyword.trim().length > 0 && !filterRegexError && !vm.isLoading}
        paused={paused}
        onTogglePause={togglePause}
        onOpenSearch={openOrFocusSearch}
        searchOpen={searchOpen}
        onOpenNoteInput={canInsertNote ? toggleNoteInput : undefined}
        noteInputOpen={noteOpen}
        viewPicker={(() => {
          const tab = useAppStore.getState().tabs.find(item => item.kind === 'serial' && item.portId === portId);
          const preference = tab ? getTabViewPreference(tab) : null;
          const choices = portId ? getAvailablePluginViews(portId, 'serial-content') : [];
          return tab && (choices.length > 0 || preference) ? (
            <PluginViewPicker
              choices={choices}
              value={preference ? `${preference.pluginId}/${preference.viewId}` : ''}
              rawOption={{ key: '', label: t('pluginViews.terminal') }}
              triggerLabel={t('pluginViews.view')}
              title={t('pluginViews.view')}
              ariaLabel={t('pluginViews.view')}
              onSelect={choice => { try { selectSerialPluginView(tab.id, choice?.preference ?? null); } catch (error) { notifyError(error); } }}
            />
          ) : null;
        })()}
      />
      {vm.revealingOutsideFilter && (
        <div className="terminal-status-banner terminal-status-warn" role="status">
          <span className="terminal-status-banner-text">{t('terminal.search.revealingOutsideFilter')}</span>
          <button type="button" className="btn btn-sm terminal-status-banner-action" onClick={() => vm.restoreSearchFilter()}>
            {t('terminal.search.restoreFilter')}
          </button>
        </div>
      )}
      {searchOpen && (
        <TerminalSearchBar
          query={searchQuery}
          onQueryChange={setSearchQuery}
          caseSensitive={caseSensitive}
          onToggleCase={toggleCase}
          matchIndex={searchMatchCount > 0 ? currentMatch : -1}
          matchCount={searchMatchCount}
          onNext={nextMatch}
          onPrev={prevMatch}
          onClose={handleSearchClose}
          options={searchOptions}
          onOptionsChange={options => {
            if (options.mode === 'hex' && displayFormat !== 'hex') updateTerminalConfig({ displayFormat: 'hex' });
            setSearchOptions(options);
          }}
          snapshot={searchSnapshot}
          onCancel={cancelSearch}
          focusSignal={searchFocusSeq}
        />
      )}
      {noteOpen && canInsertNote && (
        <div className="terminal-note-bar" role="region" aria-label={t('terminal.note.buttonLabel', 'Insert note')}>
          <BookmarkPlus size={13} className="terminal-note-icon" aria-hidden="true" />
          <input
            ref={noteInputRef}
            type="text"
            className="toolbar-input terminal-note-input"
            value={noteText}
            disabled={noteSubmitting}
            placeholder={t('terminal.note.placeholder', 'Add [NOTE] bookmark...')}
            aria-label={t('terminal.note.placeholder', 'Add [NOTE] bookmark...')}
            onChange={(e) => setNoteText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                void handleSubmitNote();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeNoteInput();
              }
            }}
          />
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={!noteText.trim() || noteSubmitting}
            onClick={() => void handleSubmitNote()}
          >
            {t('terminal.note.insert', 'Add')}
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t('terminal.note.cancel', 'Cancel')}
            aria-label={t('terminal.note.cancel', 'Cancel')}
            onClick={closeNoteInput}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {paused && (
        <div className="terminal-status-banner terminal-pause-banner" role="status" aria-live="polite">
          <span className="terminal-filter-paused-dot" aria-hidden="true" />
          <span className="terminal-status-banner-text">
            {pausedBufferedCount > 0
              ? t('terminal.pauseBanner.withCount', { count: pausedBufferedCount })
              : t('terminal.pauseBanner.active')}
          </span>
          <button type="button" className="btn btn-sm terminal-status-banner-action" onClick={togglePause}>
            {t('terminal.filter.resume')}
          </button>
        </div>
      )}
      <div className="terminal-scroll-wrap">
        <div
          ref={containerRef}
          className="terminal-view"
          tabIndex={0}
          onContextMenu={handleContextMenu}
          onCopy={handleCopy}
          onKeyDown={handleKeyDown}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onClick={handleRowClick}
        />
        {portId && portStatus !== 'connected' && vm.buffer.length === 0 && (
          <div className="terminal-empty" role="status" aria-live="polite">
            <div className="terminal-empty-card">
              <Cable size={22} className="terminal-empty-icon" aria-hidden="true" />
              <div className="terminal-empty-title">
                {t(`sidebar.port.status.${portStatus ?? 'disconnected'}`)}
              </div>
              <div className="terminal-empty-hint">
                {portStatus === 'connecting'
                  ? t('terminalView.connectingHint')
                  : t('terminalView.disconnectedHint')}
              </div>
              {portStatus !== 'connecting' && !portLoan && canControlPort && (
                <button
                  type="button"
                  className="btn btn-primary terminal-empty-connect"
                  onClick={() => { void toggleConnection(portId); }}
                >
                  {t('sendSection.connectBtn.open')}
                </button>
              )}
            </div>
          </div>
        )}
        <button
          type="button"
          className="terminal-jump-btn top"
          title={t('terminal.jumpToTop')}
          aria-label={t('terminal.jumpToTop')}
          onClick={jumpToTop}
        >
          <ArrowUpToLine size={13} />
        </button>
        <button
          type="button"
          className={`terminal-jump-btn bottom${effectiveScrollLocked ? ' active' : ''}${isDetached ? ' detached' : ''}${unreadCount > 0 ? ' has-unread' : ''}`}
          title={t('terminal.jumpToBottom')}
          aria-label={t('terminal.jumpToBottom')}
          onClick={jumpToBottom}
        >
          <ArrowDownToLine size={13} />
          {unreadCount > 0 && (
            <span className="terminal-jump-unread">+{unreadCount > 999 ? '999+' : unreadCount}</span>
          )}
        </button>
      </div>

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenu.items}
          trigger={containerRef.current}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
};

export default TerminalView;
