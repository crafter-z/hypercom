// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProtocolTemplate } from '../../types';
import type {
  PopoutTerminalPortMetaPayload,
  PopoutTerminalRevealPayload,
  PopoutTerminalSnapshotPayload,
  PopoutTerminalTxPayload,
  PopoutTimelineSyncPayload,
  PopoutTimelineTargetPayload,
} from '../../services/tauri';
import TerminalPopout from './TerminalPopout';
import { popoutEventService, storageService } from '../../services/tauri';
import { useAppStore } from '../../stores/useAppStore';
import { useRuleStore } from '../../stores/useRuleStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { resetStoresForTests } from '../../stores/resetStores';
import { getViewportManager, releaseViewportManager } from '../../utils/terminal/viewportManager';
import { timelineCoordinator } from '../../utils/timeline';

const eventListeners = vi.hoisted(() => new Map<string, (e: { payload: unknown }) => void>());
const popoutHandlers = vi.hoisted(() => ({
  snapshot: null as ((p: PopoutTerminalSnapshotPayload) => void) | null,
  reveal: null as ((p: PopoutTerminalRevealPayload) => void) | null,
  timelineSync: null as ((p: PopoutTimelineSyncPayload) => void) | null,
  timelineTarget: null as ((p: PopoutTimelineTargetPayload) => void) | null,
  portMeta: null as ((p: PopoutTerminalPortMetaPayload) => void) | null,
  tx: null as ((p: PopoutTerminalTxPayload) => void) | null,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ setTitle: vi.fn(async () => {}) }),
}));

vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async (eventName: string, cb: (e: { payload: unknown }) => void) => {
    eventListeners.set(eventName, cb);
    return () => { eventListeners.delete(eventName); };
  }),
}));

vi.mock('../../hooks', () => ({
  useSerialConnection: () => ({ toggleConnection: vi.fn() }),
}));

vi.mock('../../services/tauri', () => ({
  eventService: {
    onSerialData: vi.fn(async () => () => {}),
    onSerialStatus: vi.fn(async () => () => {}),
    onSerialExternalTx: vi.fn(async () => () => {}),
    onSerialNote: vi.fn(async () => () => {}),
    onConfigUpdated: vi.fn(async () => () => {}),
  },
  storageService: {
    loadHighlightSets: vi.fn(async () => []),
    loadProtocolTemplates: vi.fn(async () => []),
  },
  controlService: {
    reclaimPortLoan: vi.fn(async () => ({})),
  },
  serialService: {
    insertSerialNote: vi.fn(async () => {}),
  },
  popoutEventService: {
    onTerminalSnapshot: vi.fn(async (cb) => { popoutHandlers.snapshot = cb; return () => { popoutHandlers.snapshot = null; }; }),
    emitTerminalRequestSnapshot: vi.fn(async () => {}),
    onTerminalTx: vi.fn(async (cb) => { popoutHandlers.tx = cb; return () => { popoutHandlers.tx = null; }; }),
    onTerminalPortMeta: vi.fn(async (cb) => { popoutHandlers.portMeta = cb; return () => { popoutHandlers.portMeta = null; }; }),
    emitTerminalPortMeta: vi.fn(async () => {}),
    onTerminalReveal: vi.fn(async (cb) => { popoutHandlers.reveal = cb; return () => { popoutHandlers.reveal = null; }; }),
    onTimelineSync: vi.fn(async (cb) => { popoutHandlers.timelineSync = cb; return () => { popoutHandlers.timelineSync = null; }; }),
    onTimelineTarget: vi.fn(async (cb) => { popoutHandlers.timelineTarget = cb; return () => { popoutHandlers.timelineTarget = null; }; }),
    emitTimelineFromPopout: vi.fn(async () => {}),
  },
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tpl: ProtocolTemplate = {
  id: 'proto-1',
  name: 'FrameProto',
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

let container: HTMLDivElement;
let root: Root;
let frames: Map<number, FrameRequestCallback>;
let frameId = 0;

async function flushFrames(rounds = 3) {
  await act(async () => {
    for (let i = 0; i < rounds; i++) {
      for (const cb of [...frames.values()]) cb(0);
      frames.clear();
      await Promise.resolve();
    }
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  eventListeners.clear();
  resetStoresForTests();
  releaseViewportManager('COM1');
  frames = new Map();
  frameId = 0;
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.set(++frameId, cb); return frameId; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  for (const g of timelineCoordinator.getSnapshot().groups) timelineCoordinator.deleteGroup(g.id);
  releaseViewportManager('COM1');
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('TerminalPopout parity', () => {
  it('loads protocol templates, applies snapshot portMeta & tabId, renders TimelineButton, and reloads on config:changed', async () => {
    vi.mocked(storageService.loadProtocolTemplates).mockResolvedValueOnce([tpl]);
    await act(async () => {
      root.render(createElement(TerminalPopout, { portId: 'COM1' }));
    });
    await flushFrames();

    expect(storageService.loadProtocolTemplates).toHaveBeenCalledTimes(1);
    expect(useRuleStore.getState().protocolTemplates).toEqual([tpl]);
    expect(container.querySelector('.popout-capability-hint')).toBeNull();
    expect(container.querySelector('button.timeline-entry')).not.toBeNull();

    // Deliver snapshot with real tabId and disconnected port status + protocolTemplateId
    await act(async () => {
      popoutHandlers.snapshot!({
        portId: 'COM1',
        tabId: 'real-tab-1',
        portMeta: {
          portId: 'COM1',
          portStatus: 'disconnected',
          protocolTemplateId: 'proto-1',
          tabId: 'real-tab-1',
        },
        terminal: {
          scrollLocked: true,
          showTimestamp: true,
          displayFormat: 'string',
          encoding: 'UTF-8',
          hideAsciiNoise: false,
          wordWrap: false,
          connectedAt: null,
          lines: [
            { timestamp: 1000, direction: 'RX', content: 'first', rawData: Array.from(new TextEncoder().encode('first')) as unknown as Uint8Array, isHex: false },
            { timestamp: 2000, direction: 'TX', content: 'second', rawData: Array.from(new TextEncoder().encode('second')) as unknown as Uint8Array, isHex: false },
          ],
        },
      });
    });
    await flushFrames();

    expect(container.querySelector('.popout-status-banner.is-disconnected')).not.toBeNull();
    expect(useAppStore.getState().ports.find((p) => p.id === 'COM1')).toMatchObject({
      status: 'disconnected',
      protocolTemplateId: 'proto-1',
    });
    expect(timelineCoordinator.participantForSlot('real-tab-1')?.sourceId).toBe('serial:COM1');

    // config:changed reloads rules
    vi.mocked(storageService.loadProtocolTemplates).mockResolvedValueOnce([{ ...tpl, name: 'UpdatedProto' }]);
    await act(async () => {
      eventListeners.get('config:changed')?.({ payload: {} });
      await Promise.resolve();
    });
    expect(useRuleStore.getState().protocolTemplates[0].name).toBe('UpdatedProto');
  });

  it('reveals and highlights a matching line on popout:terminal:reveal', async () => {
    await act(async () => {
      root.render(createElement(TerminalPopout, { portId: 'COM1' }));
    });
    await flushFrames();

    await act(async () => {
      popoutHandlers.snapshot!({
        portId: 'COM1',
        tabId: 'tab-1',
        terminal: {
          scrollLocked: true,
          showTimestamp: true,
          displayFormat: 'string',
          encoding: 'UTF-8',
          hideAsciiNoise: false,
          wordWrap: false,
          connectedAt: null,
          lines: [
            { timestamp: 100, direction: 'RX', content: 'alpha', rawData: Array.from(new TextEncoder().encode('alpha')) as unknown as Uint8Array, isHex: false },
            { timestamp: 250, direction: 'RX', content: 'needle match', rawData: Array.from(new TextEncoder().encode('needle match')) as unknown as Uint8Array, isHex: false },
          ],
        },
      });
    });
    await flushFrames();

    const vm = getViewportManager('COM1');
    const revealSpy = vi.spyOn(vm, 'revealSearchHit');

    await act(async () => {
      popoutHandlers.reveal!({
        portId: 'COM1',
        timestamp: 250,
        startSeq: 99, // main-window seq differs from popout seq; timestamp resolves it
        direction: 'RX',
        spans: [{ seq: 99, start: 0, end: 6 }],
        displayFormat: 'hex',
      });
    });
    await flushFrames();

    expect(useTerminalStore.getState().terminals['COM1']?.displayFormat).toBe('hex');
    expect(useTerminalStore.getState().terminals['COM1']?.scrollLocked).toBe(false);
    expect(revealSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        timestamp: 250,
        direction: 'RX',
        spans: [{ seq: expect.any(Number), start: 0, end: 6 }],
      }),
    );
  });

  it('bridges timeline sync/target without echo loops and forwards local popout seeks to main', async () => {
    await act(async () => {
      root.render(createElement(TerminalPopout, { portId: 'COM1' }));
    });
    await flushFrames();

    await act(async () => {
      popoutHandlers.snapshot!({
        portId: 'COM1',
        tabId: 'tab-1',
        terminal: {
          scrollLocked: false,
          showTimestamp: true,
          displayFormat: 'string',
          encoding: 'UTF-8',
          hideAsciiNoise: false,
          wordWrap: false,
          connectedAt: null,
          lines: [
            { timestamp: 100, direction: 'RX', content: 'r1', rawData: Array.from(new TextEncoder().encode('r1')) as unknown as Uint8Array, isHex: false },
            { timestamp: 500, direction: 'RX', content: 'r2', rawData: Array.from(new TextEncoder().encode('r2')) as unknown as Uint8Array, isHex: false },
          ],
        },
      });
    });
    await flushFrames();

    await act(async () => {
      popoutHandlers.timelineSync!({
        groups: [{
          id: 'g1',
          name: 'G1',
          color: '#60a5fa',
          memberSlots: ['tab-1', 'tab-2'],
          mappings: [],
          dragSyncPolicy: 'continuous',
          mode: 'browse',
          committedAnchor: { timeMs: 100 },
          previewAnchor: null,
        }],
        tabs: [
          { id: 'tab-1', title: 'COM1', kind: 'serial', portId: 'COM1', sourceKind: 'live' },
          { id: 'tab-2', title: 'COM2', kind: 'serial', portId: 'COM2', sourceKind: 'live' },
        ],
        fromCrossWindow: true,
      });
    });
    await flushFrames();

    expect(timelineCoordinator.groupForSlot('tab-1')?.id).toBe('g1');
    // Applying sync from main must NOT echo back to main
    expect(popoutEventService.emitTimelineFromPopout).not.toHaveBeenCalled();

    // Incoming target from main updates local coordinator without bouncing back
    await act(async () => {
      popoutHandlers.timelineTarget!({ groupId: 'g1', timestamp: 500, phase: 'commit', mode: 'browse', fromCrossWindow: true });
    });
    await flushFrames();
    expect(timelineCoordinator.groupForSlot('tab-1')?.committedAnchor?.timeMs).toBe(500);
    expect(popoutEventService.emitTimelineFromPopout).not.toHaveBeenCalled();

    // Local popout navigation forwards to main via popout:timeline:from-popout
    await act(async () => {
      const p = timelineCoordinator.participantForSlot('tab-1')!;
      const token = timelineCoordinator.beginNavigation(p.participantId)!;
      timelineCoordinator.endNavigation(token, { timeMs: 100 });
    });
    expect(popoutEventService.emitTimelineFromPopout).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'target',
        groupId: 'g1',
        portId: 'COM1',
        slotId: 'tab-1',
        timestamp: 100,
        phase: 'commit',
        fromCrossWindow: true,
      }),
    );
  });
});
