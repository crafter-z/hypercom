import { useCallback, useEffect, useRef, useState } from 'react';
import { emit } from '@tauri-apps/api/event';
import { getActivePortId, useAppStore } from '../stores/useAppStore';
import { useOperationStore } from '../stores/useOperationStore';
import { appendTerminalLine } from '../utils/terminal/viewportManager';
import { serialService } from '../services/tauri';
import type { SendHistoryEntry, LineEnding } from '../types';
import { notifyError, useToastStore } from '../stores/useToastStore';
import { getRxPipeline } from '../utils/rxPipeline';
import { isSendablePort, portClosedReason } from '../utils/sendGuard';
import { getPortCapabilities } from '../utils/portCapabilities';
import { hexInputError, parseHexBytes } from '../utils/sendUtils';
import { trafficStats } from '../utils/trafficStats';
import { ttyService } from '../utils/ttyService';
import { isFlowRunning, isSerialTaskRunning } from '../utils/flowRuntime';

/** Origin of a send request. Enhanced flow execution is the only owner allowed
 * to send while its target port is locked; all other callers are user work. */
export type SendOrigin = 'user' | 'flow';

// ==================== Module-level in-memory send history ====================
// Per-port send history lives ONLY in memory (user decision: history may
// vanish on app close — no SQLite persistence). Keyed by portId, capped at
// SEND_HISTORY_CAP entries (oldest dropped). The hook mirrors the active
// port's slice into local state for Up/Down recall.
const sendHistoryMap = new Map<string, SendHistoryEntry[]>();
const SEND_HISTORY_CAP = 50;

/** Append an entry to a port's in-memory history (dedup + cap). Returns the new list. */
function recordSendHistory(portId: string, data: string, isHex: boolean, lineEnding: string): SendHistoryEntry[] {
  const entry: SendHistoryEntry = {
    content: data,
    format: isHex ? 'hex' : 'string',
    lineEnding: lineEnding as LineEnding,
  };
  const prev = sendHistoryMap.get(portId) ?? [];
  // Dedup on content AND format — the same text sent as HEX vs
  // string (e.g. "AA") is a distinct history entry.
  const filtered = prev.filter((h) => !(h.content === entry.content && h.format === entry.format));
  const next = [...filtered, entry];
  // Cap at SEND_HISTORY_CAP, dropping the oldest entries.
  const capped = next.length > SEND_HISTORY_CAP ? next.slice(next.length - SEND_HISTORY_CAP) : next;
  sendHistoryMap.set(portId, capped);
  return capped;
}

/**
 * 释放某端口的发送历史（标签页 / 端口关闭时由 `releaseTerminalState` 调用）。
 * 模块级函数：清理入口不能依赖 hook 实例——关闭发生在组件卸载前后皆可能。
 */
export function releaseSendHistory(portId: string): void {
  sendHistoryMap.delete(portId);
}

/**
 * 发送核心（模块级，无 hook 依赖）——TX 回显 / 流量统计 / 发送历史的唯一实现。
 *
 * 本地 TRX 的 TX 行和流量由这里生成；远端 TRX 的 TX 行和流量只消费设备宿主的
 * `serial:external-tx`，不抢先回显或重复计数。两者都记录已确认的发送历史。
 * 弹出窗经意图事件（`popout:send-command`）回到主窗，复用这一条管线。
 *
 * `silent`（循环发送 / 触发自动回复用）出错时原样抛出由调用方聚合；否则 toast
 * 提示并返回 0。**静默的是提示，不是错误**：两种拒绝路径都留 warn 日志，后端失败
 * 在 silent 下仍然抛出。
 */
export async function sendToPort(
  portId: string,
  data: string,
  isHex: boolean,
  lineEnding: string,
  silent = false,
  beforeSend?: () => void,
  origin: SendOrigin = 'user',
): Promise<number> {
  const state = useAppStore.getState();
  if (isSerialTaskRunning(portId)) {
    const error = new Error('Port is occupied by a plugin send task');
    if (silent) throw error;
    notifyError(error);
    return 0;
  }

  // Enhanced flows own the target port's TX and parameter operations. Check at
  // the single send chokepoint so manual send, pop-outs, triggers, plugins and
  // old cyclic loops cannot bypass the lock. The flow executor opts in with
  // origin='flow'; it must still pass the normal port/generation checks below.
  if (origin !== 'flow' && isFlowRunning(portId)) {
    console.warn('[sendToPort] Send blocked: enhanced flow owns port', portId);
    if (silent) throw new Error(`Port ${portId} is occupied by an enhanced flow`);
    useToastStore.getState().push({
      severity: 'warning',
      messageKey: 'sendSection.flowBusy',
      portId,
    });
    return 0;
  }

  // HEX 契约（C4 / K7）：与后端 `parse_hex_string` 同尺子——非法输入（奇数个
  // 半字节 / 非 HEX 字符）后端必然 Err。提前拦掉，前端绝不发出后端会拒绝的东西。
  if (isHex) {
    const hexError = hexInputError(data);
    if (hexError !== null) {
      console.warn('[sendToPort] Refusing to send invalid HEX input:', data);
      if (!silent) {
        useToastStore.getState().push({
          severity: 'warning',
          messageKey: hexError,
          portId,
        });
      }
      return 0;
    }
  }

  // Closed-port guard (issue #5-4-7): a tab can exist while its port is
  // disconnected, so the send button stays enabled — the guard belongs HERE,
  // at the single sendToPort chokepoint (manual send / pop-out bridge /
  // cyclic send / trigger auto-respond all route through it). Non-silent
  // callers get one warning toast; silent callers (loops) just no-op and
  // return 0 without touching the backend, the TX echo, history or stats.
  const port = state.ports.find((p) => p.id === portId);
  if (!isSendablePort(port)) {
    // 静默分支也要留痕：循环发送靠「返回 0 不抛错」保持节奏，但端口为何被拒
    // （未枚举 vs 未连接）必须可观测，不能连日志都没有。
    console.warn('[sendToPort] Send blocked:', portClosedReason(port), portId);
    if (!silent) {
      useToastStore.getState().push({
        severity: 'warning',
        messageKey: 'sendSection.portClosedWarning',
        // issue #7-1：通知中心展示消息来源串口。
        portId,
      });
    }
    return 0;
  }
  const caps = getPortCapabilities(port);
  if (caps.isLoaned || (caps.isRemote && !caps.canWrite)) {
    if (!silent) useToastStore.getState().push({
      severity: 'warning',
      messageKey: caps.isLoaned ? 'operationPanel.loanedHint' : 'operationPanel.remoteObserveHint',
      portId,
    });
    return 0;
  }
  const { sendPrefix } = state.config;
  const lease = trafficStats.capture(portId);
  const expectedGeneration = port.connectionGeneration;

  // TTY 模式（issue #11）：无本地回显——对端 shell 会把命令 echo 回来，本地再
  // 插一条 TX 行既重复又破坏终端流。因此 TTY 下跳过 TX 回显与 RX 队列排空，
  // 仍走「后端发送 + 流量统计 + 发送历史」（快捷发送/命令面板在 TTY 下可复用）。
  const isTty = !caps.isRemote && port.mode === 'tty';

  // Queued TTY commands have not started I/O until their lane dispatches.
  // Re-check port ownership and caller authority at that exact boundary.
  const authorizeSend = (): void => {
    if (!trafficStats.isCurrent(portId, lease)) throw new Error('Send owner retired');
    if (isSerialTaskRunning(portId)) throw new Error('Port is occupied by a plugin send task');
    // TTY writes are serialized by ttyService, so a request can sit in its
    // queue after the initial guard above. Recheck the flow lease at dispatch
    // time as well; otherwise a flow that starts while a user keystroke is
    // queued could be bypassed by that delayed write.
    if (origin !== 'flow' && isFlowRunning(portId)) {
      throw new Error(`Port ${portId} is occupied by an enhanced flow`);
    }
    const currentPort = useAppStore.getState().ports.find((item) => item.id === portId);
    if (!isSendablePort(currentPort)) throw new Error(`Send blocked: ${portClosedReason(currentPort)}`);
    const currentCaps = getPortCapabilities(currentPort);
    if (currentCaps.isLoaned) throw new Error(`Send blocked: port ${portId} is loaned`);
    if (currentCaps.isRemote && !currentCaps.canWrite) throw new Error(`Send blocked: remote port ${portId} is read-only`);
    if (currentPort.connectionGeneration !== expectedGeneration) {
      throw new Error(`Send blocked: connection changed for ${portId}`);
    }
    beforeSend?.();
    const afterAuthPort = useAppStore.getState().ports.find((item) => item.id === portId);
    if (!isSendablePort(afterAuthPort) || afterAuthPort.connectionGeneration !== expectedGeneration) {
      throw new Error(`Send blocked: connection changed for ${portId}`);
    }
  };
  if (!isTty) {
    beforeSend?.();
    // The host authorization callback may retire the view or a status event may
    // have advanced the session. Reject before creating a TX echo for a write
    // that the backend's expected-generation check would refuse.
    const currentPort = useAppStore.getState().ports.find((item) => item.id === portId);
    if (!trafficStats.isCurrent(portId, lease) || !isSendablePort(currentPort) ||
        currentPort.connectionGeneration !== expectedGeneration) {
      console.warn('[sendToPort] Send blocked: connection changed before TX', portId);
      return 0;
    }
    const currentCaps = getPortCapabilities(currentPort);
    if (currentCaps.isLoaned || (currentCaps.isRemote && !currentCaps.canWrite)) return 0;
  }
  if (!isTty && !caps.isRemote) {
    const prefix = sendPrefix ? `${sendPrefix} ` : '';
    const displayText = `${prefix}${data}`;
    // rawData must reflect the ACTUAL transmitted bytes (drives the
    // HEX/string display toggle + CSV export):
    //  - HEX: the parsed byte values of `data` (e.g. "AA BB" -> [170,187])
    //  - string: UTF-8 bytes of `data` WITHOUT the cosmetic sendPrefix
    // issue #6-2：存 Uint8Array（与 RX 行一致，省内存、类型统一）
    const txRawData: Uint8Array = isHex
      ? Uint8Array.from(parseHexBytes(data))
      : new TextEncoder().encode(data);

    // Preserve RX-before-TX ordering even when more than one frame of RX is queued.
    // flushNow has a per-tick limit and cannot establish this send boundary.
    getRxPipeline().flushBeforeSend(portId);

    // Append the TX echo BEFORE the backend call. The sim port's read thread
    // emits the loopback RX during the await below; appending TX only after the
    // await resolved let RX win the race and render ABOVE the sent line.
    // Writing TX first guarantees the sent line always precedes its response.
    const timestamp = Date.now();
    appendTerminalLine(portId, {
      timestamp,
      direction: 'TX',
      content: displayText,
      rawData: txRawData,
      isHex: isHex,
    });
    if (useAppStore.getState().tabs.some((t) => t.kind === 'serial' && t.portId === portId && t.poppedOut)) {
      void emit('popout:terminal:tx', {
        portId,
        timestamp,
        content: displayText,
        isHex,
        rawData: Array.from(txRawData),
      }).catch((e) => console.debug('[sendToPort] emit popout:terminal:tx failed:', e));
    }
  }

  try {
    const bytesWritten = isTty
      ? await ttyService.sendData(portId, data, isHex, lineEnding, authorizeSend)
      : await serialService.sendSerialData({
        portId,
        data,
        isHex,
        appendLineEnding: lineEnding,
        expectedGeneration,
      });

    // Track TX bytes（P1-1：经 1s 聚合器统一写 store——高频发送/触发自动回复
    // 不再逐次 setTrafficStats 触发 Zustand 更新 + StatusBar 重渲染）
    if (trafficStats.isCurrent(portId, lease) && bytesWritten > 0) {
      if (!isTty && !caps.isRemote) trafficStats.addTx(portId, bytesWritten, lease);
      recordSendHistory(portId, data, isHex, lineEnding);
    }

    return bytesWritten;
  } catch (err) {
    // Silent mode (cyclic send) re-throws so the caller aggregates the
    // error + retries — otherwise every failed send raises its own toast.
    if (silent) throw err;
    console.error('[sendToPort] Failed to send data:', err);
    notifyError(err);
    return 0;
  }
}

export interface SerialSendActions {
  sendData(portId: string, data: string, isHex: boolean, lineEnding: string, silent?: boolean): Promise<number>;
  sendHistory: SendHistoryEntry[];
  historyUp(): SendHistoryEntry | null;
  historyDown(): SendHistoryEntry | null;
}

/**
 * Hook: 串口数据发送（用户动作）
 * 返回 sendData 回调（`sendToPort` 的薄包装），并把发送历史镜像到本地 state，
 * 供发送框 Up/Down 键 recall。
 *
 * SRP：只负责"发送"这一个用户动作 + 发送历史，不订阅任何事件。
 */
export function useSerialSend(): SerialSendActions {
  const activePortId = useAppStore((s) => getActivePortId(s));
  const [sendHistory, setSendHistory] = useState<SendHistoryEntry[]>([]);
  const historyIndexRef = useRef(-1);
  const draftRef = useRef<SendHistoryEntry | null>(null);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Mirror the active port's in-memory history into state synchronously.
  useEffect(() => {
    setSendHistory(activePortId ? (sendHistoryMap.get(activePortId) ?? []) : []);
    historyIndexRef.current = -1;
    draftRef.current = null;
  }, [activePortId]);

  const sendData = useCallback(
    async (portId: string, data: string, isHex: boolean, lineEnding: string, silent = false) => {
      const bytesWritten = await sendToPort(portId, data, isHex, lineEnding, silent);
      // Mirror the just-updated in-memory history for Up/Down recall.
      if (mountedRef.current && getActivePortId(useAppStore.getState()) === portId) {
        setSendHistory(sendHistoryMap.get(portId) ?? []);
        if (bytesWritten > 0) {
          historyIndexRef.current = -1;
          draftRef.current = null;
        }
      }
      return bytesWritten;
    },
    []
  );

  const historyUp = useCallback((): SendHistoryEntry | null => {
    if (sendHistory.length === 0) return null;
    let idx = historyIndexRef.current;
    if (idx === -1 || idx >= sendHistory.length) {
      const op = useOperationStore.getState();
      draftRef.current = {
        content: op.sendInput,
        format: op.sendIsHex ? 'hex' : 'string',
        lineEnding: op.sendAppendLineEnding,
      };
      idx = sendHistory.length - 1;
    } else if (idx > 0) {
      idx -= 1;
    }
    historyIndexRef.current = idx;
    return sendHistory[idx] ?? null;
  }, [sendHistory]);

  const historyDown = useCallback((): SendHistoryEntry | null => {
    if (historyIndexRef.current < 0) return null;
    let idx = historyIndexRef.current;
    if (idx < sendHistory.length - 1) {
      idx += 1;
      historyIndexRef.current = idx;
      return sendHistory[idx] ?? null;
    }
    historyIndexRef.current = -1;
    const restored = draftRef.current;
    draftRef.current = null;
    if (restored) return restored;
    const op = useOperationStore.getState();
    return {
      content: '',
      format: op.sendIsHex ? 'hex' : 'string',
      lineEnding: op.sendAppendLineEnding,
    };
  }, [sendHistory]);

  return { sendData, sendHistory, historyUp, historyDown };
}
