// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emit } from '@tauri-apps/api/event';
import { usePopoutBridge } from './usePopoutBridge';
import { sendToPort } from './useSerialSend';
import { useAppStore } from '../stores/useAppStore';
import { useRuleStore } from '../stores/useRuleStore';
import { useTerminalStore } from '../stores/useTerminalStore';
import { resetStoresForTests } from '../stores/resetStores';
import { popoutEventService, serialService } from '../services/tauri';
import type {
  PopoutTerminalPortMetaPayload,
  PopoutTimelineFromPopoutPayload,
} from '../services/tauri';
import { timelineCoordinator, HOST_CLOCK_ID } from '../utils/timeline';
import { getViewportManager, releaseViewportManager } from '../utils/terminal/viewportManager';
import type { ProtocolTemplate } from '../types';

vi.mock('@tauri-apps/api/webviewWindow', () => ({ WebviewWindow: { getByLabel: vi.fn(async () => null) } }));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn(async () => {}), listen: vi.fn(async () => () => {}) }));

const bridgeHandlers = vi.hoisted(() => ({
  requestSnapshot: null as ((p: { portId: string }) => void) | null,
  portMeta: null as ((p: PopoutTerminalPortMetaPayload) => void) | null,
  timelineFromPopout: null as ((p: PopoutTimelineFromPopoutPayload) => void) | null,
}));

vi.mock('../services/tauri', () => ({
  serialService: { sendSerialData: vi.fn(async () => 4) },
  gitBashSimService: { resizeGitBashSim: vi.fn(async () => {}) },
  popoutService: { terminalClosed: vi.fn(() => true) },
  popoutEventService: {
    onSendCommand: vi.fn(async () => () => {}),
    onOpenConfig: vi.fn(async () => () => {}),
    onCommandEditorRequest: vi.fn(async () => () => {}),
    onCommandEditorClientState: vi.fn(async () => () => {}),
    onRequestSync: vi.fn(async () => () => {}),
    onTerminalRequestSnapshot: vi.fn(async (cb) => { bridgeHandlers.requestSnapshot = cb; return () => { bridgeHandlers.requestSnapshot = null; }; }),
    onTerminalClosed: vi.fn(async () => () => {}),
    onTerminalPortMeta: vi.fn(async (cb) => { bridgeHandlers.portMeta = cb; return () => { bridgeHandlers.portMeta = null; }; }),
    onTimelineFromPopout: vi.fn(async (cb) => { bridgeHandlers.timelineFromPopout = cb; return () => { bridgeHandlers.timelineFromPopout = null; }; }),
    emitActiveTabChanged: vi.fn(async () => {}),
    emitCommandSetsChanged: vi.fn(async () => {}),
    emitCommandEditorSnapshot: vi.fn(async () => {}),
    emitCommandEditorResult: vi.fn(async () => {}),
    emitPortStatusesSync: vi.fn(async () => {}),
    emitTerminalSnapshot: vi.fn(async () => {}),
    emitTerminalPortMeta: vi.fn(async () => {}),
    emitTimelineSync: vi.fn(async () => {}),
    emitTimelineTarget: vi.fn(async () => {}),
    emitSendCommandResult: vi.fn(async () => {}),
    requestCommandEditorClientLeave: vi.fn(),
  },
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tpl: ProtocolTemplate = {
  id: 'proto-1',
  name: 'P1',
  isEnabled: true,
  headerBytes: 'AA 55',
  lengthFieldOffset: 2,
  lengthFieldSize: 1,
  lengthEndian: 'little',
  lengthAdjust: 0,
  checksumAlgorithm: 'none',
  checksumOffset: 0,
  footerBytes: '',
  colorHeader: '#111',
  colorLength: '#222',
  colorPayload: '#333',
  colorChecksum: '#444',
  colorFooter: '#555',
};

let root: Root;
let tab1: string;
let tab2: string;

function Probe() {
  usePopoutBridge();
  return null;
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetStoresForTests();
  releaseViewportManager('COM1');
  getViewportManager('COM1');
  useTerminalStore.getState().ensureTerminal('COM1');
  useAppStore.setState({
    ports: [
      { id: 'COM1', name: 'COM1', status: 'connected', type: 'real', isHidden: false, protocolTemplateId: 'proto-1', connectionGeneration: 1 },
      { id: 'COM2', name: 'COM2', status: 'connected', type: 'real', isHidden: false, connectionGeneration: 1 },
    ],
  });
  useRuleStore.getState().setProtocolTemplates([tpl]);
  tab1 = useAppStore.getState().openTab('COM1');
  tab2 = useAppStore.getState().openTab('COM2');
  useAppStore.getState().setTabPoppedOut(tab1, true);
  root = createRoot(document.createElement('div'));
  await act(async () => { root.render(createElement(Probe)); });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  for (const g of timelineCoordinator.getSnapshot().groups) timelineCoordinator.deleteGroup(g.id);
  releaseViewportManager('COM1');
  vi.restoreAllMocks();
});

describe('usePopoutBridge TerminalPopout parity', () => {
  it('includes tabId and portMeta in snapshot and syncs port/protocol changes via popout:terminal:port-meta', async () => {
    await act(async () => {
      bridgeHandlers.requestSnapshot!({ portId: 'COM1' });
    });

    expect(popoutEventService.emitTerminalSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        portId: 'COM1',
        tabId: tab1,
        portMeta: expect.objectContaining({
          portId: 'COM1',
          portStatus: 'connected',
          protocolTemplateId: 'proto-1',
          protocolTemplates: [tpl],
          tabId: tab1,
        }),
      }),
    );
    expect(popoutEventService.emitTimelineSync).toHaveBeenCalled();

    // Port protocol & status updates emit popout:terminal:port-meta
    vi.mocked(popoutEventService.emitTerminalPortMeta).mockClear();
    await act(async () => {
      useAppStore.getState().updatePort('COM1', { status: 'error', protocolTemplateId: undefined });
    });
    expect(popoutEventService.emitTerminalPortMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        portId: 'COM1',
        portStatus: 'error',
        protocolTemplateId: undefined,
      }),
    );

    // Protocol template rule list updates emit popout:terminal:port-meta
    vi.mocked(popoutEventService.emitTerminalPortMeta).mockClear();
    await act(async () => {
      useRuleStore.getState().updateProtocolTemplate('proto-1', { name: 'P1-edited' });
    });
    expect(popoutEventService.emitTerminalPortMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        portId: 'COM1',
        protocolTemplates: [expect.objectContaining({ id: 'proto-1', name: 'P1-edited' })],
      }),
    );

    // Incoming protocol selection from popout updates main store
    await act(async () => {
      bridgeHandlers.portMeta!({ portId: 'COM1', protocolTemplateId: 'proto-1', fromPopout: true });
    });
    expect(useAppStore.getState().ports.find((p) => p.id === 'COM1')?.protocolTemplateId).toBe('proto-1');
  });

  it('sendToPort emits popout:terminal:tx only for popped-out ports', async () => {
    await sendToPort('COM1', 'PING', false, 'None');
    expect(emit).toHaveBeenCalledWith(
      'popout:terminal:tx',
      expect.objectContaining({
        portId: 'COM1',
        content: 'PING',
        isHex: false,
        rawData: Array.from(new TextEncoder().encode('PING')),
      }),
    );

    vi.mocked(emit).mockClear();
    await sendToPort('COM2', 'PING', false, 'None');
    expect(emit).not.toHaveBeenCalledWith('popout:terminal:tx', expect.anything());
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(2);
  });

  it('registers proxy timeline participant, emits target to popouts, and applies from-popout without echo loop', async () => {
    // Popped-out tab1 should already have a proxy participant in main coordinator
    expect(timelineCoordinator.participantForSlot(tab1)?.sourceId).toBe('serial:COM1');

    const seekMain = vi.fn(() => ({ status: 'exact' as const, actualTimeMs: 400 }));
    const mainHandle = timelineCoordinator.registerParticipant({
      participantId: 'main-tab2',
      slotId: tab2,
      sourceId: 'serial:COM2',
      sourceKind: 'live',
      generation: 1,
      sourceGeneration: 1,
      clockId: HOST_CLOCK_ID,
      capabilities: { preview: 'bounded', canDrive: true },
      readAnchor: () => ({ timeMs: 100 }),
      seek: seekMain,
    });

    let groupId = '';
    await act(async () => {
      groupId = timelineCoordinator.createGroup({ name: 'SyncGroup', memberSlots: [tab1, tab2], anchor: { timeMs: 100 } });
    });
    expect(popoutEventService.emitTimelineSync).toHaveBeenCalled();

    // Main-window seek emits popout:timeline:target
    vi.mocked(popoutEventService.emitTimelineTarget).mockClear();
    await act(async () => {
      timelineCoordinator.seek(groupId, 250, 'preview');
    });
    expect(popoutEventService.emitTimelineTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId,
        timestamp: 250,
        phase: 'preview',
        fromCrossWindow: true,
      }),
    );

    // Popout seek applies to main coordinator without bouncing back popout:timeline:target
    vi.mocked(popoutEventService.emitTimelineTarget).mockClear();
    await act(async () => {
      bridgeHandlers.timelineFromPopout!({
        kind: 'target',
        groupId,
        portId: 'COM1',
        slotId: tab1,
        timestamp: 400,
        phase: 'commit',
        fromCrossWindow: true,
      });
    });
    expect(timelineCoordinator.getSnapshot().groups.find((g) => g.id === groupId)?.committedAnchor?.timeMs).toBe(400);
    expect(popoutEventService.emitTimelineTarget).not.toHaveBeenCalled();

    mainHandle.dispose();
  });
});
