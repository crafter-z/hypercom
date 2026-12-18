import { useCallback, useEffect, useRef, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { eventService, popoutEventService } from '../../services/tauri';
import type { PopoutTerminalPortMetaPayload, PopoutTerminalTxPayload } from '../../services/tauri';
import { getRxPipeline } from '../../utils/rxPipeline';
import { appendTerminalLines } from '../../utils/terminal/viewportManager';
import { ProtocolFrameReassembler } from '../../utils/protocolParser';
import { useAppStore } from '../../stores/useAppStore';
import { useRuleStore } from '../../stores/useRuleStore';
import { isRemotePortId } from '../../utils/portCapabilities';
import i18n from '../../i18n';
import type { PortStatus, ProtocolTemplate, SerialPort } from '../../types';

/** Queued events captured during the snapshot handshake window before `openGate`. */
type PendingFeedEvent =
  | { kind: 'rx'; data: number[]; timestamp: number; direction: 'RX' | 'TX'; isHex: boolean; generation?: number | null }
  | { kind: 'tx'; timestamp: number; content: string; isHex: boolean; rawData?: number[] }
  | { kind: 'external-tx'; timestamp: number; generation: number; data: number[]; source?: string }
  | { kind: 'note'; timestamp: number; text: string; source?: string };

function toPortStatus(status: string): PortStatus {
  if (status === 'connected' || status === 'connecting' || status === 'error') return status;
  return 'disconnected';
}

function ensurePortEntry(portId: string, patch?: Partial<SerialPort>): void {
  const store = useAppStore.getState();
  const existing = store.ports.find((p) => p.id === portId);
  if (existing) {
    if (patch) store.updatePort(portId, patch);
    return;
  }
  store.setPorts([
    ...store.ports,
    {
      id: portId,
      name: patch?.name ?? portId,
      status: patch?.status ?? 'connected',
      type: patch?.type ?? (isRemotePortId(portId) ? 'remote' : 'real'),
      isHidden: false,
      mode: patch?.mode ?? 'trx',
      ...patch,
    },
  ]);
}

/**
 * Terminal pop-out serial feed hook:
 * - Consumes backend `serial:data` through this WebView's `getRxPipeline()`,
 *   with live `ProtocolFrameReassembler` support when a protocol template is active.
 * - Consumes live TX echoes (`popout:terminal:tx`), external TX (`serial:external-tx`),
 *   `[NOTE]` bookmarks (`serial:note`), and remote gaps (`remote:serial-gap`).
 * - Keeps port status, protocol template selection, and highlight/protocol rule sets
 *   synced with the main window via `serial:status` and `popout:terminal:port-meta`.
 */
export function usePortSerialFeed(portId: string): {
  /** Open the snapshot handoff gate: discard buffered rows `<= snapshotLastTs`. */
  openGate: (snapshotLastTs: number | null) => void;
  /** Reactive port connection status tracked from backend and main-window metadata. */
  portStatus: PortStatus;
  /** Apply port metadata / protocol rules received from snapshot or `popout:terminal:port-meta`. */
  applyPortMeta: (meta: PopoutTerminalPortMetaPayload) => void;
} {
  const [portStatus, setPortStatus] = useState<PortStatus>(() => {
    const existing = useAppStore.getState().ports.find((p) => p.id === portId);
    return existing ? toPortStatus(existing.status) : 'connected';
  });
  const pendingRef = useRef<PendingFeedEvent[]>([]);
  const gateOpenRef = useRef(false);
  const connectedRef = useRef(true);
  const generationRef = useRef<number | null | undefined>(undefined);
  const applyingMetaRef = useRef(false);
  const lastLocalProtocolRef = useRef<string | undefined>(undefined);
  const reassemblerRef = useRef<{
    template: ProtocolTemplate;
    parser: ProtocolFrameReassembler;
    lastEventTs: number;
  } | null>(null);

  const retireReassembler = useCallback(
    (keepOutput: boolean): void => {
      const previous = reassemblerRef.current;
      if (!previous) return;
      reassemblerRef.current = null;
      const pipeline = getRxPipeline();
      const pending = previous.parser.drain();
      if (keepOutput && pending.length > 0) pipeline.feedBytes(portId, pending, previous.lastEventTs);
      if (keepOutput) pipeline.flushAndReset(portId);
    },
    [portId],
  );

  const bindingFor = useCallback((): ProtocolTemplate | undefined => {
    const port = useAppStore.getState().ports.find((p) => p.id === portId);
    if (!port || port.mode === 'tty' || !port.protocolTemplateId) return undefined;
    return useRuleStore.getState().protocolTemplates.find(
      (t) => t.id === port.protocolTemplateId && t.isEnabled,
    );
  }, [portId]);

  const syncBinding = useCallback((): void => {
    const previous = reassemblerRef.current;
    if (previous && previous.template !== bindingFor()) {
      retireReassembler(true);
    }
  }, [bindingFor, retireReassembler]);

  const feedRxBytes = useCallback(
    (data: number[], timestamp: number, direction: 'RX' | 'TX' = 'RX', isHex = false): void => {
      const pipeline = getRxPipeline();
      syncBinding();
      const template = bindingFor();
      if (template) {
        let binding = reassemblerRef.current;
        if (!binding) {
          binding = { template, parser: new ProtocolFrameReassembler(template), lastEventTs: timestamp };
          reassemblerRef.current = binding;
        }
        binding.lastEventTs = timestamp;
        const segments = binding.parser.feed(data);
        for (const seg of segments) {
          if (seg.kind === 'frame') {
            pipeline.flushTail(portId);
            const frameBytes = new Uint8Array(seg.frame.bytes);
            pipeline.enqueueFrame(portId, {
              timestamp,
              direction,
              content: pipeline.decodeText(portId, frameBytes),
              rawData: frameBytes,
              isHex,
              parsedFields: seg.frame.fields,
            });
          } else {
            pipeline.feedBytes(portId, seg.bytes, timestamp);
          }
        }
        return;
      }
      pipeline.feedBytes(portId, data, timestamp);
    },
    [portId, syncBinding, bindingFor],
  );

  const appendTxEcho = useCallback(
    (event: Pick<PopoutTerminalTxPayload, 'timestamp' | 'content' | 'isHex' | 'rawData'>): void => {
      const pipeline = getRxPipeline();
      pipeline.flushBeforeSend(portId);
      appendTerminalLines(portId, [
        {
          timestamp: event.timestamp || Date.now(),
          direction: 'TX',
          content: event.content,
          isHex: event.isHex,
          ...(event.rawData ? { rawData: Uint8Array.from(event.rawData) } : {}),
        },
      ]);
    },
    [portId],
  );

  const appendExternalTx = useCallback(
    (event: { timestamp: number; data: number[]; source?: string }): void => {
      const pipeline = getRxPipeline();
      const rawData = Uint8Array.from(event.data);
      pipeline.flushBeforeSend(portId);
      const decoded = pipeline.decodeText(portId, rawData);
      const content = event.source ? `[${event.source}] ${decoded}` : decoded;
      appendTerminalLines(portId, [
        {
          timestamp: event.timestamp || Date.now(),
          direction: 'TX',
          content,
          rawData,
          isHex: false,
        },
      ]);
    },
    [portId],
  );

  const appendSerialNote = useCallback(
    (event: { timestamp: number; text: string; source?: string }): void => {
      const pipeline = getRxPipeline();
      pipeline.flushBeforeSend(portId);
      const content = event.source && !event.text.startsWith(`[${event.source}]`)
        ? `[${event.source}] ${event.text}`
        : event.text;
      appendTerminalLines(portId, [
        {
          timestamp: event.timestamp || Date.now(),
          direction: 'NOTE',
          content,
          isHex: false,
        },
      ]);
    },
    [portId],
  );

  const applyPortMeta = useCallback(
    (meta: PopoutTerminalPortMetaPayload): void => {
      if (meta.portId !== portId) return;
      applyingMetaRef.current = true;
      try {
        if (meta.protocolTemplates) {
          useRuleStore.getState().setProtocolTemplates(meta.protocolTemplates);
        }
        if (meta.highlightRuleSets) {
          useRuleStore.getState().setHighlightRuleSets(meta.highlightRuleSets);
        }
        const patch: Partial<SerialPort> = {};
        if (meta.portStatus !== undefined) patch.status = toPortStatus(meta.portStatus);
        if ('protocolTemplateId' in meta) {
          patch.protocolTemplateId = meta.protocolTemplateId;
          lastLocalProtocolRef.current = meta.protocolTemplateId;
        }
        if (meta.portName !== undefined) patch.name = meta.portName;
        if (meta.portType !== undefined) patch.type = meta.portType;
        if ('hostLabel' in meta) patch.hostLabel = meta.hostLabel;
        if ('remotePortId' in meta) patch.remotePortId = meta.remotePortId;
        if ('remoteRole' in meta) patch.remoteRole = meta.remoteRole;
        if ('remoteAllowLoan' in meta) patch.remoteAllowLoan = meta.remoteAllowLoan;
        if ('loan' in meta) patch.loan = meta.loan;
        if (meta.mode !== undefined) patch.mode = meta.mode;

        ensurePortEntry(portId, patch);

        if (meta.portStatus !== undefined) {
          const nextStatus = toPortStatus(meta.portStatus);
          setPortStatus(nextStatus);
          if (nextStatus === 'connected') {
            connectedRef.current = true;
          } else if (nextStatus === 'disconnected' || nextStatus === 'error') {
            connectedRef.current = false;
            generationRef.current = undefined;
            pendingRef.current = pendingRef.current.filter((e) => e.kind !== 'rx');
            retireReassembler(true);
            getRxPipeline().disconnect(portId);
          }
        }
        syncBinding();
      } finally {
        applyingMetaRef.current = false;
      }
    },
    [portId, retireReassembler, syncBinding],
  );

  useEffect(() => {
    pendingRef.current = [];
    gateOpenRef.current = false;
    reassemblerRef.current = null;
    ensurePortEntry(portId);
    const initialPort = useAppStore.getState().ports.find((p) => p.id === portId);
    const initialStatus = initialPort ? toPortStatus(initialPort.status) : 'connected';
    connectedRef.current = initialStatus === 'connected' || initialStatus === 'connecting';
    generationRef.current = initialPort?.connectionGeneration ?? undefined;
    lastLocalProtocolRef.current = initialPort?.protocolTemplateId;
    setPortStatus(initialStatus);

    const pipeline = getRxPipeline();
    let cancelled = false;
    const unlisteners: Array<() => void> = [];
    const retain = (u: () => void) => {
      if (cancelled) u();
      else unlisteners.push(u);
    };

    const unsubApp = useAppStore.subscribe((state) => {
      syncBinding();
      if (applyingMetaRef.current) return;
      const port = state.ports.find((p) => p.id === portId);
      if (!port) return;
      if (port.protocolTemplateId !== lastLocalProtocolRef.current) {
        lastLocalProtocolRef.current = port.protocolTemplateId;
        const payload: PopoutTerminalPortMetaPayload = {
          portId,
          protocolTemplateId: port.protocolTemplateId,
          fromPopout: true,
        };
        if (typeof popoutEventService?.emitTerminalPortMeta === 'function') {
          void popoutEventService.emitTerminalPortMeta(payload).catch((e) => console.debug('[usePortSerialFeed] emitTerminalPortMeta failed:', e));
        } else {
          void emit('popout:terminal:port-meta', payload).catch((e) => console.debug('[usePortSerialFeed] emit popout:terminal:port-meta failed:', e));
        }
      }
    });
    const unsubRules = useRuleStore.subscribe(syncBinding);

    eventService
      .onSerialStatus((event) => {
        if (cancelled || event.port_id !== portId) return;
        if (event.generation != null && generationRef.current != null && event.generation < generationRef.current) return;
        const nextStatus = toPortStatus(event.status);
        setPortStatus(nextStatus);
        ensurePortEntry(portId, {
          status: nextStatus,
          ...(event.status === 'connected'
            ? { connectionGeneration: event.generation ?? undefined }
            : { connectionGeneration: undefined }),
        });
        if (event.status === 'connected') {
          connectedRef.current = true;
          generationRef.current = event.generation ?? undefined;
        } else if (event.status === 'disconnected' || event.status === 'error') {
          connectedRef.current = false;
          generationRef.current = undefined;
          pendingRef.current = pendingRef.current.filter((e) => e.kind !== 'rx');
          retireReassembler(true);
          pipeline.disconnect(portId);
        }
      })
      .then(retain)
      .catch((e) => console.debug('[usePortSerialFeed] status subscribe failed:', e));

    eventService
      .onSerialData((event) => {
        if (cancelled || event.port_id !== portId || !connectedRef.current) return;
        if (event.generation != null && generationRef.current != null &&
            event.generation !== generationRef.current) return;
        if (generationRef.current == null && event.generation != null) generationRef.current = event.generation;
        const direction: 'RX' | 'TX' = event.direction === 'TX' ? 'TX' : 'RX';
        if (!gateOpenRef.current) {
          pendingRef.current.push({
            kind: 'rx',
            data: event.data,
            timestamp: event.timestamp,
            direction,
            isHex: event.is_hex,
            generation: event.generation,
          });
          return;
        }
        feedRxBytes(event.data, event.timestamp, direction, event.is_hex);
      })
      .then(retain)
      .catch((e) => console.debug('[usePortSerialFeed] data subscribe failed:', e));

    const subscribeTx = typeof popoutEventService?.onTerminalTx === 'function'
      ? popoutEventService.onTerminalTx
      : (cb: (payload: PopoutTerminalTxPayload) => void) => listen<PopoutTerminalTxPayload>('popout:terminal:tx', (e) => cb(e.payload));
    subscribeTx((payload) => {
      if (cancelled || payload.portId !== portId) return;
      if (!gateOpenRef.current) {
        pendingRef.current.push({
          kind: 'tx',
          timestamp: payload.timestamp,
          content: payload.content,
          isHex: payload.isHex,
          rawData: payload.rawData,
        });
        return;
      }
      appendTxEcho(payload);
    })
      .then(retain)
      .catch((e) => console.debug('[usePortSerialFeed] tx subscribe failed:', e));

    if (typeof eventService.onSerialExternalTx === 'function') {
      eventService
        .onSerialExternalTx((event) => {
          if (cancelled || event.portId !== portId) return;
          if (generationRef.current != null && event.generation < generationRef.current) return;
          if (!gateOpenRef.current) {
            pendingRef.current.push({
              kind: 'external-tx',
              timestamp: event.timestamp,
              generation: event.generation,
              data: event.data,
              source: event.source,
            });
            return;
          }
          appendExternalTx(event);
        })
        .then(retain)
        .catch((e) => console.debug('[usePortSerialFeed] external-tx subscribe failed:', e));
    }

    if (typeof eventService.onSerialNote === 'function') {
      eventService
        .onSerialNote((event) => {
          if (cancelled || event.portId !== portId) return;
          if (!gateOpenRef.current) {
            pendingRef.current.push({
              kind: 'note',
              timestamp: event.timestamp,
              text: event.text,
              source: event.source,
            });
            return;
          }
          appendSerialNote(event);
        })
        .then(retain)
        .catch((e) => console.debug('[usePortSerialFeed] note subscribe failed:', e));
    }

    if (typeof eventService.onRemoteSerialGap === 'function') {
      eventService
        .onRemoteSerialGap((event) => {
          if (cancelled || event.portId !== portId || !isRemotePortId(event.portId)) return;
          if (generationRef.current != null && generationRef.current !== event.generation) return;
          reassemblerRef.current = null;
          pipeline.flushTail(portId);
          pipeline.flushBeforeSend(portId);
          appendTerminalLines(portId, [
            {
              timestamp: event.timestamp,
              direction: 'NOTE',
              content: i18n.t('operationPanel.remoteHistoryGap'),
              isHex: false,
            },
          ]);
        })
        .then(retain)
        .catch((e) => console.debug('[usePortSerialFeed] remote-gap subscribe failed:', e));
    }

    const subscribeMeta = typeof popoutEventService?.onTerminalPortMeta === 'function'
      ? popoutEventService.onTerminalPortMeta
      : (cb: (payload: PopoutTerminalPortMetaPayload) => void) => listen<PopoutTerminalPortMetaPayload>('popout:terminal:port-meta', (e) => cb(e.payload));
    subscribeMeta((payload) => {
      if (cancelled || payload.portId !== portId || payload.fromPopout) return;
      applyPortMeta(payload);
    })
      .then(retain)
      .catch((e) => console.debug('[usePortSerialFeed] port-meta subscribe failed:', e));

    return () => {
      cancelled = true;
      unsubApp();
      unsubRules();
      unlisteners.forEach((u) => u());
      reassemblerRef.current = null;
      pendingRef.current = [];
      gateOpenRef.current = false;
      connectedRef.current = false;
      generationRef.current = undefined;
    };
  }, [portId, syncBinding, retireReassembler, feedRxBytes, appendTxEcho, appendExternalTx, appendSerialNote, applyPortMeta]);

  const openGate = useCallback(
    (snapshotLastTs: number | null) => {
      if (gateOpenRef.current) return;
      gateOpenRef.current = true;
      for (const event of pendingRef.current) {
        if (snapshotLastTs !== null && event.timestamp <= snapshotLastTs) continue;
        if (event.kind === 'rx') {
          if (!connectedRef.current) continue;
          if (event.generation != null && generationRef.current != null && event.generation !== generationRef.current) continue;
          feedRxBytes(event.data, event.timestamp, event.direction, event.isHex);
        } else if (event.kind === 'tx') {
          appendTxEcho(event);
        } else if (event.kind === 'external-tx') {
          if (generationRef.current != null && event.generation < generationRef.current) continue;
          appendExternalTx(event);
        } else if (event.kind === 'note') {
          appendSerialNote(event);
        }
      }
      pendingRef.current = [];
    },
    [feedRxBytes, appendTxEcho, appendExternalTx, appendSerialNote],
  );

  return { openGate, portStatus, applyPortMeta };
}
