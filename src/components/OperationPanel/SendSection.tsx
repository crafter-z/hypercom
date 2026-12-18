import React, { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useOperationStore } from '../../stores/useOperationStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { getActivePortId, useAppStore } from '../../stores/useAppStore';
import { useSystemStore } from '../../stores/useSystemStore';
import { useRuleStore } from '../../stores/useRuleStore';
import { Send, Edit3, Play, Square, X, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SendCommand, SendHistoryEntry } from '../../types';
import { useHexCompose } from './hooks/useHexCompose';
import { useFileSend } from './hooks/useFileSend';
import { useSendHistoryRecall } from './hooks/useSendHistoryRecall';
import { useCyclicStatus } from './hooks/cyclicRuntime';
import { QuickSendStrip } from './components/QuickSendStrip';
import { LineEndingSelect } from './components/LineEndingSelect';
import { FileSendProgress, SendFileButton } from './components/SendFileControls';
import { orderedCommands } from '../../utils/commandOrder';
import { isExecutableCommand, isSendCommand } from '../../utils/commandSteps';
import { executeQuickCommand } from '../../utils/commandExecution';
import { clearFlowStatus, isFlowRunning, useFlowStatus } from '../../utils/flowRuntime';
import type { FlowPhase } from '../../utils/flowRuntime';
import { saveQuickPreferences, scheduleQuickPreferenceSave } from '../../hooks/useConfigPersistence';
import { CONFIG_BOUNDS } from '../../utils/bounds';
import { NumericInput } from '../shared/NumericInput';
import { useMenuPlacement } from '../shared/menuPlacement';
import { useOutsideDismiss } from '../shared/useOutsideDismiss';
import { usePluginViewOverlay } from '../shared/usePluginViewOverlay';
import { useDialogLifecycle } from '../shared/useDialogLifecycle';

const CHUNK_SIZE_PRESETS = [
  { label: '1 KB', value: 1024 },
  { label: '16 KB', value: 16384 },
  { label: '64 KB', value: 65536 },
  { label: '256 KB', value: 262144 },
] as const;

const DELAY_MS_PRESETS = [
  { value: 0, labelKey: 'sendSection.file.delayFull', fallback: '0ms Full' },
  { value: 5, label: '5ms' },
  { value: 10, label: '10ms' },
  { value: 50, label: '50ms' },
] as const;

interface FileSendSettingsPanelProps {
  id: string;
  anchor: { x: number; y: number };
  triggerRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}

function FileSendSettingsPanel({ id, anchor, triggerRef, onClose }: FileSendSettingsPanelProps) {
  const { t } = useTranslation();
  const chunkInputId = useId();
  const delayInputId = useId();
  const fileSendChunkSize = useAppStore((s) => s.config.fileSendChunkSize);
  const fileSendDelayMs = useAppStore((s) => s.config.fileSendDelayMs);
  const { ref, pos } = useMenuPlacement(anchor.x, anchor.y);
  const ready = usePluginViewOverlay(true, ref);
  useOutsideDismiss(ref, onClose, true, triggerRef);
  useDialogLifecycle({ open: true, dialogRef: ref, onClose });

  return createPortal(
    <div
      ref={ref}
      id={id}
      role="dialog"
      aria-label={t('sendSection.file.settings', 'File send settings')}
      tabIndex={-1}
      className="op-file-settings-popover"
      style={{ left: pos.x, top: pos.y, visibility: ready ? 'visible' : 'hidden' }}
    >
      <div className="op-file-settings-header">
        <strong>
          <SlidersHorizontal size={13} aria-hidden="true" />
          {t('sendSection.file.settings', 'File send settings')}
        </strong>
        <button
          type="button"
          className="icon-btn"
          onClick={onClose}
          title={t('confirmDialog.cancel')}
          aria-label={t('confirmDialog.cancel')}
        >
          <X size={13} />
        </button>
      </div>
      <div className="op-file-settings-field">
        <div className="op-file-settings-label-row">
          <label htmlFor={chunkInputId}>{t('sendSection.file.chunkSize', 'Chunk size (bytes)')}</label>
          <NumericInput
            id={chunkInputId}
            className="input op-file-settings-input"
            value={fileSendChunkSize}
            min={CONFIG_BOUNDS.fileSendChunkSize[0]}
            max={CONFIG_BOUNDS.fileSendChunkSize[1]}
            onCommit={(value) => scheduleQuickPreferenceSave({ fileSendChunkSize: value })}
          />
        </div>
        <div className="op-file-settings-chips">
          {CHUNK_SIZE_PRESETS.map((preset) => (
            <button
              key={preset.value}
              type="button"
              className={`btn btn-sm op-file-chip${fileSendChunkSize === preset.value ? ' is-active' : ''}`}
              aria-pressed={fileSendChunkSize === preset.value}
              onClick={() => scheduleQuickPreferenceSave({ fileSendChunkSize: preset.value })}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>
      <div className="op-file-settings-field">
        <div className="op-file-settings-label-row">
          <label htmlFor={delayInputId}>{t('sendSection.file.delayMs', 'Inter-chunk delay (ms)')}</label>
          <NumericInput
            id={delayInputId}
            className="input op-file-settings-input"
            value={fileSendDelayMs}
            min={CONFIG_BOUNDS.fileSendDelayMs[0]}
            max={CONFIG_BOUNDS.fileSendDelayMs[1]}
            onCommit={(value) => scheduleQuickPreferenceSave({ fileSendDelayMs: value })}
          />
        </div>
        <div className="op-file-settings-chips">
          {DELAY_MS_PRESETS.map((preset) => {
            const label = 'labelKey' in preset ? t(preset.labelKey, preset.fallback) : preset.label;
            return (
              <button
                key={preset.value}
                type="button"
                className={`btn btn-sm op-file-chip${fileSendDelayMs === preset.value ? ' is-active' : ''}`}
                aria-pressed={fileSendDelayMs === preset.value}
                onClick={() => scheduleQuickPreferenceSave({ fileSendDelayMs: preset.value })}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function FileSendSettingsPopover() {
  const { t } = useTranslation();
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const close = useCallback(() => setAnchor(null), []);
  const updateAnchor = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) setAnchor({ x: Math.max(8, rect.right - 260), y: rect.top - 160 });
  }, []);
  useLayoutEffect(() => {
    if (!anchor) return;
    window.addEventListener('resize', updateAnchor);
    return () => window.removeEventListener('resize', updateAnchor);
  }, [!!anchor, updateAnchor]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`btn btn-icon btn-sm op-file-settings-btn${anchor ? ' active' : ''}`}
        title={t('sendSection.file.settings', 'File send settings')}
        aria-label={t('sendSection.file.settings', 'File send settings')}
        aria-haspopup="dialog"
        aria-controls={anchor ? id : undefined}
        aria-expanded={!!anchor}
        onClick={() => {
          if (anchor) close();
          else updateAnchor();
        }}
      >
        <SlidersHorizontal size={13} />
      </button>
      {anchor && (
        <FileSendSettingsPanel id={id} anchor={anchor} triggerRef={triggerRef} onClose={close} />
      )}
    </>
  );
}

/** i18n key for a flow phase label; terminal phases stay visible until cleared. */
function flowPhaseKey(phase: FlowPhase): string {
  return `flow.status.${phase}`;
}

export interface SendSectionProps {
  activePortId: string | null;
  isPortActive: boolean;
  isConnected: boolean;
  canWrite?: boolean;
  writeDisabledReason?: string;
  canLocalFileSend?: boolean;
  fileSendDisabledReason?: string;
  sendData: (portId: string, data: string, isHex: boolean, lineEnding: string) => Promise<number>;
  historyUp: () => SendHistoryEntry | null;
  historyDown: () => SendHistoryEntry | null;
}

const SendSection: React.FC<SendSectionProps> = ({
  activePortId,
  isPortActive,
  isConnected,
  canWrite = true,
  writeDisabledReason,
  canLocalFileSend = true,
  fileSendDisabledReason,
  sendData,
  historyUp,
  historyDown,
}) => {
  const { t } = useTranslation();
  const sendInput = useOperationStore((s) => s.sendInput);
  const sendIsHex = useOperationStore((s) => s.sendIsHex);
  const sendAppendLineEnding = useOperationStore((s) => s.sendAppendLineEnding);
  const setOpState = useOperationStore((s) => s.setOpState);
  const sendOnEnter = useAppStore((s) => s.config.sendOnEnter);
  const clearSendInputAfterSend = useAppStore((s) => s.config.clearSendInputAfterSend);
  // 选择器闭包引用 prop activePortId（props 变化时组件重渲染、重新订阅）。
  // 返回 undefined/字符串原语，zustand Object.is 比较安全——不会因选择器
  // 构造新对象在每次 terminal store 更新时误重渲染。
  const encoding = useTerminalStore((s) => (activePortId ? s.terminals[activePortId]?.encoding : undefined));
  // issue #12：循环发送为每端口独立状态——按钮按**当前聚焦端口**查询，切换
  // 标签后按钮自动反映该端口的循环运行态（切回正在循环的端口显示「停止」）。
  const cyclicLoops = useOperationStore((s) => s.cyclicLoops);
  const setCyclicLoop = useOperationStore((s) => s.setCyclicLoop);
  const isLoopSending = activePortId ? !!cyclicLoops[activePortId] : false;
  const sendCommandSets = useRuleStore((s) => s.sendCommandSets);
  const activeSendCommandSetId = useRuleStore((s) => s.activeSendCommandSetId);
  const setActiveSendCommandSetId = useRuleStore((s) => s.setActiveSendCommandSetId);
  const setConfigActiveTab = useSystemStore((s) => s.setConfigActiveTab);
  const toggleConfigModal = useSystemStore((s) => s.toggleConfigModal);

  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // 增强流程运行态（每端口）：目标端口被流程独占时，本区所有手动发送入口
  // 都要置灰并拦截——统一入口 sendToPort 仍会兜底拒绝，界面不能给出假可用状态。
  const flowStatus = useFlowStatus(activePortId);
  const flowBusy = isFlowRunning(activePortId);
  // 普通（非增强）循环发送的非独占运行态：只做可见性与停止入口，不锁手动发送。
  const cyclicStatus = useCyclicStatus(activePortId);

  // HEX 预览/转换 + 字节计数（含非法输入的错误态）与发送历史召回各自成模块。
  const { byteCount, inputErrorKey, toEditableValue, formatPasteValue, toggleHexMode } = useHexCompose({
    sendInput,
    isHex: sendIsHex,
    encoding: encoding ?? 'ASCII',
  });
  const { recallUp, recallDown } = useSendHistoryRecall(historyUp, historyDown);
  const { progress, startFileSend, cancelFileSend } = useFileSend(activePortId);

  // Quick-send is driven by the ACTIVE send-command set — the same sets the
  // loop-send system uses. quickSendInlineCount only gates strip visibility
  // (0 = pure pop-out mode); the visible slice is width-driven (issue #5-4).
  const activeCommands = useMemo(() => {
    const set = sendCommandSets.find((s) => s.id === activeSendCommandSetId);
    if (!set) return [];
    // 发送和改本机波特率都可单步执行；未知导入步骤仍不可执行。
    return orderedCommands(set.commands).filter(isExecutableCommand);
  }, [sendCommandSets, activeSendCommandSetId]);

  const openConfigToTab = (tab: string) => {
    setConfigActiveTab(tab);
    toggleConfigModal(true);
  };

  const effectiveWriteAllowed = isPortActive && canWrite;

  const handleSend = async () => {
    const portId = getActivePortId(useAppStore.getState());
    if (!portId || !canWrite || !sendInput.trim() || inputErrorKey !== null) return;
    // Enter sends even when the button is disabled — keep the flow lock explicit.
    if (isFlowRunning(portId)) return;
    const sentInput = sendInput;
    const written = await sendData(portId, sentInput, sendIsHex, sendAppendLineEnding);
    // issue #13：默认保留输入框内容；仅在用户开启「发送后清空」时清空。
    // 被守卫/后端拒绝（written === 0）不得清空用户输入；发送期间用户继续
    // 输入的下一行也不能被这次迟到的清空抹掉。
    if (clearSendInputAfterSend && written > 0 && useOperationStore.getState().sendInput === sentInput) {
      setOpState({ sendInput: '' });
    }
  };

  // Execute the clicked step ONCE. Sends retain their own format/line ending;
  // parameter steps change the local baud instead of sending empty content.
  const handleQuickCommand = async (cmd: SendCommand) => {
    const portId = getActivePortId(useAppStore.getState());
    if (!portId || (isSendCommand(cmd) && !cmd.content)) return;
    await executeQuickCommand(portId, cmd, sendData);
  };

  // 循环发送开关（issue #12）：按**当前聚焦端口**启停该端口的独立循环——
  // 启动前若未选中命令集则自动选首个可用集（与快捷发送共用同一激活集）；
  // 停止只影响当前聚焦端口，其它端口已运行的循环不受影响。
  const handleToggleLoop = () => {
    const activePortId = getActivePortId(useAppStore.getState());
    if (!activePortId) return;
    if (useOperationStore.getState().cyclicLoops[activePortId]) {
      setCyclicLoop(activePortId, false);
    } else {
      if (!sendCommandSets.find((s) => s.id === activeSendCommandSetId) && sendCommandSets.length > 0) {
        setActiveSendCommandSetId(sendCommandSets[0].id);
      }
      setCyclicLoop(activePortId, true);
    }
  };

  const insertNewlineAtCursor = () => {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart ?? sendInput.length;
    const end = el.selectionEnd ?? sendInput.length;
    const next = sendInput.slice(0, start) + '\n' + sendInput.slice(end);
    setOpState({ sendInput: next });
    window.setTimeout(() => {
      el.focus();
      el.setSelectionRange(start + 1, start + 1);
    }, 0);
  };

  return (
    <div className="op-section op-section-send">
      {/* 标题行：左侧分区名，右侧紧凑命令集控制（选择 + 循环开关 + 编辑）。
          循环开关为图标按钮，运行时呼吸脉动；重复轮数已并入命令集设置。 */}
      <div className="op-send-header">
        <div className="panel-card-title eyebrow">{t('sendSection.cardTitle')}</div>
        <div className="op-send-header-controls">
          <select
            className="select op-cmdset-select"
            value={activeSendCommandSetId || ''}
            onChange={(e) => setActiveSendCommandSetId(e.target.value || null)}
            title={t('rulesSection.commandSetLabel')}
          >
            <option value="">{t('rulesSection.commandSetNone')}</option>
            {sendCommandSets.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <button
            className={`btn btn-icon btn-sm op-loop-toggle${isLoopSending ? ' is-running' : ''}`}
            disabled={!isLoopSending && (!effectiveWriteAllowed || !activeSendCommandSetId || !isConnected || flowBusy)}
            onClick={handleToggleLoop}
            title={isLoopSending ? t('rulesSection.stopLoop') : (writeDisabledReason ?? t('rulesSection.startLoop'))}
          >
            {isLoopSending ? <Square size={13} /> : <Play size={13} />}
          </button>
          <button
            className="btn btn-icon btn-sm"
            title={t('rulesSection.editCommands')}
            onClick={() => openConfigToTab('commands')}
          >
            <Edit3 size={12} />
          </button>
        </div>
      </div>

      {/* 次要内容容器：流程状态条 + 快捷发送条。面板被拖矮时这一块自己滚动/
          收缩，下面的发送行（主操作列）固定保留可见，绝不被挤出面板。 */}
      <div className="op-send-secondary">
        {/* 增强流程状态条：显示当前阶段、轮次/步骤进度与终止原因；运行中提供内联停止入口，
            终止态保留到用户清除，避免「流程为什么停了」无从查起。 */}
        {flowStatus && (
          <div className={`op-flow-status is-${flowStatus.phase}`} role="status">
            <span className="op-flow-status-dot" aria-hidden="true" />
            <span className="op-flow-status-text">
              {t(flowPhaseKey(flowStatus.phase), { detail: flowStatus.detail ?? '' })}
            </span>
            {flowStatus.name && flowStatus.round !== undefined && flowStatus.step !== undefined && (
              <span className="op-flow-status-progress">
                {t(flowStatus.totalRounds ? 'flow.status.progress' : 'flow.status.progressOpen', {
                  name: flowStatus.name,
                  round: flowStatus.round,
                  total: flowStatus.totalRounds ?? 0,
                  step: flowStatus.step,
                  totalSteps: flowStatus.totalSteps ?? 0,
                })}
              </span>
            )}
            {flowBusy ? (
              <button
                type="button"
                className="btn btn-sm op-flow-status-stop"
                onClick={() => setCyclicLoop(flowStatus.portId, false)}
              >
                <Square size={11} />
                {t('operationPanel.flowStop')}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm op-flow-status-dismiss"
                onClick={() => clearFlowStatus(flowStatus.portId, flowStatus.runId)}
              >
                {t('flow.status.dismiss')}
              </button>
            )}
          </div>
        )}

        {/* 普通循环发送的非独占状态条：不阻塞手动发送，同时提供进度、重连等待与停止入口。 */}
        {!flowStatus && isLoopSending && activePortId && (
          <div className="op-flow-status is-running is-cyclic" role="status">
            <span className="op-flow-status-dot" aria-hidden="true" />
            <span className="op-flow-status-text">
              {cyclicStatus?.waitingReconnect
                ? t('flow.status.waitingReconnect')
                : t('rulesSection.loopRunning')}
            </span>
            {cyclicStatus && (
              <span className="op-flow-status-progress">
                {t(cyclicStatus.totalRounds ? 'flow.status.progress' : 'flow.status.progressOpen', {
                  name: cyclicStatus.name,
                  round: cyclicStatus.round,
                  total: cyclicStatus.totalRounds ?? 0,
                  step: cyclicStatus.step,
                  totalSteps: cyclicStatus.totalSteps,
                })}
              </span>
            )}
            <button
              type="button"
              className="btn btn-sm op-flow-status-stop"
              onClick={() => setCyclicLoop(activePortId, false)}
            >
              <Square size={11} />
              {t('rulesSection.stopLoop')}
            </button>
          </div>
        )}

        <QuickSendStrip
          commands={activeCommands}
          isPortActive={effectiveWriteAllowed}
          isBusy={flowBusy}
          onSendCommand={handleQuickCommand}
          onConfigure={() => openConfigToTab('commands')}
        />
      </div>

      {isPortActive && !canWrite && writeDisabledReason && (
        <div className="op-capability-hint" role="status">{writeDisabledReason}</div>
      )}

      <div className="op-send-row">
        <div className="op-send-editor">
          <div className="op-send-input-wrap">
            <textarea
              ref={textareaRef}
              className={`input op-send-input${inputErrorKey !== null ? ' is-error' : ''}${effectiveWriteAllowed && sendInput.length > 0 ? ' has-clear' : ''}`}
              placeholder={
                !isPortActive
                  ? t('sendSection.input.placeholder.noPort')
                  : !canWrite && writeDisabledReason
                    ? writeDisabledReason
                    : sendIsHex
                      ? t('sendSection.input.placeholder.hex')
                      : t('sendSection.input.placeholder.active')
              }
              disabled={!effectiveWriteAllowed}
              aria-invalid={inputErrorKey !== null}
              value={sendInput}
              onChange={(e) => setOpState({ sendInput: toEditableValue(e.target.value) })}
              onPaste={(e) => {
                const pasted = e.clipboardData?.getData('text');
                if (!pasted) return;
                const formatted = formatPasteValue(pasted);
                if (formatted === null) return;
                e.preventDefault();
                const el = e.currentTarget;
                const start = el.selectionStart ?? sendInput.length;
                const end = el.selectionEnd ?? sendInput.length;
                const next = sendInput.slice(0, start) + formatted + sendInput.slice(end);
                setOpState({ sendInput: next });
                const caret = start + formatted.length;
                window.setTimeout(() => {
                  el.focus();
                  el.setSelectionRange(caret, caret);
                }, 0);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') {
                  const isModEnter = e.ctrlKey || e.metaKey;
                  if (sendOnEnter) {
                    if (!isModEnter && !e.shiftKey) {
                      e.preventDefault();
                      void handleSend();
                    } else if (isModEnter) {
                      e.preventDefault();
                      insertNewlineAtCursor();
                    }
                    // Shift+Enter lets the browser insert a newline natively so Ctrl+Z undo works.
                  } else if (isModEnter) {
                    e.preventDefault();
                    void handleSend();
                  }
                  // Plain Enter and Shift+Enter when !sendOnEnter insert newlines natively.
                } else if (e.key === 'ArrowUp') {
                  const el = e.currentTarget;
                  const start = el.selectionStart ?? 0;
                  if (!el.value.slice(0, start).includes('\n')) {
                    e.preventDefault();
                    recallUp();
                  }
                } else if (e.key === 'ArrowDown') {
                  const el = e.currentTarget;
                  const end = el.selectionEnd ?? el.value.length;
                  if (!el.value.slice(end).includes('\n')) {
                    e.preventDefault();
                    recallDown();
                  }
                }
              }}
            />
            {isPortActive && sendInput.length > 0 && (
              <button
                type="button"
                className="icon-btn op-send-clear-btn"
                title={t('sendSection.clearInput')}
                aria-label={t('sendSection.clearInput')}
                onClick={() => {
                  setOpState({ sendInput: '' });
                  textareaRef.current?.focus();
                }}
              >
                <X size={12} />
              </button>
            )}
          </div>
          {/* 底部紧凑状态条：字节数/HEX错误与快捷键提示位于输入框下方，输入奇数半字节不会挤压输入框宽度。 */}
          <div className="op-send-footer">
            <div
              className={`chip op-send-byte-chip${inputErrorKey !== null ? ' is-error' : ''}`}
              title={inputErrorKey !== null ? t(inputErrorKey) : byteCount.tooltip}
            >
              {inputErrorKey !== null ? t(inputErrorKey) : byteCount.label}
            </div>
            <span className="op-send-shortcut-hint">
              {sendOnEnter ? t('sendSection.shortcutHint.enter') : t('sendSection.shortcutHint.ctrlEnter')}
            </span>
          </div>
        </div>
        <div className="op-send-actions">
          <button
            type="button"
            className="btn btn-primary op-send-btn"
            disabled={!effectiveWriteAllowed || inputErrorKey !== null || flowBusy}
            title={writeDisabledReason ?? (sendOnEnter ? t('sendSection.sendButtonTitleEnter') : t('sendSection.sendButtonTitleCtrlEnter'))}
            onClick={handleSend}
          >
            <Send size={14} />
            {t('sendSection.sendButton')}
          </button>
          <div className="op-send-options" role="group" aria-label={t('sendSection.cardTitle')}>
            <label className="checkbox-wrapper op-checkbox-compact">
              <input type="checkbox" checked={sendIsHex} onChange={(e) => toggleHexMode(e.target.checked)} />
              HEX
            </label>
            <label className="checkbox-wrapper op-checkbox-compact" title={t('sendSection.clearAfterSend')}>
              <input
                type="checkbox"
                checked={clearSendInputAfterSend}
                onChange={(e) => {
                  void saveQuickPreferences({ clearSendInputAfterSend: e.target.checked }).catch((err) =>
                    console.warn('[SendSection] Failed to save clearSendInputAfterSend:', err),
                  );
                }}
              />
              {t('sendSection.clearAfterSend')}
            </label>
            <LineEndingSelect />
          </div>
          <div className="op-file-send-group">
            <SendFileButton
              progress={progress}
              isConnected={isConnected && !flowBusy && canLocalFileSend}
              disabledTitle={fileSendDisabledReason}
              onStart={() => void startFileSend()}
              onCancel={cancelFileSend}
            />
            <FileSendSettingsPopover />
          </div>
        </div>
      </div>

      {progress && <FileSendProgress progress={progress} />}
    </div>
  );
};

// memo：props 均稳定（activePortId 字符串 / 布尔原语 / sendData·historyUp·historyDown
// 均为 useCallback 返回），OperationPanel 重渲染时不再拖累发送区。
// historyUp/Down 仅在发送历史变化（即一次真实发送）后更换引用，此时重渲染是合理的。
export default React.memo(SendSection);
