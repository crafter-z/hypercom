import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Check } from 'lucide-react';
import { popoutEventService } from '../../services/tauri';
import { useAppStore } from '../../stores/useAppStore';
import { LINE_ENDING_VALUES, lineEndingLabelKey } from '../../utils/sendUtils';
import { clampInterval, clampRoundInterval } from '../../utils/textSend';
import { getCommandStepKind, isExecutableCommand } from '../../utils/commandSteps';
import { RETRIABLE_PLUGIN_VIEW_FAILURES } from '../../types/pluginViews';
import type { PluginViewFailureCode, PluginViewRect, PluginViewState } from '../../types/pluginViews';
import { NumericInput } from '../shared/NumericInput';
import { SegmentedControl } from '../shared/SegmentedControl';
import { usePopoutSync } from './usePopoutSync';
import { usePanelTextConfig } from './usePanelTextConfig';
import QuickSendList from './QuickSendList';
import QuickSendText from './QuickSendText';
import type { LineEnding, RemoteRole, SendCommand, SerialPort } from '../../types';
import { formatPortDisplayLabel, getPortCapabilities, isRemotePortId, normalizeRemoteRole } from '../../utils/portCapabilities';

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

const DEFAULT_PLUGIN_VIEW_STATE: PluginViewState = {
  status: 'unavailable',
  error: null,
  instanceId: null,
  code: null,
};

function isRetriablePluginViewFailure(code: PluginViewFailureCode | null): boolean {
  return code !== null && RETRIABLE_PLUGIN_VIEW_FAILURES.has(code);
}

interface QuickSendPluginHostProps {
  status: PluginViewState['status'];
  instanceId: string | null;
  reportRect: (rect: PluginViewRect, visible: boolean) => void;
}

/** Hosts the native plugin child view surface inside the Quick-Send popout and reports geometry to main. */
const QuickSendPluginHost: React.FC<QuickSendPluginHostProps> = ({ status, instanceId, reportRect }) => {
  const { t } = useTranslation();
  const bodyRef = useRef<HTMLDivElement>(null);
  const zoomPercent = useAppStore((s) => s.config.uiScalePercent);

  useLayoutEffect(() => {
    const element = bodyRef.current;
    if (!element) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = element.getBoundingClientRect();
        reportRect(
          {
            x: rect.x ?? rect.left,
            y: rect.y ?? rect.top,
            width: rect.width,
            height: rect.height,
            zoomPercent,
          },
          true,
        );
      });
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    observer?.observe(element);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    update();
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      reportRect({ x: 0, y: 0, width: 0, height: 0, zoomPercent }, false);
    };
  }, [reportRect, zoomPercent, instanceId]);

  return (
    <div ref={bodyRef} className="quicksend-plugin-host">
      {status === 'loading' && (
        <div className="quicksend-plugin-loading">{t('pluginViews.loading')}</div>
      )}
    </div>
  );
};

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
  const quickSendProviders = editor.quickSendProviders ?? [];
  const selectedQuickSendView = editor.selectedQuickSendView ?? null;
  const quickSendViewState = editor.quickSendViewState ?? DEFAULT_PLUGIN_VIEW_STATE;
  const selectQuickSendView = editor.selectQuickSendView ?? (() => {});
  const retryQuickSendView = editor.retryQuickSendView ?? (() => {});
  const reportQuickSendViewRect = editor.reportQuickSendViewRect ?? (() => {});
  const openPluginSettings = editor.openPluginSettings ?? (() => {});
  const { config, patchConfig } = usePanelTextConfig();

  // Keep both modes mounted so expanded editors, search, and active text loops survive tab switches.
  const [mode, setMode] = useState<'list' | 'text'>('list');
  const [selectedSetId, setSelectedSetId] = useState<string | null>(null);
  const [flashingId, setFlashingId] = useState<string | null>(null);
  const [lastSent, setLastSent] = useState<LastSentInfo | null>(null);
  const [text, setText] = useState('');
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingAcks = useRef(new Map<string, (result: { ok: boolean; error?: string }) => void>());
  const ackSupported = useRef(false);
  useEffect(() => {
    if (typeof popoutEventService.onSendCommandResult !== 'function') {
      ackSupported.current = false;
      return;
    }
    let cancelled = false;
    let stop: (() => void) | undefined;
    void Promise.resolve(popoutEventService.onSendCommandResult(result => {
      if (cancelled) return;
      if (result.clientId && result.clientId !== editor.clientId) return;
      const resolve = pendingAcks.current.get(result.requestId);
      if (resolve) {
        pendingAcks.current.delete(result.requestId);
        resolve({ ok: result.ok, error: result.error });
      }
    })).then(unlisten => {
      if (cancelled) {
        unlisten();
        return;
      }
      stop = unlisten;
      ackSupported.current = true;
    }).catch((err) => {
      ackSupported.current = false;
      console.debug('[QuickSendPanel] onSendCommandResult registration failed:', err);
    });
    return () => {
      cancelled = true;
      ackSupported.current = false;
      stop?.();
      for (const resolve of pendingAcks.current.values()) resolve({ ok: false });
      pendingAcks.current.clear();
    };
  }, [editor.clientId]);
  const emitWithAck = useCallback(
    (payload: Parameters<typeof popoutEventService.emitSendCommand>[0]): Promise<{ ok: boolean; error?: string }> => {
      const requestId = crypto.randomUUID();
      return new Promise(resolve => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = (result: { ok: boolean; error?: string }) => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          pendingAcks.current.delete(requestId);
          resolve(result);
        };
        pendingAcks.current.set(requestId, finish);
        try {
          const emitted = popoutEventService.emitSendCommand({ ...payload, requestId, clientId: editor.clientId });
          void Promise.resolve(emitted)
            .then(() => {
              if (!ackSupported.current) {
                finish({ ok: true });
                return;
              }
              timer = setTimeout(() => finish({ ok: false, error: 'quickSend.sendFailed' }), 10_000);
            })
            .catch(err => finish({ ok: false, error: err instanceof Error ? err.message : String(err) }));
        } catch (err) {
          finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      });
    },
    [editor.clientId],
  );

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
  const isConnected = effectivePortId != null && connectedPortIds.has(effectivePortId);
  const selectedPort = effectivePortId ? ports.find(port => port.id === effectivePortId) : undefined;
  const effectivePortModel: SerialPort | null = effectivePortId
    ? selectedPort
      ? {
          id: selectedPort.id,
          name: selectedPort.name,
          type: (selectedPort.port_type === 'remote' || isRemotePortId(selectedPort.id) ? 'remote' : 'real'),
          status: (selectedPort.remote_status === 'connected' || isConnected ? 'connected' : 'disconnected'),
          isHidden: false,
          remoteRole: normalizeRemoteRole(selectedPort.remote_role) as RemoteRole | undefined,
          remoteAllowLoan: selectedPort.remote_allow_loan,
          loan: selectedPort.loan,
          toolRunning: selectedPort.tool_running,
          pluginToolRunning: selectedPort.plugin_tool_running,
        }
      : {
          id: effectivePortId,
          name: effectivePortId,
          type: isRemotePortId(effectivePortId) ? 'remote' : 'real',
          status: isConnected ? 'connected' : 'disconnected',
          isHidden: false,
        }
    : null;
  const caps = getPortCapabilities(effectivePortModel);
  const canSend = effectivePortId != null && caps.canWrite && !caps.isLoaned;

  /** Each intent carries an explicit target; a text sequence freezes it at start. */
  const emitSendIntent = useCallback(
    (content: string, isHex: boolean, lineEnding: LineEnding, portId = effectivePortId) => {
      if (!portId) return Promise.reject(new Error('No serial target selected'));
      return emitWithAck({ content, isHex, lineEnding, portId }).then(result => {
        if (!result.ok) {
          const msg = result.error && result.error !== 'quickSend.sendFailed'
            ? result.error
            : t('quickSend.sendFailed');
          throw new Error(msg);
        }
      });
    },
    [effectivePortId, emitWithAck, t],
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
      void emitWithAck({ kind: 'savedCommand', setId: selectedSet.id, command: cmd, portId: effectivePortId }).then(result => {
        if (!result.ok) return;
        flashRow(cmd.id);
        const label = commandDisplayLabel(cmd);
        setLastSent((prev) => prev && prev.id === cmd.id ? { id: cmd.id, label, count: prev.count + 1 } : { id: cmd.id, label, count: 1 });
      });
    },
    [effectivePortId, selectedSet, editor.ready, editor.saving, editor.pending, editor.dirtyIds, flashRow, emitWithAck],
  );

  const pluginSelected = selectedQuickSendView !== null;
  const pluginEffective = pluginSelected && quickSendViewState.status !== 'unavailable';
  const pluginFallback = pluginSelected && quickSendViewState.status === 'unavailable';
  const showProviderSwitcher = quickSendProviders.length > 0 || pluginSelected;
  const selectedProviderKey = selectedQuickSendView
    ? `${selectedQuickSendView.pluginId}/${selectedQuickSendView.viewId}`
    : '';
  const hasSelectedProviderOption = selectedQuickSendView !== null && quickSendProviders.some(
    (p) => p.pluginId === selectedQuickSendView.pluginId && p.viewId === selectedQuickSendView.viewId,
  );
  const canRetryPluginView = isRetriablePluginViewFailure(quickSendViewState.code);

  return (
    <div className="quicksend-panel">
      {/* 紧凑顶栏：可选插件提供方切换 + 模式切换 + 目标串口与实时状态 */}
      <div className="quicksend-header quicksend-params">
        {showProviderSwitcher && (
          <div className="quicksend-provider-row">
            <select
              className="select quicksend-provider-select"
              value={selectedProviderKey}
              aria-label={t('quickSend.providerLabel')}
              title={t('quickSend.providerLabel')}
              onChange={(e) => {
                const nextKey = e.target.value;
                if (!nextKey) {
                  selectQuickSendView(null);
                  return;
                }
                const match = quickSendProviders.find((p) => `${p.pluginId}/${p.viewId}` === nextKey);
                if (match) {
                  selectQuickSendView({
                    pluginId: match.pluginId,
                    installGeneration: match.installGeneration,
                    viewId: match.viewId,
                  });
                }
              }}
            >
              <option value="">{t('quickSend.providerBuiltin')}</option>
              {selectedQuickSendView && !hasSelectedProviderOption && (
                <option value={selectedProviderKey}>{selectedProviderKey}</option>
              )}
              {quickSendProviders.map((p) => {
                const key = `${p.pluginId}/${p.viewId}`;
                return (
                  <option key={key} value={key}>
                    {`${p.label} (${p.pluginName})`}
                  </option>
                );
              })}
            </select>
          </div>
        )}

        {!pluginEffective && (
          <>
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
                      {formatPortDisplayLabel(p, p.id)}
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
          </>
        )}
      </div>

      {pluginFallback && (
        <div className="quicksend-provider-alert" role="alert">
          <span className="quicksend-provider-alert-text" title={quickSendViewState.error ?? ''}>
            <AlertTriangle size={13} aria-hidden="true" />
            <span>
              {quickSendViewState.code
                ? t(`pluginViews.failure.${quickSendViewState.code}`)
                : t('quickSend.providerFallback')}
            </span>
          </span>
          <div className="quicksend-provider-alert-actions">
            <button
              type="button"
              className="quicksend-chip-btn"
              onClick={openPluginSettings}
            >
              {t('pluginViews.openSettings')}
            </button>
            {canRetryPluginView && (
              <button
                type="button"
                className="quicksend-chip-btn"
                onClick={retryQuickSendView}
              >
                {t('pluginViews.retry')}
              </button>
            )}
            <button
              type="button"
              className="quicksend-chip-btn"
              onClick={() => selectQuickSendView(null)}
            >
              {t('quickSend.providerSwitchBuiltin')}
            </button>
          </div>
        </div>
      )}

      {pluginEffective && (
        <QuickSendPluginHost
          status={quickSendViewState.status}
          instanceId={quickSendViewState.instanceId}
          reportRect={reportQuickSendViewRect}
        />
      )}

      <div style={{ display: !pluginEffective && mode === 'list' ? 'contents' : 'none' }}>
        <QuickSendList
          active={!pluginEffective && mode === 'list'}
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
          canControl={caps.canControl && !caps.isLoaned}
          onReplaceSets={editor.replaceSets}
          onSave={editor.save}
          onDiscard={editor.discard}
          onOverwriteHost={editor.overwriteHost}
          onReloadHost={editor.reloadHost}
        />
      </div>

      {/* Keep QuickSendText mounted so switching tabs does not silently abort a running text sequence. */}
      <div style={{ display: !pluginEffective && mode === 'text' ? 'contents' : 'none' }}>
        <QuickSendText
          text={text}
          onTextChange={setText}
          config={config}
          canSend={canSend}
          targetPortId={effectivePortId}
          onSendLine={emitSendIntent}
        />
      </div>

      {!pluginEffective && (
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
              {!canSend && caps.isLoaned && <span className="quicksend-target-meta">{t('operationPanel.loanedHint')}</span>}
              {!canSend && caps.isRemote && !caps.canWrite && <span className="quicksend-target-meta">{t('operationPanel.remoteObserveHint')}</span>}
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
      )}
    </div>
  );
};

export default QuickSendPanel;
