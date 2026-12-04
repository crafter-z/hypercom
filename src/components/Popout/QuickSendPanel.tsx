import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import { popoutEventService } from '../../services/tauri';
import { LINE_ENDING_VALUES, lineEndingLabelKey } from '../../utils/sendUtils';
import { clampInterval, clampRoundInterval } from '../../utils/textSend';
import { getCommandStepKind, isExecutableCommand } from '../../utils/commandSteps';
import { NumericInput } from '../shared/NumericInput';
import { SegmentedControl } from '../shared/SegmentedControl';
import { usePopoutSync } from './usePopoutSync';
import { usePanelTextConfig } from './usePanelTextConfig';
import QuickSendList from './QuickSendList';
import QuickSendText from './QuickSendText';
import type { LineEnding, SendCommand } from '../../types';

/** 发送成功的行内闪烁时长（与内联条共用"短促闪烁"反馈语言）。 */
const FLASH_MS = 280;

/** 文本模式发送间隔 / 轮次间隔的可调上限（ms）。 */
const SEND_INTERVAL_MAX = 60_000;
const ROUND_INTERVAL_MAX = 600_000;

interface LastSentInfo {
  id: string;
  label: string;
  count: number;
}

function commandDisplayLabel(cmd: SendCommand): string {
  if (cmd.name.trim()) return cmd.name.trim();
  if (getCommandStepKind(cmd) === 'setParams') return `${cmd.baudRate ?? 0} baud`;
  return cmd.content;
}

/**
 * 快捷发送面板（高密度独立命令发送窗，宿主无关组件）。
 *
 * 架构原则：弹窗与主窗不共享可变前端态，只交换意图/事件。
 * - Main owns versioned command drafts; usePopoutSync retains local text until
 *   replacement/save/discard is acknowledged. Only committed rows may send.
 * - 模式 A（命令列表）：发送优先的紧凑命令面板（网格 / 紧凑列表双视图），
 *   单击即发，按需切换「编辑模式」或右键编辑。
 * - 模式 B（文本）：textarea 每行一条命令，当前行 / 顺序 / 从光标 / 循环由共享引擎驱动。
 * - 目标端口与在线状态合入顶栏胶囊（`portId` 直传主窗，缺省跟随主窗活动标签）。
 */
const QuickSendPanel: React.FC = () => {
  const { t } = useTranslation();
  const editor = usePopoutSync();
  const { sets, activePortId, ports, connectedPortIds, openSetEditor } = editor;
  const { config, patchConfig } = usePanelTextConfig();

  // Keep both modes mounted so expanded editors, search, and active text loops survive tab switches.
  const [mode, setMode] = useState<'list' | 'text'>('list');
  const [selectedSetId, setSelectedSetId] = useState<string | null>(null);
  const [flashingId, setFlashingId] = useState<string | null>(null);
  const [lastSent, setLastSent] = useState<LastSentInfo | null>(null);
  const [text, setText] = useState('');
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const selectedSet = useMemo(
    () => sets.find((s) => s.id === selectedSetId) ?? sets[0] ?? null,
    [sets, selectedSetId],
  );

  useEffect(
    () => () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    },
    [],
  );

  /** 实际发送目标：手动选择的端口优先，缺省跟随主窗活动标签。 */
  const effectivePortId = config.portId || activePortId;
  const canSend = effectivePortId != null;
  const isConnected = effectivePortId != null && connectedPortIds.has(effectivePortId);

  /** Each intent carries an explicit target; a text sequence freezes it at start. */
  const emitSendIntent = useCallback(
    (content: string, isHex: boolean, lineEnding: LineEnding, portId = effectivePortId) => {
      if (!portId) return Promise.reject(new Error('No serial target selected'));
      return popoutEventService.emitSendCommand({ content, isHex, lineEnding, portId });
    },
    [effectivePortId],
  );

  /** 行内闪烁反馈。 */
  const flashRow = useCallback((id: string) => {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    setFlashingId(id);
    flashTimerRef.current = setTimeout(() => setFlashingId(null), FLASH_MS);
  }, []);

  /** 模式 A：主窗核验已保存步骤快照后单步执行；目标端口来自顶栏选择器。 */
  const sendCommand = useCallback(
    (cmd: SendCommand) => {
      if (
        !effectivePortId ||
        !selectedSet ||
        !isExecutableCommand(cmd) ||
        !editor.ready ||
        editor.saving ||
        editor.pending ||
        editor.dirtyIds.has(selectedSet.id)
      ) {
        return;
      }
      void popoutEventService
        .emitSendCommand({ kind: 'savedCommand', setId: selectedSet.id, command: cmd, portId: effectivePortId })
        .catch((e) => console.debug('[QuickSendPanel] emitSendCommand failed:', e));
      flashRow(cmd.id);
      const label = commandDisplayLabel(cmd);
      setLastSent((prev) =>
        prev && prev.id === cmd.id
          ? { id: cmd.id, label, count: prev.count + 1 }
          : { id: cmd.id, label, count: 1 },
      );
    },
    [effectivePortId, selectedSet, editor.ready, editor.saving, editor.pending, editor.dirtyIds, flashRow],
  );

  return (
    <div className="quicksend-panel">
      {/* 紧凑顶栏：模式切换 + 目标串口与实时状态 */}
      <div className="quicksend-header quicksend-params">
        <div className="quicksend-header-main">
          <div className="quicksend-mode-tabs" role="tablist" aria-label={t('quickSend.setLabel')}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'list'}
              className={`quicksend-mode-tab${mode === 'list' ? ' active' : ''}`}
              onClick={() => setMode('list')}
            >
              {t('quickSend.mode.list')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'text'}
              className={`quicksend-mode-tab${mode === 'text' ? ' active' : ''}`}
              onClick={() => setMode('text')}
            >
              {t('quickSend.mode.text')}
            </button>
          </div>

          <div
            className={`quicksend-port-pill${isConnected ? ' is-connected' : ''}${!effectivePortId ? ' is-empty' : ''}`}
          >
            <span
              className={`quicksend-dot${isConnected ? ' is-connected' : ''}`}
              aria-hidden="true"
            />
            <select
              className="quicksend-port-select"
              value={config.portId}
              disabled={ports.length === 0 && !config.portId && !activePortId}
              onChange={(e) => patchConfig({ portId: e.target.value })}
              title={t('quickSend.targetPort')}
              aria-label={t('quickSend.targetPort')}
            >
              <option value="">
                {activePortId
                  ? t('quickSend.followActivePort', { port: activePortId })
                  : t('quickSend.followActivePortNone')}
              </option>
              {config.portId && !ports.some((port) => port.id === config.portId) && (
                <option value={config.portId}>{config.portId}</option>
              )}
              {ports.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* 文本模式紧凑参数条：格式 / 行尾 / 行间 / 轮间 全部压缩在单行（窄窗自动换行） */}
        {mode === 'text' && (
          <div className="quicksend-text-params">
            <SegmentedControl
              className="quicksend-format-toggle"
              aria-label={t('quickSend.format')}
              value={config.isHex ? 'hex' : 'string'}
              options={[
                { value: 'string', label: 'STR' },
                { value: 'hex', label: 'HEX' },
              ]}
              onChange={(format) => patchConfig({ isHex: format === 'hex' })}
            />
            <select
              className="select quicksend-compact-select"
              value={config.lineEnding}
              aria-label={t('quickSend.lineEnding')}
              title={config.isHex ? t('sendSection.lineEnding.disabledInHex') : t('quickSend.lineEnding')}
              disabled={config.isHex}
              onChange={(e) => patchConfig({ lineEnding: e.target.value as LineEnding })}
            >
              {LINE_ENDING_VALUES.map((v) => (
                <option key={v} value={v}>
                  {t(lineEndingLabelKey(v, 'sendSection'))}
                </option>
              ))}
            </select>
            <label className="quicksend-inline-metric" title={t('quickSend.sendInterval')}>
              <span className="quicksend-metric-label">{t('quickSend.sendIntervalShort')}</span>
              <NumericInput
                className="input quicksend-metric-input"
                aria-label={t('quickSend.sendInterval')}
                min={1}
                max={SEND_INTERVAL_MAX}
                step={1}
                value={config.sendIntervalMs}
                onCommit={(value) => patchConfig({ sendIntervalMs: clampInterval(value) })}
              />
              <span className="quicksend-metric-unit">ms</span>
            </label>
            <label className="quicksend-inline-metric" title={t('quickSend.roundInterval')}>
              <span className="quicksend-metric-label">{t('quickSend.roundIntervalShort')}</span>
              <NumericInput
                className="input quicksend-metric-input"
                aria-label={t('quickSend.roundInterval')}
                min={0}
                max={ROUND_INTERVAL_MAX}
                step={1}
                value={config.roundIntervalMs}
                onCommit={(value) => patchConfig({ roundIntervalMs: clampRoundInterval(value) })}
              />
              <span className="quicksend-metric-unit">ms</span>
            </label>
          </div>
        )}
      </div>

      <div style={{ display: mode === 'list' ? 'contents' : 'none' }}>
        <QuickSendList
          active={mode === 'list'}
          sets={sets}
          selectedSet={selectedSet}
          onSelectSet={setSelectedSetId}
          flashingId={flashingId}
          lastSentId={lastSent?.id ?? null}
          onSend={sendCommand}
          onOpenSetEditor={openSetEditor}
          ready={editor.ready}
          dirty={editor.dirty}
          dirtyIds={editor.dirtyIds}
          pending={editor.pending}
          saving={editor.saving}
          error={editor.error}
          conflict={editor.conflict}
          canSend={canSend}
          onReplaceSets={editor.replaceSets}
          onSave={editor.save}
          onDiscard={editor.discard}
          onOverwriteHost={editor.overwriteHost}
          onReloadHost={editor.reloadHost}
        />
      </div>

      {/* Keep QuickSendText mounted so switching tabs does not silently abort a running text sequence. */}
      <div style={{ display: mode === 'text' ? 'contents' : 'none' }}>
        <QuickSendText
          text={text}
          onTextChange={setText}
          config={config}
          canSend={canSend}
          targetPortId={effectivePortId}
          onSendLine={emitSendIntent}
        />
      </div>

      <div className="quicksend-footer">
        {effectivePortId ? (
          <span className="quicksend-target">
            <span
              className={`quicksend-dot${isConnected ? ' is-connected' : ''}`}
              aria-hidden="true"
            />
            <span className="quicksend-target-port">{effectivePortId}</span>
            <span className={`quicksend-target-status${isConnected ? ' is-connected' : ''}`}>
              {isConnected
                ? t('sidebar.port.status.connected')
                : t('sidebar.port.status.disconnected')}
            </span>
            {mode === 'text' && (
              <span className="quicksend-target-meta">
                {config.isHex ? 'HEX' : `STR · ${t(lineEndingLabelKey(config.lineEnding, 'sendSection'))}`}
              </span>
            )}
          </span>
        ) : (
          <span className="quicksend-target quicksend-target-muted">
            {ports.length === 0 ? t('quickSend.noPorts') : t('quickSend.noActivePort')}
          </span>
        )}

        {mode === 'list' && (
          <span className="quicksend-footer-right">
            {lastSent ? (
              <span className="quicksend-last-sent" title={lastSent.label}>
                <Check size={11} aria-hidden="true" />
                <span className="quicksend-last-sent-label">
                  {t('quickSend.lastSent', { name: lastSent.label })}
                </span>
                {lastSent.count > 1 && <span className="quicksend-last-sent-count">×{lastSent.count}</span>}
              </span>
            ) : (
              <span className="quicksend-shortcut-hint">{t('quickSend.shortcutHint')}</span>
            )}
          </span>
        )}
      </div>
    </div>
  );
};

export default QuickSendPanel;
