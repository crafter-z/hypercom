import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../stores/useAppStore';
import { useOperationStore } from '../stores/useOperationStore';
import { useRuleStore } from '../stores/useRuleStore';
import { executeHostUiAction } from './hostUiBridge';
import {
  applyRemoteConfigSnapshot,
  markOrdinaryConfigSaved,
  resetOrdinaryConfigBaselineForTests,
} from '../hooks/useConfigPersistence';

vi.mock('../utils/uiScale', () => ({
  applyUiScale: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../utils/diagLog', () => ({
  setDiagLogForwardEnabled: vi.fn(),
}));

describe('hostUiBridge & applyRemoteConfigSnapshot', () => {
  beforeEach(() => {
    resetOrdinaryConfigBaselineForTests();
    useAppStore.getState().resetConfig();
    useAppStore.setState({
      ports: [
        {
          id: 'COM3',
          name: 'COM3',
          type: 'real',
          isHidden: false,
          status: 'connected',
          baudRate: 115200,
          dataBits: 8,
          parity: 'None',
          stopBits: 'One',
          handshake: 'None',
        },
      ],
      groups: [],
      tabs: [],
      paneTree: { id: 'main', type: 'leaf', tabIds: [], size: 1 },
      activeTabId: null,
      focusedPaneId: 'main',
    });
    useOperationStore.setState({ cyclicLoops: {} });
    useRuleStore.setState({
      sendCommandSets: [
        {
          id: 'set-1',
          name: 'AT Probe',
          isLoop: true,
          loopDelay: 500,
          repeatCount: 0,
          commands: [
            {
              id: 'cmd-1',
              name: 'AT',
              order: 0,
              delay: 0,
              type: 'string',
              content: 'AT',
              appendLineEnding: '\\r\\n',
            },
          ],
        },
      ],
      activeSendCommandSetId: null,
      highlightRuleSets: [],
      protocolTemplates: [],
      triggerRules: [],
      portToolConfigs: [],
    });
  });

  it('focuses/opens tabs, starts/stops command sets, and inspects workspace state', () => {
    const focused = executeHostUiAction('focus_port_tab', {
      portId: 'COM3',
      openIfMissing: true,
    }) as { tabId: string; portId: string; opened: boolean; activePortId: string };
    expect(focused.opened).toBe(true);
    expect(focused.activePortId).toBe('COM3');

    const started = executeHostUiAction('start_command_set', {
      setId: 'set-1',
    }) as { started: boolean; portId: string };
    expect(started.started).toBe(true);
    expect(started.portId).toBe('COM3');
    expect(useOperationStore.getState().cyclicLoops.COM3).toBe(true);

    const state = executeHostUiAction('get_workspace_state', null) as {
      activePortId: string;
      cyclicLoops: string[];
      tabs: Array<{ portId?: string }>;
    };
    expect(state.activePortId).toBe('COM3');
    expect(state.cyclicLoops).toEqual(['COM3']);
    expect(state.tabs).toHaveLength(1);

    const stopped = executeHostUiAction('stop_cyclic_send', { portId: 'COM3' }) as {
      stopped: boolean;
    };
    expect(stopped.stopped).toBe(true);
    expect(useOperationStore.getState().cyclicLoops.COM3).toBeUndefined();
  });

  it('applies remote config:updated snapshots while preserving unsaved ordinary drafts', async () => {
    const initial = { ...useAppStore.getState().config, revision: 1, language: 'zh-CN' as const, terminalFontSize: 14 };
    useAppStore.getState().setConfig(initial);
    markOrdinaryConfigSaved(initial);

    // User has an unsaved local draft on terminalFontSize only
    useAppStore.getState().setConfig({ terminalFontSize: 20 });

    await applyRemoteConfigSnapshot({
      ...initial,
      revision: 2,
      language: 'en-US',
      terminalFontSize: 14,
      triggerRules: [
        {
          id: 't1',
          name: 'Auto OK',
          pattern: 'PING',
          isRegex: false,
          matchType: 'contains',
          actionType: 'respond',
          actionContent: 'PONG',
          actionIsHex: false,
          isEnabled: true,
        },
      ],
      portMeta: [{ portId: 'COM3', alias: 'SensorBoard', isHidden: false, mode: 'tty' }],
    });

    const next = useAppStore.getState();
    expect(next.config.revision).toBe(2);
    expect(next.config.language).toBe('en-US');
    expect(next.config.terminalFontSize).toBe(20); // local unsaved draft preserved
    expect(useRuleStore.getState().triggerRules).toHaveLength(1);
    expect(next.ports[0].alias).toBe('SensorBoard');
    expect(next.ports[0].mode).toBe('tty');
  });
});
