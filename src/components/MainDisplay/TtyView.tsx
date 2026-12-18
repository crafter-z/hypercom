/**
 * TtyView — TTY 模式（xterm.js）终端宿主组件（issue #11）。
 *
 * 每个 TTY 端口一个实例：挂载时创建 xterm Terminal（字体/字号/主题取自应用配置与
 * CSS 变量），`term.open(container)` + FitAddon 随容器尺寸 fit（ResizeObserver +
 * rAF 防抖），onData → `ttyService.send`（TX），onResize → `ttyService.resize`
 * （尺寸协商，对端 `\x1b[18t` 查询的应答由 xterm 经 onData 自动回）。
 *
 * 与 TerminalView（TRX 行缓冲）零共享状态；Terminal 实例由本组件拥有，
 * 卸载时 dispose（ttyService.detach 不清实例）。
 *
 * 字体/字号变更走 `term.options.fontSize/fontFamily` **活更新**（不重建 Terminal）
 * ——重建会清空整个终端缓冲（曾因此改配置即丢会话）；Ctrl+滚轮缩放镜像
 * TerminalView（8–48px，同步 config + `--font-size-terminal` CSS 变量）。
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { readText } from '@tauri-apps/plugin-clipboard-manager';
import { AlertCircle, ArrowLeftRight, Cable, ChevronDown, ChevronUp, ClipboardPaste, Copy, Search, Trash2, X } from 'lucide-react';
import { getActivePortId, useAppStore } from '../../stores/useAppStore';
import { notifyError } from '../../stores/useToastStore';
import { useSerialConnection } from '../../hooks';
import { scheduleQuickPreferenceSave } from '../../hooks/useConfigPersistence';
import { CONFIG_BOUNDS } from '../../utils/bounds';
import { writeClipboardText } from '../../utils/clipboard';
import { getRxPipeline } from '../../utils/rxPipeline';
import { clearTerminal } from '../../utils/terminal/viewportManager';
import { ttyService } from '../../utils/ttyService';
import { findTtyMatches, type TtySearchMatch, type TtySearchResult } from '../../utils/ttySearch';
import { getPortCapabilities } from '../../utils/portCapabilities';
import { isFlowRunning, useFlowStatus } from '../../utils/flowRuntime';
import ContextMenu, { type ContextMenuEntry } from '../shared/ContextMenu';
import ConfirmDialog from '../shared/ConfirmDialog';

interface TtyViewProps {
  portId: string;
  /** true = 该标签非当前展示（Pane 常驻挂载 + display:none 隐藏）。xterm 实例与
   *  缓冲跨标签切换保留（issue #11：会话跨标签保留）；恢复可见时自动 re-fit。 */
  hidden?: boolean;
}

/** 从设计系统 CSS 变量读取主题色；缺省时回退到暗色 token 的写死值。 */
function cssVar(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

/** Read clipboard text via Tauri plugin first, with Web Clipboard API fallback. */
async function readClipboardText(): Promise<string> {
  try {
    return await readText();
  } catch (nativeError) {
    if (typeof navigator === 'undefined' || typeof navigator.clipboard?.readText !== 'function') {
      throw nativeError;
    }
    return await navigator.clipboard.readText();
  }
}

/** Reveal a TTY search match by selecting it and scrolling into the upper third. */
function revealTtyMatch(term: Terminal, match: TtySearchMatch): void {
  if (typeof term.select === 'function') {
    term.select(match.col, match.row, match.length);
  }
  if (typeof term.scrollToLine === 'function') {
    term.scrollToLine(Math.max(0, match.row - Math.floor(term.rows / 3)));
  }
}

const TtyView: React.FC<TtyViewProps> = ({ portId, hidden }) => {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const terminalFont = useAppStore((s) => s.config.terminalFont);
  const terminalFontSize = useAppStore((s) => s.config.terminalFontSize);
  const ttyScrollback = useAppStore((s) => s.config.ttyScrollback);
  const backgroundImageEnabled = useAppStore((s) => s.config.backgroundImageEnabled);
  const theme = useAppStore((s) => s.config.theme);
  const portStatus = useAppStore((s) => s.ports.find((p) => p.id === portId)?.status ?? 'disconnected');
  const isRemote = useAppStore((s) => getPortCapabilities(s.ports.find((p) => p.id === portId)).isRemote);
  const canControl = useAppStore((s) => getPortCapabilities(s.ports.find((p) => p.id === portId)).canControl);
  const canWrite = useAppStore((s) => getPortCapabilities(s.ports.find((p) => p.id === portId)).canWrite);
  const isLoaned = useAppStore((s) => getPortCapabilities(s.ports.find((p) => p.id === portId)).isLoaned);
  const controlDisabledReason = isLoaned
    ? t('operationPanel.loanedHint')
    : isRemote && !canControl
      ? t('operationPanel.remoteControlHint')
      : undefined;
  const writeDisabledReason = isLoaned
    ? t('operationPanel.loanedHint')
    : isRemote && !canWrite
      ? t('operationPanel.remoteObserveHint')
      : undefined;
  const { toggleConnection } = useSerialConnection();
  const flowStatus = useFlowStatus(portId);
  const flowRunning = isFlowRunning(portId);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; items: ContextMenuEntry[] } | null>(null);
  const [confirmSwitchTrx, setConfirmSwitchTrx] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchResult, setSearchResult] = useState<TtySearchResult>({
    matches: [],
    error: null,
    truncated: false,
  });
  const [searchIndex, setSearchIndex] = useState(-1);
  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const pendingSearchDirectionRef = useRef<'next' | 'prev' | null>(null);

  const copySelection = useCallback((text = termRef.current?.getSelection()) => {
    if (text) void writeClipboardText(text).catch(notifyError);
  }, []);

  const handlePaste = useCallback(async () => {
    if (isFlowRunning(portId)) {
      notifyError(t('sendSection.flowBusy'));
      return;
    }
    const port = useAppStore.getState().ports.find((p) => p.id === portId);
    const caps = getPortCapabilities(port);
    if (caps.isLoaned) {
      notifyError(t('operationPanel.loanedHint'));
      return;
    }
    if (!caps.canWrite) {
      notifyError(t('operationPanel.remoteObserveHint'));
      return;
    }
    if (port?.status !== 'connected') {
      notifyError(t('sendSection.portClosedWarning'));
      return;
    }
    try {
      const text = await readClipboardText();
      if (!text) return;
      const term = termRef.current;
      if (term && typeof term.paste === 'function') term.paste(text);
      else ttyService.send(portId, text);
    } catch (err) {
      notifyError(err);
    }
  }, [portId, t]);

  const handleClear = useCallback(() => {
    ttyService.clear(portId);
    termRef.current?.clear();
  }, [portId]);

  const applySwitchToTrx = useCallback(() => {
    const state = useAppStore.getState();
    const port = state.ports.find((item) => item.id === portId);
    if (!port || (port.mode ?? 'trx') === 'trx') return;
    getRxPipeline().flushAndReset(portId);
    state.setPortMode(portId, 'trx');
    clearTerminal(portId);
    ttyService.clear(portId);
  }, [portId]);

  const openOrFocusSearch = useCallback(() => {
    setSearchOpen(true);
    setSearchFocusSeq((n) => n + 1);
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    if (typeof termRef.current?.focus === 'function') {
      termRef.current.focus();
    }
  }, []);

  const toggleSearch = useCallback(() => {
    if (searchOpen) closeSearch();
    else openOrFocusSearch();
  }, [searchOpen, closeSearch, openOrFocusSearch]);

  const stepMatch = useCallback((delta: 1 | -1) => {
    const term = termRef.current;
    const buffer = term?.buffer?.active;
    if (!term || !buffer || !searchQuery) return;
    let matches = searchResult.matches;
    let currentIdx = searchIndex;
    if (matches.length === 0 && !searchResult.error) {
      const refreshed = findTtyMatches(buffer, searchQuery, {
        isRegex: searchRegex,
        caseSensitive: searchCaseSensitive,
      });
      setSearchResult(refreshed);
      matches = refreshed.matches;
      currentIdx = -1;
    }
    if (matches.length === 0) {
      setSearchIndex(-1);
      return;
    }
    const nextIdx = currentIdx < 0
      ? (delta > 0 ? 0 : matches.length - 1)
      : (currentIdx + delta + matches.length) % matches.length;
    setSearchIndex(nextIdx);
    revealTtyMatch(term, matches[nextIdx]);
  }, [searchQuery, searchRegex, searchCaseSensitive, searchResult, searchIndex]);

  const nextMatch = useCallback(() => stepMatch(1), [stepMatch]);
  const prevMatch = useCallback(() => stepMatch(-1), [stepMatch]);

  const navigateF3 = useCallback((reverse: boolean) => {
    if (!searchOpen) {
      if (!searchQuery) {
        openOrFocusSearch();
        return;
      }
      pendingSearchDirectionRef.current = reverse ? 'prev' : 'next';
      openOrFocusSearch();
      return;
    }
    if (reverse) prevMatch();
    else nextMatch();
  }, [searchOpen, searchQuery, openOrFocusSearch, prevMatch, nextMatch]);

  const pasteRef = useRef(handlePaste);
  pasteRef.current = handlePaste;
  const openSearchRef = useRef(openOrFocusSearch);
  openSearchRef.current = openOrFocusSearch;
  const navigateF3Ref = useRef(navigateF3);
  navigateF3Ref.current = navigateF3;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    // 挂载一次性用当前配置创建 Terminal。字体/字号/回滚行数**不入依赖**——
    // 变更走下方 options 活更新；若把配置字段放进 deps，effect 重跑 → cleanup
    // dispose → 整个终端缓冲被清空（修复 issue #11 的字体切换丢会话缺陷）。
    const initialConnected = useAppStore.getState().ports.find((p) => p.id === portId)?.status === 'connected';
    const term = new Terminal({
      fontFamily: terminalFont || 'monospace',
      fontSize: terminalFontSize,
      scrollback: ttyScrollback,
      cursorBlink: initialConnected,
      theme: {
        background: cssVar('--bg-primary', '#191a1e'),
        foreground: cssVar('--text-primary', '#c9cdd6'),
        cursor: cssVar('--accent-color', '#5eafff'),
        selectionBackground: cssVar('--bg-active', 'rgba(94, 175, 255, 0.16)'),
      },
    });
    termRef.current = term;

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    fitRef.current = fitAddon;

    // Ctrl/Cmd+Alt+F opens TTY search and F3/Shift+F3 navigates matches (leaving
    // plain Ctrl+F untouched for bash/readline forward-char).
    // Ctrl+Shift+C copies selection, Ctrl+Shift+V pastes clipboard (keeping Ctrl+C as SIGINT).
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      const ctrl = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (ctrl && event.altKey && !event.shiftKey && key === 'f') {
        event.preventDefault();
        event.stopPropagation();
        openSearchRef.current();
        return false;
      }
      if (event.key === 'F3' && !ctrl && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        navigateF3Ref.current(event.shiftKey);
        return false;
      }
      if (ctrl && event.shiftKey && !event.altKey) {
        if (key === 'c') {
          const selected = term.getSelection();
          if (selected) {
            event.preventDefault();
            copySelection(selected);
            return false;
          }
        } else if (key === 'v') {
          event.preventDefault();
          void pasteRef.current();
          return false;
        }
      }
      return true;
    });

    // TX：用户键入/粘贴 → 发送到串口（无本地回显，由对端 echo）。
    const onDataDisposable = term.onData((data) => {
      // issue #11：GIT:BASH 模拟终端的 DSR（\x1b[6n 光标位置查询）由后端应答
      // （TRX 模式没有终端模拟器，后端必须应答 bash 才不阻塞）；xterm 也会自动
      // 应答 \x1b[row;colR——对 GIT: 端口过滤掉 xterm 的应答，避免 pty 收到双应答
      // （后端应答使用的 pty 尺寸已与 xterm 尺寸同步，数值一致）。
      if (portId.startsWith('GIT:') && /^\x1b\[\d+;\d+R$/.test(data)) return;
      // An enhanced flow owns the port's TX while it runs: keyboard input would
      // interleave with flow steps (and with a parameter switch). Drop it here —
      // `ttyService.send` bypasses `sendToPort`, so the shared guard cannot see it.
      if (isFlowRunning(portId)) {
        console.warn('[TtyView] Keystroke dropped: enhanced flow owns port', portId);
        return;
      }
      const caps = getPortCapabilities(useAppStore.getState().ports.find((p) => p.id === portId));
      if (!caps.canWrite || caps.isLoaned) {
        return;
      }
      ttyService.send(portId, data);
    });
    // issue #11：onResize 必须在 open/fit **之前**注册——初始 fit 把 xterm 从
    // 默认 80×24 变到实际尺寸时会触发一次 onResize，注册过晚该事件被漏掉，
    // 首帧尺寸从未上报：打开 GIT:BASH 时 pty 拿不到正确尺寸（固定 80×24），
    // vim/top 全屏应用按错误尺寸渲染（开屏混乱 / 编辑只用约 3/4 宽度）。
    // 尺寸协商：cols/rows 变化 → 同步对端（GIT: 模拟端口走后端 pty resize；
    // 真实串口由对端经 `\x1b[18t` 查询，xterm 经 onData 自动回尺寸）。
    const onResizeDisposable = term.onResize(({ cols, rows }) => {
      ttyService.resize(portId, cols, rows);
    });

    term.open(container);
    if (container.clientWidth > 0 && container.clientHeight > 0) {
      try { fitAddon.fit(); } catch { /* A layout transition may retire the geometry. */ }
    }
    // 兜底：无论初始 fit 是否触发 onResize，显式上报当前尺寸（term.cols/rows
    // 即当前实际值）。**隐藏挂载**（display:none → 容器 0 尺寸）时 fit 未生效、
    // term 仍是默认 80×24——此时上报会用 80×24 覆盖已记录的正确尺寸
    // （lastCols/lastRows），使重开 GIT:BASH 再次回退 80×24；跳过，尺寸留待
    // 恢复可见时的 re-fit（onResize → resize）校正。
    if (container.clientWidth > 0 && container.clientHeight > 0) {
      ttyService.resize(portId, term.cols, term.rows);
    }

    // 字体加载兜底：monospace 字体异步加载导致首帧 fit 按错误 cell 尺寸测算
    // （终端偏小）——字体就绪后重新 fit 覆盖该竞态。
    let cancelled = false;
    let fontRaf = 0;
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready
        .then(() => {
          if (cancelled || container.clientWidth === 0 || container.clientHeight === 0) return;
          fontRaf = requestAnimationFrame(() => {
            try {
              fitAddon.fit();
            } catch {
              // 容器仍无尺寸——下一次回调再试
            }
          });
        })
        .catch(() => {});
    }

    ttyService.attach(portId, term);

    // 容器尺寸变化 → 防抖 fit（rAF 合并同帧多次 ResizeObserver 回调）。
    let rafId = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (container.clientWidth === 0 || container.clientHeight === 0) return;
        try {
          fitAddon.fit();
        } catch {
          // 容器仍无尺寸——下一次回调再试
        }
      });
    });
    ro.observe(container);

    return () => {
      cancelled = true;
      ttyService.detach(portId);
      onDataDisposable.dispose();
      onResizeDisposable.dispose();
      ro.disconnect();
      cancelAnimationFrame(rafId);
      cancelAnimationFrame(fontRaf);
      termRef.current = null;
      fitRef.current = null;
      term.dispose();
    };
    // 字体/字号经下方 effect 活更新；挂载 effect 只认 portId。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [portId]);

  // 字体/字号变更 → 直接写 xterm options 并重新 fit（不重建 Terminal，保缓冲与滚动位置）。
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = terminalFont || 'monospace';
    term.options.fontSize = terminalFontSize;
    const container = containerRef.current;
    if (container && container.clientWidth > 0 && container.clientHeight > 0) {
      try {
        fitRef.current?.fit();
      } catch {
        // 容器过渡中——等待下次 RO 回调
      }
    }
  }, [terminalFont, terminalFontSize]);

  // 回滚行数变更 → 活更新 xterm scrollback（不重建 Terminal）。
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.scrollback = ttyScrollback;
  }, [ttyScrollback]);

  // 全局快捷键委托打开 TTY 搜索（仅命中当前活动且可见的端口）。
  useEffect(() => {
    const onOpenTtySearch = () => {
      if (!hidden && getActivePortId(useAppStore.getState()) === portId) {
        openOrFocusSearch();
      }
    };
    window.addEventListener('hypercom:open-tty-search', onOpenTtySearch);
    return () => window.removeEventListener('hypercom:open-tty-search', onOpenTtySearch);
  }, [portId, hidden, openOrFocusSearch]);

  useEffect(() => {
    if (!searchOpen) return;
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, [searchOpen, searchFocusSeq]);

  useEffect(() => {
    if (!searchOpen || !searchQuery) {
      pendingSearchDirectionRef.current = null;
      setSearchResult({ matches: [], error: null, truncated: false });
      setSearchIndex(-1);
      return;
    }
    const term = termRef.current;
    const buffer = term?.buffer?.active;
    if (!term || !buffer) {
      pendingSearchDirectionRef.current = null;
      setSearchResult({ matches: [], error: null, truncated: false });
      setSearchIndex(-1);
      return;
    }
    const result = findTtyMatches(buffer, searchQuery, {
      isRegex: searchRegex,
      caseSensitive: searchCaseSensitive,
    });
    setSearchResult(result);
    if (result.matches.length > 0) {
      const direction = pendingSearchDirectionRef.current;
      pendingSearchDirectionRef.current = null;
      const initialIdx = direction === 'prev' ? result.matches.length - 1 : 0;
      setSearchIndex(initialIdx);
      revealTtyMatch(term, result.matches[initialIdx]);
    } else {
      pendingSearchDirectionRef.current = null;
      setSearchIndex(-1);
    }
  }, [searchOpen, searchQuery, searchRegex, searchCaseSensitive]);

  // 断开串口时抑制闪烁光标，避免误导用户以为仍可输入。
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.cursorBlink = portStatus === 'connected';
  }, [portStatus]);

  // xterm 主题在创建时快照 CSS 变量；主题/玻璃开关切换后需整体重绘。
  // 子组件 effect 先于 ThemeProvider 的父 effect 执行，因此推迟一帧再读
  // data-theme/CSS 变量，避免拿到旧主题的配色（只更新 background 曾导致
  // 明暗切换后前景/光标/选区仍是旧色）。
  useEffect(() => {
    let frame = 0;
    const apply = () => {
      const term = termRef.current;
      if (!term) return;
      const dark = document.documentElement.getAttribute('data-theme') !== 'light';
      const [r, g, b] = dark ? [25, 26, 30] : [255, 255, 255];
      const background = backgroundImageEnabled
        ? `rgba(${r}, ${g}, ${b}, 0.72)`
        : cssVar('--bg-primary', dark ? '#191a1e' : '#ffffff');
      term.options.theme = {
        background,
        foreground: cssVar('--text-primary', dark ? '#c9cdd6' : '#1f2328'),
        cursor: cssVar('--accent-color', '#5eafff'),
        selectionBackground: cssVar('--bg-active', 'rgba(94, 175, 255, 0.16)'),
      };
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(apply);
    };
    schedule();
    const media = theme === 'system' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    media?.addEventListener('change', schedule);
    return () => {
      cancelAnimationFrame(frame);
      media?.removeEventListener('change', schedule);
    };
  }, [theme, backgroundImageEnabled]);

  // 隐藏（display:none → 容器 0 尺寸）恢复可见 → 显式 re-fit。ResizeObserver
  // 也会在 display:none→block 时触发，这里再补一次保证确定性（隐藏期间 fit 被
  // 跳过、尺寸未更新，恢复后立即按真实容器尺寸重排，vim/top 全屏应用据此重绘）。
  useEffect(() => {
    if (hidden) return;
    const raf = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
      } catch {
        // 容器仍无尺寸——RO/下一次可见再试
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [hidden]);

  // Native non-passive Ctrl+wheel zoom listener (React's onWheel is passive).
  const handleWheel = useCallback((e: WheelEvent) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const store = useAppStore.getState();
    const current = store.config.terminalFontSize;
    const delta = e.deltaY > 0 ? -1 : 1;
    const next = Math.max(CONFIG_BOUNDS.terminalFontSize[0], Math.min(CONFIG_BOUNDS.terminalFontSize[1], current + delta));
    if (next !== current) {
      document.documentElement.style.setProperty('--font-size-terminal', `${next}px`);
      scheduleQuickPreferenceSave({ terminalFontSize: next });
    }
  }, []);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [handleWheel]);

  const handleContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const selected = termRef.current?.getSelection() ?? '';
    const items: ContextMenuEntry[] = [
      { label: t('contextMenu.copy'), icon: <Copy size={14} />, disabled: !selected, onClick: () => copySelection(selected) },
      { label: t('contextMenu.paste'), icon: <ClipboardPaste size={14} />, disabled: flowRunning || portStatus !== 'connected' || !canWrite || isLoaned, onClick: () => { void handlePaste(); } },
      { type: 'separator' },
      { label: t('sendSection.clearButton'), icon: <Trash2 size={14} />, onClick: handleClear },
    ];
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  }, [t, copySelection, handlePaste, handleClear, flowRunning, portStatus, canWrite, isLoaned]);

  const handleRootKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      e.stopPropagation();
      openOrFocusSearch();
      return;
    }
    if (e.key === 'F3' && !ctrl && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      navigateF3(e.shiftKey);
      return;
    }
    if (
      e.key === 'Escape' &&
      searchOpen &&
      !(e.target instanceof Element && e.target.closest('.xterm-helper-textarea'))
    ) {
      e.preventDefault();
      e.stopPropagation();
      closeSearch();
    }
  }, [openOrFocusSearch, navigateF3, searchOpen, closeSearch]);

  const matchCount = searchResult.matches.length;
  const hasSearchError = searchResult.error === 'invalid' || searchResult.error === 'unsafe';

  return (
    <div ref={rootRef} className={`tty-view${hidden ? ' tty-view-hidden' : ''}`} onKeyDown={handleRootKeyDown}>
      <div className="tty-titlebar">
        <span className="tty-titlebar-label eyebrow">{t('tty.title')}</span>
        <span className="tty-titlebar-port">{portId}</span>
        <span className={`tty-status-badge status-${portStatus}`}>
          <span className="tty-status-dot" aria-hidden="true" />
          {t(`sidebar.port.status.${portStatus}`)}
        </span>
        <button
          type="button"
          className={`btn btn-sm tty-connect-btn${portStatus === 'connected' ? '' : ' btn-primary'}`}
          disabled={portStatus === 'connecting' || !canControl || isLoaned}
          title={controlDisabledReason}
          onClick={() => { void toggleConnection(portId); }}
        >
          {portStatus === 'connected'
            ? t('sendSection.connectBtn.disconnect')
            : portStatus === 'connecting'
              ? t('sendSection.connectBtn.connecting')
              : t('sendSection.connectBtn.open')}
        </button>
        <div className="tty-titlebar-actions">
          <button
            type="button"
            className={`icon-btn tty-search-trigger${searchOpen ? ' active' : ''}`}
            title={t('tty.action.search', 'Search terminal (Ctrl+Alt+F)')}
            aria-label={t('tty.action.search', 'Search terminal (Ctrl+Alt+F)')}
            aria-pressed={searchOpen}
            onClick={toggleSearch}
          >
            <Search size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t('tty.action.copy')}
            aria-label={t('contextMenu.copy')}
            onClick={() => copySelection()}
          >
            <Copy size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={flowRunning || portStatus !== 'connected' || !canWrite || isLoaned}
            title={writeDisabledReason ?? t('tty.action.paste')}
            aria-label={t('contextMenu.paste')}
            onClick={() => { void handlePaste(); }}
          >
            <ClipboardPaste size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t('sendSection.clearButton')}
            aria-label={t('sendSection.clearButton')}
            onClick={handleClear}
          >
            <Trash2 size={13} />
          </button>
          <button
            type="button"
            className="btn btn-sm tty-switch-trx-btn"
            title={t('tty.switchToTrx')}
            onClick={() => setConfirmSwitchTrx(true)}
          >
            <ArrowLeftRight size={12} aria-hidden="true" />
            <span>{t('tty.switchToTrx')}</span>
          </button>
        </div>
      </div>
      {searchOpen && (
        <div className="tty-search-container">
          <div className="tty-search-bar" role="search">
            <input
              ref={searchInputRef}
              type="text"
              className="toolbar-input tty-search-input"
              value={searchQuery}
              placeholder={t('terminal.search.placeholder')}
              aria-label={t('terminal.search.placeholder')}
              aria-invalid={hasSearchError || undefined}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  closeSearch();
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  if (e.shiftKey) prevMatch();
                  else nextMatch();
                }
              }}
            />
            <button
              type="button"
              className={`icon-btn tty-search-mode-btn${searchRegex ? ' active' : ''}`}
              aria-pressed={searchRegex}
              aria-label={t('terminal.search.mode.regex')}
              title={t('terminal.search.mode.regex')}
              onClick={() => setSearchRegex((v) => !v)}
            >
              .*
            </button>
            <button
              type="button"
              className={`icon-btn tty-search-mode-btn${searchCaseSensitive ? ' active' : ''}`}
              aria-pressed={searchCaseSensitive}
              aria-label={t(searchCaseSensitive ? 'terminal.search.caseSensitiveActive' : 'terminal.search.caseSensitive')}
              title={t(searchCaseSensitive ? 'terminal.search.caseSensitiveActive' : 'terminal.search.caseSensitive')}
              onClick={() => setSearchCaseSensitive((v) => !v)}
            >
              Aa
            </button>
            <span
              className={`chip tty-search-counter${searchQuery && !hasSearchError && matchCount === 0 ? ' no-results' : ''}`}
              title={searchResult.truncated ? t('terminal.search.truncated') : undefined}
            >
              {matchCount > 0
                ? `${searchIndex + 1} / ${matchCount}${searchResult.truncated ? '+' : ''}`
                : '0 / 0'}
            </span>
            <button
              type="button"
              className="icon-btn"
              disabled={matchCount === 0}
              aria-label={t('terminal.search.previous')}
              title={t('terminal.search.previous')}
              onClick={prevMatch}
            >
              <ChevronUp size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              disabled={matchCount === 0}
              aria-label={t('terminal.search.next')}
              title={t('terminal.search.next')}
              onClick={nextMatch}
            >
              <ChevronDown size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={t('terminal.search.close')}
              title={t('terminal.search.close')}
              onClick={closeSearch}
            >
              <X size={14} />
            </button>
          </div>
          {(hasSearchError || searchResult.truncated) && (
            <div className={`tty-search-feedback${hasSearchError ? ' has-error' : ''}`} role="status" aria-live="polite">
              {hasSearchError ? (
                <span className="tty-search-error">
                  <AlertCircle size={13} aria-hidden="true" />
                  {t('terminal.search.error.invalidRegex', 'Invalid regular expression or rejected by the safety policy.')}
                </span>
              ) : (
                <span className="tty-search-warning">{t('terminal.search.truncated')}</span>
              )}
            </div>
          )}
        </div>
      )}
      {portStatus !== 'connected' && (
        <div className="tty-disconnected-hint" role="status" aria-live="polite">
          <Cable size={13} aria-hidden="true" />
          <span>{portStatus === 'connecting' ? t('terminalView.connectingHint') : t('tty.disconnectedHint')}</span>
        </div>
      )}
      {flowRunning && (
        <div className="tty-flow-lock" role="status" aria-live="polite">
          <span className="tty-flow-lock-dot" aria-hidden="true" />
          <span>{t('operationPanel.flowBadge')}</span>
          {flowStatus?.step !== undefined && flowStatus?.totalSteps !== undefined && (
            <span className="tty-flow-lock-step">
              {t('operationPanel.flowBadgeStep', { step: flowStatus.step, totalSteps: flowStatus.totalSteps })}
            </span>
          )}
          <span className="tty-flow-lock-hint">{t('tty.flowLocked')}</span>
        </div>
      )}
      <div className="tty-container" ref={containerRef} onContextMenu={handleContextMenu} />
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenu.items}
          onClose={() => setContextMenu(null)}
        />
      )}
      <ConfirmDialog
        open={confirmSwitchTrx}
        title={t('paramsSection.modeSwitchTitle')}
        message={t('paramsSection.modeSwitchMessage')}
        confirmLabel={t('confirmDialog.confirm')}
        cancelLabel={t('confirmDialog.cancel')}
        danger
        onConfirm={() => {
          setConfirmSwitchTrx(false);
          applySwitchToTrx();
        }}
        onCancel={() => setConfirmSwitchTrx(false)}
      />
    </div>
  );
};

export default TtyView;