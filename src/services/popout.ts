/**
 * 柔性工作区 · 弹出窗命令与窗口间意图事件。
 *
 * 弹出窗是独立 webview、自带 store 实例——窗口间不共享可变前端态，只交换
 * "意图/事件"。发送必须经 `popout:send-command` 回到主窗走 sendToPort 管线
 * （TX 回显 / 流量统计 / 发送历史全在主窗产生，弹窗直连后端会丢失它们）。
 * Committed command snapshots remain separate from the main-owned versioned
 * editor draft. Editing requests are acknowledged only after main has applied
 * the operation (and, for save, finished persistence).
 *
 * 参数约定见 `./tauri.ts` 文件头。
 */
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import type { DisplayFormat, HighlightRuleSet, PortLoanInfo, PortStatus, ProtocolTemplate, SendCommand, SendCommandSet, SerialPort, TabItem, TerminalLine, TerminalState } from '../types';
import type { PluginViewPreference, PluginViewRect, PluginViewportRect, PluginViewState } from '../types/pluginViews';
import type { EntityEditorSnapshot } from '../utils/entityEditor';
import type { DragSyncPolicy, TimelineAnchor, TimelineMapping, TimelineMode, TimelinePhase } from '../utils/timeline/types';


interface PopoutLane {
  desiredOpen: boolean;
  /** Latest native target; singleton help updates this between queued opens. */
  targetId: string | null;
  revision: number;
  closing: boolean;
  ignoreNativeClose: boolean;
  pending: Promise<void> | null;
}
const lanes = new Map<string, PopoutLane>();

/** Desired state changes immediately; one lane owns native open/close order. */
function transitionPopout(kind: string, targetId: string | null, open: boolean, isDesired?: () => boolean): Promise<void> {
  // quick-send and help are singleton windows. Help's article/anchor target is
  // intentionally not part of the lane key; a later open updates the existing
  // native window through `help:open` rather than creating another WebView.
  const key = JSON.stringify([kind, kind === 'quick-send' || kind === 'help' ? null : targetId]);
  let lane = lanes.get(key);
  if (!lane) {
    lane = { desiredOpen: open, targetId, revision: 0, closing: false, ignoreNativeClose: !open, pending: null };
    lanes.set(key, lane);
  }
  lane.desiredOpen = open;
  lane.targetId = targetId;
  if (!open) lane.ignoreNativeClose = true;
  lane.revision++;
  if (lane.pending) return lane.pending;

  const owner = lane;
  const run = async (): Promise<void> => {
    for (;;) {
      const revision = owner.revision;
      const desiredOpen = owner.desiredOpen;
      const targetId = owner.targetId;
      if (desiredOpen) {
        if (isDesired && !isDesired()) {
          owner.desiredOpen = false;
          continue;
        }
        try {
          await invoke<void>('open_popout', { kind, targetId });
        } catch (error) {
          if (revision !== owner.revision) continue;
          owner.desiredOpen = false;
          throw error;
        }
      } else {
        owner.closing = true;
        try {
          await invoke<void>('close_popout', { kind, targetId });
        } catch (error) {
          if (revision !== owner.revision) continue;
          throw error;
        } finally {
          owner.closing = false;
        }
      }

      if (revision === owner.revision && owner.desiredOpen === desiredOpen &&
        (!desiredOpen || !isDesired || isDesired())) {
        if (desiredOpen) owner.ignoreNativeClose = false;
        owner.pending = null;
        if (!owner.desiredOpen) lanes.delete(key);
        return;
      }
      // A newer desired state arrived while native work was pending. Loop
      // without exposing the intermediate close/open completion to callers.
    }
  };
  const pending = run();
  owner.pending = pending;
  void pending.then(() => {}, () => {}).finally(() => {
    if (owner.pending === pending) {
      owner.pending = null;
      if (!owner.desiredOpen) lanes.delete(key);
    }
  });
  return pending;
}
function encodeHelpTarget(articleId: string | null | undefined, anchor: string | null | undefined): string | null {
  const article = articleId ?? null;
  const fragment = anchor ?? null;
  if (article === null) {
    if (fragment !== null) throw new Error('Help anchor requires an article id');
    return null;
  }
  return fragment === null ? article : `${article}#${fragment}`;
}

export const popoutService = {
  /** 打开（或聚焦已存在的）弹出窗。kind: "quick-send" | "terminal" | "help"。 */
  openPopout: (kind: string, targetId?: string | null, isDesired?: () => boolean): Promise<void> => {
    return transitionPopout(kind, targetId ?? null, true, isDesired);
  },

  /** Open/focus the singleton native help window at an optional article anchor. */
  openHelp: (articleId?: string | null, anchor?: string | null, isDesired?: () => boolean): Promise<void> => {
    return transitionPopout('help', encodeHelpTarget(articleId, anchor), true, isDesired);
  },

  /**
   * 关闭弹出窗。窗口 label 由 Rust 的 `compute_label` 从 kind + targetId 算出
   * （唯一权威，前端不复刻 sanitize——复制一份迟早与后端漂移，命令就会找不到窗口）。
   */
  closePopout: (kind: string, targetId?: string | null): Promise<void> => {
    return transitionPopout(kind, targetId ?? null, false);
  },

  /** Native close signals from our own teardown must not retire a newer open. */
  terminalClosed(portId: string): boolean {
    const key = JSON.stringify(['terminal', portId]);
    const lane = lanes.get(key);
    if (!lane) return true;
    if (lane.closing || lane.ignoreNativeClose) return false;
    lane.desiredOpen = false;
    lane.revision++;
    if (!lane.pending) lanes.delete(key);
    return true;
  },

  /** 切换弹出窗置顶（label 同上由后端计算）。 */
  setAlwaysOnTop: (kind: string, targetId: string | null, on: boolean): Promise<void> => {
    return invoke<void>('set_popout_always_on_top', { kind, targetId, on });
  },
};

// ==================== 窗口间意图事件 ====================

/** Text mode keeps its legacy raw-send intent. List mode executes one saved
 * step; main verifies the displayed snapshot against committed commands. */
export type PopoutSendCommandPayload = {
  content: string;
  isHex: boolean;
  lineEnding: string;
  portId?: string;
  requestId?: string;
  clientId?: string;
} | {
  kind: 'savedCommand';
  setId: string;
  command: SendCommand;
  portId: string;
  requestId?: string;
  clientId?: string;
};
export interface PopoutSendCommandResultPayload { requestId: string; clientId?: string; ok: boolean; bytesWritten?: number; error?: string; }

/** 弹窗请求主窗打开 ConfigModal 指定页（如 'commands'）。 */
export interface PopoutOpenConfigPayload {
  page: string;
}

/** Native help singleton target. Rust emits this when an existing help window is reused. */
export interface PopoutHelpOpenPayload {
  articleId: string | null;
  anchor: string | null;
}

/** 主窗活动标签变化 → 弹窗更新"发送到 ● COMx"指示。 */
export interface ActiveTabChangedPayload {
  portId: string | null;
}

export type CommandEditorSnapshot = EntityEditorSnapshot<SendCommandSet> & {
  sessionId: string;
  clientProtocol?: 2;
  clientId?: string;
  challengeId?: string;
  syncRequestId?: string;
};

export type CommandEditorAction = {
  sessionId: string;
  version: number;
  clientId?: string;
  overwrite?: boolean;
  id?: string;
  /**
   * Command-set ids the panel actually changed. The host replays only these on
   * discard; without them a panel discard would reset the whole collection and
   * silently drop unsaved edits made in the main window.
   */
  ids?: string[];
} & ({ action: 'replace'; items: SendCommandSet[] } | { action: 'save' | 'discard' });
export type CommandEditorRequest = CommandEditorAction & { requestId: string };

export interface CommandEditorResult {
  requestId: string;
  success: boolean;
  error: string | null;
  snapshot: CommandEditorSnapshot;
}

export interface CommandEditorClientIdentity { clientId: string; sessionId: string; sequence: number }
export interface CommandEditorClientState extends CommandEditorClientIdentity { unresolved: boolean }
export interface CommandEditorSyncRequest extends CommandEditorClientIdentity { challengeId?: string; syncRequestId?: string; resetUndo?: boolean }
// Optional identity is only for compatibility with legacy panels/test clients.
export interface CommandEditorClientRequest extends Partial<CommandEditorClientIdentity> { requestId: string; action: 'save' | 'discard' }
export interface CommandEditorClientResult extends Partial<CommandEditorClientState> { requestId: string; success: boolean; error: string | null }

export const COMMAND_EDITOR_TIMEOUT_MS = 15_000;

/** Register before emitting; late listener registration is retired on timeout. */
function requestEditorEvent<Result extends { requestId: string }>(requestEvent: string, resultEvent: string, request: object, accepts: (result: Result) => boolean = () => true): Promise<Result> {
  const requestId = crypto.randomUUID();
  // ES2020/WebView baseline does not guarantee Promise.withResolvers.
  let resolve!: (result: Result) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Result>((done, fail) => { resolve = done; reject = fail; });
  let settled = false;
  let unlisten: (() => void) | undefined;
  const finish = (result?: Result, error?: unknown) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    unlisten?.();
    if (result) resolve(result);
    else reject(error);
  };
  const timer = setTimeout(() => finish(undefined, new Error('editor.saveFailed')), COMMAND_EDITOR_TIMEOUT_MS);
  void listen<Result>(resultEvent, event => {
    if (event.payload.requestId === requestId && accepts(event.payload)) finish(event.payload);
  }).then(stop => {
    if (settled) { stop(); return; }
    unlisten = stop;
    return emit(requestEvent, { ...request, requestId });
  }).catch(error => finish(undefined, error));
  return promise;
}

/** 终端弹窗 → 主窗：挂载完成，请求一次性历史快照（request→reply 避免竞态）。 */
export interface PopoutTerminalRequestSnapshotPayload {
  portId: string;
}

/** 主窗 → 终端弹窗：当前终端缓冲 + 显示态快照（一次性）。 */
export interface PopoutTerminalSnapshotPayload {
  portId: string;
  /** 显示态（TerminalState 纯显示字段）+ 历史行（方案B：行来自环形缓冲区快照）。 */
  terminal: TerminalState & { lines: TerminalLine[] };
  tabId?: string;
  portMeta?: PopoutTerminalPortMetaPayload;
}

/** 主窗 → 终端弹窗：实时 TX 回显同步。 */
export interface PopoutTerminalTxPayload {
  portId: string;
  timestamp: number;
  content: string;
  isHex: boolean;
  rawData?: number[];
}

/** 主窗 ↔ 终端弹窗：端口状态、协议模板与显示元数据同步。 */
export interface PopoutTerminalPortMetaPayload {
  portId: string;
  portStatus?: PortStatus;
  protocolTemplateId?: string;
  protocolTemplates?: ProtocolTemplate[];
  highlightRuleSets?: HighlightRuleSet[];
  portName?: string;
  portType?: SerialPort['type'];
  hostLabel?: string;
  remotePortId?: string;
  remoteRole?: SerialPort['remoteRole'];
  remoteAllowLoan?: boolean;
  loan?: PortLoanInfo;
  mode?: SerialPort['mode'];
  tabId?: string;
  fromPopout?: boolean;
}

/** 主窗（全局搜索）→ 终端弹窗：聚焦并定位高亮记录。 */
export interface PopoutTerminalRevealPayload {
  portId: string;
  timestamp: number;
  lineIndex?: number;
  startSeq?: number;
  endSeq?: number;
  direction?: string;
  spans?: Array<{ seq: number; start: number; end: number }>;
  displayFormat?: DisplayFormat;
}

export interface PopoutTimelineGroupPayload {
  id: string;
  name: string;
  color: string;
  memberSlots: string[];
  mappings: TimelineMapping[];
  dragSyncPolicy: DragSyncPolicy;
  referenceSourceId?: string;
  mode: TimelineMode;
  committedAnchor: TimelineAnchor | null;
  previewAnchor: TimelineAnchor | null;
}

export interface PopoutTimelineTabPayload {
  id: string;
  title: string;
  kind: TabItem['kind'];
  portId?: string;
  sourceKind?: 'live' | 'replay';
  clockId?: string;
}

export interface PopoutTimelineSyncPayload {
  groups: PopoutTimelineGroupPayload[];
  tabs?: PopoutTimelineTabPayload[];
  fromCrossWindow?: boolean;
}

export interface PopoutTimelineTargetPayload {
  groupId: string;
  timestamp: number;
  phase: TimelinePhase;
  mode?: TimelineMode;
  originSlotId?: string;
  fromCrossWindow?: boolean;
}

export type PopoutTimelineFromPopoutPayload =
  | {
      kind: 'target';
      groupId: string;
      portId: string;
      slotId: string;
      timestamp: number;
      phase: TimelinePhase;
      fromCrossWindow: true;
    }
  | {
      kind: 'create';
      portId: string;
      slotId: string;
      group: {
        id: string;
        name: string;
        color: string;
        memberSlots: string[];
        dragSyncPolicy: DragSyncPolicy;
        referenceSourceId?: string;
        anchor?: TimelineAnchor;
        mode?: TimelineMode;
      };
      fromCrossWindow: true;
    }
  | {
      kind: 'members';
      groupId: string;
      portId: string;
      slotId: string;
      memberSlots: string[];
      fromCrossWindow: true;
    }
  | {
      kind: 'delete';
      groupId: string;
      portId: string;
      slotId: string;
      fromCrossWindow: true;
    }
  | {
      kind: 'mode';
      groupId: string;
      portId: string;
      slotId: string;
      mode: TimelineMode;
      fromCrossWindow: true;
    }
  | {
      kind: 'dragSyncPolicy';
      groupId: string;
      portId: string;
      slotId: string;
      policy: DragSyncPolicy;
      fromCrossWindow: true;
    }
  | {
      kind: 'mapping';
      groupId: string;
      portId: string;
      slotId: string;
      mapping: TimelineMapping;
      fromCrossWindow: true;
    };

/** 主窗(Rust) → 主窗(前端)：某终端弹出窗已关闭 → 回贴标签。 */
export interface PopoutTerminalClosedPayload {
  portId: string;
}

/** 主窗 → 弹窗：全部串口连接状态快照（issue #7-5 初始态对表）。 */
export interface PortStatusSyncItem {
  portId: string;
  status: string;
  name?: string;
  portType?: string;
  remoteRole?: string;
  remoteAllowLoan?: boolean;
  loan?: PortLoanInfo;
  toolRunning?: boolean;
  pluginToolRunning?: boolean;
}

/** 主窗保存软件界面缩放后，通知已打开的独立 WebView。 */
export interface UiScaleChangedPayload {
  percent: number;
}

/** Quick-Send 弹出窗可切换的插件面板提供方描述。 */
export interface QuickSendProviderOption {
  pluginId: string;
  pluginName: string;
  installGeneration: string;
  viewId: string;
  label: string;
}

/** 主窗 → Quick-Send 弹窗：当前可用插件面板列表、已选视图与状态。 */
export interface QuickSendProvidersPayload {
  providers: QuickSendProviderOption[];
  selected: PluginViewPreference | null;
  state: PluginViewState;
}

/** Quick-Send 弹窗 → 主窗：宿主容器边界与可见性（供主窗放置原生插件视图）。 */
export interface QuickSendViewRectPayload {
  rect: PluginViewRect;
  visible: boolean;
  occlusions?: PluginViewportRect[];
  clientId?: string;
}

export const popoutEventService = {
  /** 弹窗 → 主窗：请求发送。 */
  onSendCommand: (callback: (payload: PopoutSendCommandPayload) => void) => {
    return listen<PopoutSendCommandPayload>('popout:send-command', (event) => {
      callback(event.payload);
    });
  },
  onSendCommandResult: (callback: (payload: PopoutSendCommandResultPayload) => void) =>
    listen<PopoutSendCommandResultPayload>('popout:send-command:result', event => callback(event.payload)),

  /** 弹窗 → 主窗：请求打开配置弹窗指定页。 */
  onOpenConfig: (callback: (payload: PopoutOpenConfigPayload) => void) => {
    return listen<PopoutOpenConfigPayload>('popout:open-config', (event) => {
      callback(event.payload);
    });
  },

  /** Main window → existing help singleton: navigate to a new article/anchor. */
  onHelpOpen: (callback: (payload: PopoutHelpOpenPayload) => void) => {
    return listen<PopoutHelpOpenPayload>('help:open', (event) => {
      callback(event.payload);
    });
  },

  onCommandEditorRequest: (callback: (payload: CommandEditorRequest) => void) => {
    return listen<CommandEditorRequest>('popout:command-editor-request', event => callback(event.payload));
  },

  onCommandEditorSnapshot: (callback: (snapshot: CommandEditorSnapshot) => void) => {
    return listen<CommandEditorSnapshot>('command-editor:snapshot', event => callback(event.payload));
  },

  requestCommandEditor: (request: CommandEditorAction) => requestEditorEvent<CommandEditorResult>('popout:command-editor-request', 'command-editor:result', request),
  requestCommandEditorClientLeave: (action: 'save' | 'discard', identity?: CommandEditorClientIdentity) => requestEditorEvent<CommandEditorClientResult>(
    'command-editor:client-leave', 'command-editor:client-result', { action, ...identity },
    result => !identity || result.clientId === identity.clientId && result.sessionId === identity.sessionId &&
      Number.isSafeInteger(result.sequence) && result.sequence! >= identity.sequence,
  ),
  onCommandEditorClientLeave: (callback: (request: CommandEditorClientRequest) => void) => listen<CommandEditorClientRequest>('command-editor:client-leave', event => callback(event.payload)),
  emitCommandEditorClientResult: (result: CommandEditorClientResult): Promise<void> => emit('command-editor:client-result', result),
  onCommandEditorClientState: (callback: (state: CommandEditorClientState | boolean) => void) => listen<CommandEditorClientState | boolean>('command-editor:client-state', event => callback(event.payload)),
  emitCommandEditorClientState: (state: CommandEditorClientState | boolean): Promise<void> => emit('command-editor:client-state', state),

  emitCommandEditorSnapshot: (snapshot: CommandEditorSnapshot): Promise<void> => emit('command-editor:snapshot', snapshot),
  emitCommandEditorResult: (result: CommandEditorResult): Promise<void> => emit('command-editor:result', result),

  /** 主窗 → 弹窗：命令集已变更（携带完整命令集载荷，弹窗直接消费）。 */
  onCommandSetsChanged: (callback: (sets: SendCommandSet[]) => void) => {
    return listen<SendCommandSet[]>('command-sets:changed', (event) => {
      callback(event.payload);
    });
  },

  /** 主窗 → 弹窗：活动标签已变更。 */
  onActiveTabChanged: (callback: (payload: ActiveTabChangedPayload) => void) => {
    return listen<ActiveTabChangedPayload>('active-tab:changed', (event) => {
      callback(event.payload);
    });
  },

  /** 弹窗 → 主窗：挂载完成，请求一次状态对表（主窗回放 active-tab:changed）。 */
  onRequestSync: (callback: (request?: CommandEditorSyncRequest) => void) => {
    return listen<CommandEditorSyncRequest | null>('popout:request-sync', event => {
      callback(event.payload ?? undefined);
    });
  },

  /** 终端弹窗 → 主窗：请求历史快照。 */
  onTerminalRequestSnapshot: (callback: (payload: PopoutTerminalRequestSnapshotPayload) => void) => {
    return listen<PopoutTerminalRequestSnapshotPayload>('popout:terminal:request-snapshot', (event) => {
      callback(event.payload);
    });
  },

  /** 主窗 → 终端弹窗：回推历史快照。 */
  onTerminalSnapshot: (callback: (payload: PopoutTerminalSnapshotPayload) => void) => {
    return listen<PopoutTerminalSnapshotPayload>('popout:terminal:snapshot', (event) => {
      callback(event.payload);
    });
  },

  /** 主窗(Rust) → 主窗(前端)：终端弹出窗关闭 → 回贴标签。 */
  onTerminalClosed: (callback: (payload: PopoutTerminalClosedPayload) => void) => {
    return listen<PopoutTerminalClosedPayload>('popout:terminal:closed', (event) => {
      callback(event.payload);
    });
  },

  /** 主窗 → 终端弹窗：实时 TX 回显。 */
  onTerminalTx: (callback: (payload: PopoutTerminalTxPayload) => void) => {
    return listen<PopoutTerminalTxPayload>('popout:terminal:tx', (event) => {
      callback(event.payload);
    });
  },

  /** 主窗 ↔ 终端弹窗：端口状态与协议元数据。 */
  onTerminalPortMeta: (callback: (payload: PopoutTerminalPortMetaPayload) => void) => {
    return listen<PopoutTerminalPortMetaPayload>('popout:terminal:port-meta', (event) => {
      callback(event.payload);
    });
  },

  /** 主窗 → 终端弹窗：全局搜索跳转并高亮记录。 */
  onTerminalReveal: (callback: (payload: PopoutTerminalRevealPayload) => void) => {
    return listen<PopoutTerminalRevealPayload>('popout:terminal:reveal', (event) => {
      callback(event.payload);
    });
  },

  /** 主窗 → 终端弹窗：时间线组拓扑与模式同步。 */
  onTimelineSync: (callback: (payload: PopoutTimelineSyncPayload) => void) => {
    return listen<PopoutTimelineSyncPayload>('popout:timeline:sync', (event) => {
      callback(event.payload);
    });
  },

  /** 主窗 → 终端弹窗：时间线目标时间戳同步。 */
  onTimelineTarget: (callback: (payload: PopoutTimelineTargetPayload) => void) => {
    return listen<PopoutTimelineTargetPayload>('popout:timeline:target', (event) => {
      callback(event.payload);
    });
  },

  /** 终端弹窗 → 主窗：时间线操作与导航回传。 */
  onTimelineFromPopout: (callback: (payload: PopoutTimelineFromPopoutPayload) => void) => {
    return listen<PopoutTimelineFromPopoutPayload>('popout:timeline:from-popout', (event) => {
      callback(event.payload);
    });
  },

  /** 主窗 → 弹窗：全部串口连接状态快照（request-sync 时回放，issue #7-5）。 */
  onPortStatusesSync: (callback: (payload: PortStatusSyncItem[]) => void) => {
    return listen<PortStatusSyncItem[]>('port-statuses:sync', (event) => {
      callback(event.payload);
    });
  },

  onUiScaleChanged: (callback: (payload: UiScaleChangedPayload) => void) => {
    return listen<UiScaleChangedPayload>('ui-scale:changed', (event) => {
      callback(event.payload);
    });
  },

  /** 主窗 → Quick-Send 弹窗：同步可用插件面板提供方、选中视图与视图状态。 */
  onQuickSendProviders: (callback: (payload: QuickSendProvidersPayload) => void) => {
    return listen<QuickSendProvidersPayload>('popout:quick-send-providers', (event) => {
      callback(event.payload);
    });
  },

  /** Quick-Send 弹窗 → 主窗：切换当前选中的快捷发送视图（null 为内置命令面板）。 */
  onQuickSendSelectView: (callback: (payload: { preference: PluginViewPreference | null; clientId?: string }) => void) => {
    return listen<{ preference: PluginViewPreference | null; clientId?: string }>('popout:quick-send-select-view', (event) => {
      callback(event.payload);
    });
  },

  /** Quick-Send 弹窗 → 主窗：上报宿主容器几何矩形与可见性。 */
  onQuickSendViewRect: (callback: (payload: QuickSendViewRectPayload) => void) => {
    return listen<QuickSendViewRectPayload>('popout:quick-send-view-rect', (event) => {
      callback(event.payload);
    });
  },

  /** Quick-Send 弹窗 → 主窗：请求重试当前失败的插件视图。 */
  onQuickSendRetryView: (callback: (payload?: { clientId?: string }) => void) => {
    return listen<{ clientId?: string }>('popout:quick-send-retry-view', (event) => {
      callback(event.payload);
    });
  },
  onQuickSendClosed: (callback: () => void) => listen('popout:quick-send:closed', () => callback()),

  emitSendCommand: (payload: PopoutSendCommandPayload): Promise<void> => {
    return emit('popout:send-command', payload);
  },
  emitSendCommandResult: (payload: PopoutSendCommandResultPayload): Promise<void> => emit('popout:send-command:result', payload),

  emitOpenConfig: (payload: PopoutOpenConfigPayload): Promise<void> => {
    return emit('popout:open-config', payload);
  },

  /** Committed sets only; editor consumers use command-editor:snapshot. */

  emitCommandSetsChanged: (sets: SendCommandSet[]): Promise<void> => {
    return emit('command-sets:changed', sets);
  },

  emitActiveTabChanged: (payload: ActiveTabChangedPayload): Promise<void> => {
    return emit('active-tab:changed', payload);
  },

  emitRequestSync: (identity?: CommandEditorSyncRequest): Promise<void> => {
    return identity ? emit('popout:request-sync', identity) : emit('popout:request-sync');
  },

  /** 终端弹窗 → 主窗：请求历史快照。 */
  emitTerminalRequestSnapshot: (payload: PopoutTerminalRequestSnapshotPayload): Promise<void> => {
    return emit('popout:terminal:request-snapshot', payload);
  },

  /** 主窗 → 终端弹窗：回推历史快照。 */
  emitTerminalSnapshot: (payload: PopoutTerminalSnapshotPayload): Promise<void> => {
    return emit('popout:terminal:snapshot', payload);
  },

  /** 主窗 → 终端弹窗：广播实时 TX 回显。 */
  emitTerminalTx: (payload: PopoutTerminalTxPayload): Promise<void> => {
    return emit('popout:terminal:tx', payload);
  },

  /** 主窗 ↔ 终端弹窗：同步端口状态与协议元数据。 */
  emitTerminalPortMeta: (payload: PopoutTerminalPortMetaPayload): Promise<void> => {
    return emit('popout:terminal:port-meta', payload);
  },

  /** 主窗 → 终端弹窗：请求定位到匹配记录。 */
  emitTerminalReveal: (payload: PopoutTerminalRevealPayload): Promise<void> => {
    return emit('popout:terminal:reveal', payload);
  },

  /** 主窗 → 终端弹窗：同步时间线组。 */
  emitTimelineSync: (payload: PopoutTimelineSyncPayload): Promise<void> => {
    return emit('popout:timeline:sync', payload);
  },

  /** 主窗 → 终端弹窗：同步时间线目标位置。 */
  emitTimelineTarget: (payload: PopoutTimelineTargetPayload): Promise<void> => {
    return emit('popout:timeline:target', payload);
  },

  /** 终端弹窗 → 主窗：发送时间线操作或位置更新。 */
  emitTimelineFromPopout: (payload: PopoutTimelineFromPopoutPayload): Promise<void> => {
    return emit('popout:timeline:from-popout', payload);
  },

  /** 主窗 → 弹窗：回放全部串口连接状态（issue #7-5）。 */
  emitPortStatusesSync: (payload: PortStatusSyncItem[]): Promise<void> => {
    return emit('port-statuses:sync', payload);
  },

  emitUiScaleChanged: (percent: number): Promise<void> => {
    return emit('ui-scale:changed', { percent });
  },

  /** 主窗 → Quick-Send 弹窗：推送可用插件面板列表、选中视图与状态。 */
  emitQuickSendProviders: (payload: QuickSendProvidersPayload): Promise<void> => {
    return emit('popout:quick-send-providers', payload);
  },

  /** Quick-Send 弹窗 → 主窗：请求切换插件面板视图。 */
  emitQuickSendSelectView: (preference: PluginViewPreference | null, clientId?: string): Promise<void> => {
    return emit('popout:quick-send-select-view', { preference, clientId });
  },

  /** Quick-Send 弹窗 → 主窗：上报插件视图宿主区域矩形。 */
  emitQuickSendViewRect: (payload: QuickSendViewRectPayload): Promise<void> => {
    return emit('popout:quick-send-view-rect', payload);
  },

  /** Quick-Send 弹窗 → 主窗：请求重试插件视图。 */
  emitQuickSendRetryView: (clientId?: string): Promise<void> => {
    return emit('popout:quick-send-retry-view', { clientId });
  },
};
