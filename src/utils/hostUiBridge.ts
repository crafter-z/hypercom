/**
 * hostUiBridge — Handles workspace, tab focus, and command-set/cyclic-send
 * control requests routed from Rust `ControlHub` to the live main window.
 */
import {
  controlService,
  eventService,
  type ControlHostUiRequestEvent,
} from '../services/tauri';
import {
  findSerialTabByPortId,
  getActivePortId,
  useAppStore,
} from '../stores/useAppStore';
import { useOperationStore } from '../stores/useOperationStore';
import { useRuleStore } from '../stores/useRuleStore';
import { validateCommandSetSteps } from './commandSteps';
import { getFlowStatus, isFlowRunning, isSerialTaskRunning } from './flowRuntime';
import { getPortCapabilities } from './portCapabilities';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function executeHostUiAction(action: string, payload: unknown): unknown {
  const args = isRecord(payload) ? payload : {};
  switch (action) {
    case 'get_workspace_state': {
      const app = useAppStore.getState();
      const op = useOperationStore.getState();
      const rules = useRuleStore.getState();
      return {
        activeTabId: app.activeTabId,
        activePortId: getActivePortId(app),
        focusedPaneId: app.focusedPaneId,
        activeSendCommandSetId: rules.activeSendCommandSetId,
        cyclicLoops: Object.entries(op.cyclicLoops)
          .filter(([, running]) => running)
          .map(([portId]) => portId),
        tabs: app.tabs.map((tab) => ({
          id: tab.id,
          kind: tab.kind,
          title: tab.title,
          splitPaneId: tab.splitPaneId,
          isPinned: tab.isPinned,
          ...(tab.kind === 'serial'
            ? { portId: tab.portId }
            : tab.kind === 'plugin'
              ? { pluginId: tab.pluginId, viewId: tab.viewId, boundPortId: tab.boundPortId }
              : { sessionId: tab.sessionId, trackId: tab.trackId }),
        })),
        ports: app.ports.map((port) => ({
          id: port.id,
          name: port.name,
          alias: port.alias ?? null,
          status: port.status,
          mode: port.mode ?? 'trx',
          isHidden: port.isHidden ?? false,
          groupId: port.groupId ?? null,
          loan: port.loan ?? null,
        })),
      };
    }

    case 'focus_port_tab': {
      const portId = typeof args.portId === 'string' ? args.portId.trim() : '';
      if (!portId) {
        throw new Error('portId is required');
      }
      const openIfMissing = args.openIfMissing === true;
      const app = useAppStore.getState();
      const existing = findSerialTabByPortId(app, portId);
      if (existing) {
        app.setActiveTab(existing.id);
        return {
          tabId: existing.id,
          portId,
          opened: false,
          activePortId: getActivePortId(useAppStore.getState()),
        };
      }
      if (!openIfMissing) {
        throw new Error(`No open serial tab for '${portId}' (pass openIfMissing=true to open it)`);
      }
      const tabId = app.openTab(portId);
      return {
        tabId,
        portId,
        opened: true,
        activePortId: getActivePortId(useAppStore.getState()),
      };
    }

    case 'start_command_set': {
      const setId = typeof args.setId === 'string' ? args.setId.trim() : '';
      if (!setId) {
        throw new Error('setId is required');
      }
      const app = useAppStore.getState();
      const requestedPort = typeof args.portId === 'string' ? args.portId.trim() : '';
      const targetPortId = requestedPort || getActivePortId(app) || '';
      if (!targetPortId) {
        throw new Error('No target portId provided and no active serial tab is focused');
      }
      const port = app.ports.find((p) => p.id === targetPortId);
      if (!port) {
        throw new Error(`Port '${targetPortId}' not found`);
      }
      const caps = getPortCapabilities(port);
      if (!caps.canWrite) {
        throw new Error(`Port '${targetPortId}' is not writable right now`);
      }
      if (port.status !== 'connected') {
        throw new Error(`Port '${targetPortId}' is not connected`);
      }
      if (
        isFlowRunning(targetPortId) ||
        isSerialTaskRunning(targetPortId) ||
        getFlowStatus(targetPortId)?.phase === 'starting' ||
        useOperationStore.getState().cyclicLoops[targetPortId]
      ) {
        throw new Error(`Port '${targetPortId}' already has an active flow or cyclic loop`);
      }
      const rules = useRuleStore.getState();
      const cmdSet = rules.sendCommandSets.find((s) => s.id === setId);
      if (!cmdSet) {
        throw new Error(`Command set '${setId}' not found`);
      }
      if (cmdSet.commands.length === 0) {
        throw new Error(`Command set '${setId}' has no commands`);
      }
      const validationError = validateCommandSetSteps(cmdSet);
      if (validationError) {
        throw new Error(`Command set '${setId}' is invalid: ${validationError}`);
      }
      rules.setActiveSendCommandSetId(cmdSet.id);
      useOperationStore.getState().setCyclicLoop(targetPortId, true);
      return {
        started: true,
        setId: cmdSet.id,
        name: cmdSet.name,
        portId: targetPortId,
        isLoop: cmdSet.isLoop,
        repeatCount: cmdSet.repeatCount,
      };
    }

    case 'stop_cyclic_send': {
      const app = useAppStore.getState();
      const requestedPort = typeof args.portId === 'string' ? args.portId.trim() : '';
      const targetPortId = requestedPort || getActivePortId(app) || '';
      if (!targetPortId) {
        throw new Error('No target portId provided and no active serial tab is focused');
      }
      const wasRunning = !!useOperationStore.getState().cyclicLoops[targetPortId];
      useOperationStore.getState().setCyclicLoop(targetPortId, false);
      return {
        portId: targetPortId,
        stopped: wasRunning,
      };
    }

    default:
      throw new Error(`Unsupported host UI action: ${action}`);
  }
}

export function startHostUiBridge(): () => void {
  let disposed = false;
  let unlisten: (() => void) | undefined;

  if (typeof eventService.onControlHostUiRequest === 'function') {
    void eventService
      .onControlHostUiRequest((event: ControlHostUiRequestEvent) => {
        if (disposed) return;
        try {
          const result = executeHostUiAction(event.action, event.payload);
          void controlService
            .controlHostUiReply({
              requestId: event.requestId,
              ok: true,
              result,
            })
            .catch(() => {});
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          void controlService
            .controlHostUiReply({
              requestId: event.requestId,
              ok: false,
              error: message,
            })
            .catch(() => {});
        }
      })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch((err) => console.debug('[hostUiBridge] listen failed:', err));
  }

  return () => {
    disposed = true;
    unlisten?.();
  };
}
