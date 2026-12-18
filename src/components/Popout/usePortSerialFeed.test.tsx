// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProtocolTemplate, TerminalLine } from '../../types';
import type {
  PopoutTerminalPortMetaPayload,
  PopoutTerminalTxPayload,
  SerialDataEvent,
  SerialExternalTxEvent,
  SerialNoteEvent,
  SerialStatusEvent,
} from '../../services/tauri';
import { eventService, popoutEventService } from '../../services/tauri';
import { usePortSerialFeed } from './usePortSerialFeed';
import { useAppStore } from '../../stores/useAppStore';
import { useRuleStore } from '../../stores/useRuleStore';
import { resetStoresForTests } from '../../stores/resetStores';
import { getRxPipeline, type RxPipeline, type RxPipelineOptions } from '../../utils/rxPipeline';
import { appendTerminalLines, getViewportManager, releaseViewportManager, snapshotTerminalLines } from '../../utils/terminal/viewportManager';

const handlers = vi.hoisted(() => ({
  data: null as ((e: SerialDataEvent) => void) | null,
  status: null as ((e: SerialStatusEvent) => void) | null,
  externalTx: null as ((e: SerialExternalTxEvent) => void) | null,
  note: null as ((e: SerialNoteEvent) => void) | null,
  tx: null as ((e: PopoutTerminalTxPayload) => void) | null,
  portMeta: null as ((e: PopoutTerminalPortMetaPayload) => void) | null,
}));

vi.mock('../../services/tauri', () => ({
  eventService: {
    onSerialData: vi.fn(async (cb) => { handlers.data = cb; return () => { handlers.data = null; }; }),
    onSerialStatus: vi.fn(async (cb) => { handlers.status = cb; return () => { handlers.status = null; }; }),
    onSerialExternalTx: vi.fn(async (cb) => { handlers.externalTx = cb; return () => { handlers.externalTx = null; }; }),
    onSerialNote: vi.fn(async (cb) => { handlers.note = cb; return () => { handlers.note = null; }; }),
  },
  popoutEventService: {
    onTerminalTx: vi.fn(async (cb) => { handlers.tx = cb; return () => { handlers.tx = null; }; }),
    onTerminalPortMeta: vi.fn(async (cb) => { handlers.portMeta = cb; return () => { handlers.portMeta = null; }; }),
    emitTerminalPortMeta: vi.fn(async () => {}),
  },
}));

vi.mock('../../utils/rxPipeline', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../utils/rxPipeline')>();
  let instance: RxPipeline | undefined;
  return {
    ...original,
    getRxPipeline: () => (instance ??= new original.RxPipeline({
      appendLines: (portId: string, lines: TerminalLine[]) => appendTerminalLines(portId, lines),
      getEncodingLabel: () => 'utf-8',
      getIgnoreEmptyChars: () => false,
      scheduleFlush: () => 1,
      cancelFlush: () => {},
    } as RxPipelineOptions)),
  };
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const template = (id = 'tpl-1'): ProtocolTemplate => ({
  id,
  name: 'TestFrame',
  isEnabled: true,
  headerBytes: 'AA BB',
  lengthFieldOffset: 2,
  lengthFieldSize: 1,
  lengthEndian: 'little',
  lengthAdjust: 0,
  checksumAlgorithm: 'none',
  checksumOffset: 0,
  footerBytes: '0D 0A',
  colorHeader: '#111111',
  colorLength: '#222222',
  colorPayload: '#333333',
  colorChecksum: '#444444',
  colorFooter: '#555555',
});

let root: Root;
let feedApi!: ReturnType<typeof usePortSerialFeed>;

function Probe({ portId }: { portId: string }) {
  feedApi = usePortSerialFeed(portId);
  return null;
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetStoresForTests();
  releaseViewportManager('COM1');
  getViewportManager('COM1');
  root = createRoot(document.createElement('div'));
  await act(async () => {
    root.render(createElement(Probe, { portId: 'COM1' }));
  });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  getRxPipeline().disconnect('COM1');
  releaseViewportManager('COM1');
});

describe('usePortSerialFeed parity', () => {
  it('replays buffered TX/external-TX/NOTE after snapshot gate and appends live events in order', async () => {
    // Before gate opens: events <= snapshotLastTs (100) are discarded; > 100 are replayed.
    await act(async () => {
      handlers.tx!({ portId: 'COM1', timestamp: 90, content: 'stale-tx', isHex: false });
      handlers.data!({ port_id: 'COM1', timestamp: 150, direction: 'RX', data: Array.from(new TextEncoder().encode('hello\n')), is_hex: false });
      handlers.tx!({ portId: 'COM1', timestamp: 160, content: 'AT', isHex: false, rawData: [0x41, 0x54] });
      handlers.externalTx!({ portId: 'COM1', timestamp: 170, generation: 1, data: [0x4f, 0x4b], source: 'MCP' });
      handlers.note!({ portId: 'COM1', timestamp: 180, generation: 1, text: 'checkpoint', source: 'USER' });
    });

    expect(snapshotTerminalLines('COM1')).toHaveLength(0);

    await act(async () => {
      feedApi.openGate(100);
    });

    const lines = snapshotTerminalLines('COM1');
    expect(lines.map((l) => [l.direction, l.content ?? new TextDecoder().decode(l.rawData)])).toEqual([
      ['RX', 'hello'],
      ['TX', 'AT'],
      ['TX', '[MCP] OK'],
      ['NOTE', '[USER] checkpoint'],
    ]);
    expect(Array.from(lines[1].rawData!)).toEqual([0x41, 0x54]);

    // Live events after gate opens
    await act(async () => {
      handlers.tx!({ portId: 'COM1', timestamp: 200, content: 'AA BB', isHex: true, rawData: [0xaa, 0xbb] });
      handlers.note!({ portId: 'COM1', timestamp: 210, generation: 1, text: '[AI] done', source: 'AI' });
    });

    const after = snapshotTerminalLines('COM1');
    expect(after.slice(-2).map((l) => [l.direction, l.content, l.isHex])).toEqual([
      ['TX', 'AA BB', true],
      ['NOTE', '[AI] done', false],
    ]);
  });

  it('performs live protocol frame reassembly and retires cleanly on template disable or disconnect', async () => {
    const tpl = template('tpl-1');
    await act(async () => {
      feedApi.openGate(null);
      handlers.portMeta!({
        portId: 'COM1',
        portStatus: 'connected',
        protocolTemplateId: 'tpl-1',
        protocolTemplates: [tpl],
      });
    });

    expect(useRuleStore.getState().protocolTemplates).toHaveLength(1);
    expect(useAppStore.getState().ports.find((p) => p.id === 'COM1')?.protocolTemplateId).toBe('tpl-1');

    // Feed split protocol frame across two serial:data events: AA BB 06 01 02 0D 0A
    await act(async () => {
      handlers.data!({ port_id: 'COM1', timestamp: 300, direction: 'RX', data: [0xaa, 0xbb, 0x06], is_hex: false });
      handlers.data!({ port_id: 'COM1', timestamp: 310, direction: 'RX', data: [0x01, 0x02, 0x0d, 0x0a], is_hex: false });
      getRxPipeline().flushBeforeSend('COM1');
    });

    const lines = snapshotTerminalLines('COM1');
    expect(lines).toHaveLength(1);
    expect(lines[0].parsedFields).toBeDefined();
    expect(lines[0].parsedFields!.map((f) => f.name)).toEqual(['Header', 'Length', 'Payload', 'Footer']);
    expect(Array.from(lines[0].rawData!)).toEqual([0xaa, 0xbb, 0x06, 0x01, 0x02, 0x0d, 0x0a]);

    // Disconnect drains partial bytes and updates portStatus in hook + store
    await act(async () => {
      handlers.data!({ port_id: 'COM1', timestamp: 320, direction: 'RX', data: [0xaa, 0xbb, 0x06], is_hex: false });
      handlers.status!({ port_id: 'COM1', status: 'disconnected' });
    });

    expect(feedApi.portStatus).toBe('disconnected');
    expect(useAppStore.getState().ports.find((p) => p.id === 'COM1')?.status).toBe('disconnected');
    const afterDisconnect = snapshotTerminalLines('COM1');
    expect(afterDisconnect).toHaveLength(2);
    expect(afterDisconnect[1].parsedFields).toBeUndefined();
    expect(Array.from(afterDisconnect[1].rawData!)).toEqual([0xaa, 0xbb, 0x06]);
  });

  it('ignores non-matching port events and emits local protocol selection back to main', async () => {
    await act(async () => {
      feedApi.openGate(null);
      handlers.tx!({ portId: 'COM2', timestamp: 100, content: 'wrong-port', isHex: false });
      handlers.externalTx!({ portId: 'COM2', timestamp: 100, generation: 1, data: [65] });
      handlers.note!({ portId: 'COM2', timestamp: 100, generation: 1, text: 'wrong' });
    });
    expect(snapshotTerminalLines('COM1')).toHaveLength(0);

    await act(async () => {
      useAppStore.getState().updatePort('COM1', { protocolTemplateId: 'tpl-local' });
    });
    expect(popoutEventService.emitTerminalPortMeta).toHaveBeenCalledWith({
      portId: 'COM1',
      protocolTemplateId: 'tpl-local',
      fromPopout: true,
    });
    expect(eventService.onSerialNote).toHaveBeenCalledTimes(1);
    expect(eventService.onSerialExternalTx).toHaveBeenCalledTimes(1);
  });
});
