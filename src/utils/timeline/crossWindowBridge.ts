import { TimelineCoordinator, timelineCoordinator } from './coordinator';
import {
  HOST_CLOCK_ID,
  serialSourceId,
  type DragSyncPolicy,
  type TimelineGroupSnapshot,
  type TimelineMapping,
  type TimelineMode,
  type TimelineParticipantHandle,
} from './types';
import type {
  PopoutTimelineFromPopoutPayload,
  PopoutTimelineGroupPayload,
  PopoutTimelineSyncPayload,
  PopoutTimelineTabPayload,
  PopoutTimelineTargetPayload,
} from '../../services/popout';
import { useAppStore } from '../../stores/useAppStore';
import { getViewportManager, hasViewportManager } from '../terminal/viewportManager';
import { jsonEqual } from '../jsonEqual';
import type { SerialTabItem, TabItem } from '../../types';

interface GroupAnchorCache {
  preview: number | null;
  committed: number | null;
}

interface GroupStructureSnapshot {
  id: string;
  name: string;
  color: string;
  memberSlots: string[];
  mappings: TimelineMapping[];
  dragSyncPolicy: DragSyncPolicy;
  referenceSourceId?: string;
  mode: TimelineMode;
}

function projectGroupStructure(group: TimelineGroupSnapshot): GroupStructureSnapshot {
  return {
    id: group.id,
    name: group.name,
    color: group.color,
    memberSlots: [...group.memberSlots],
    mappings: group.mappings.map((m) => ({ ...m })),
    dragSyncPolicy: group.dragSyncPolicy,
    referenceSourceId: group.referenceSourceId,
    mode: group.mode,
  };
}

function projectGroupPayload(group: TimelineGroupSnapshot): PopoutTimelineGroupPayload {
  return {
    ...projectGroupStructure(group),
    committedAnchor: group.committedAnchor ? { ...group.committedAnchor } : null,
    previewAnchor: group.previewAnchor ? { ...group.previewAnchor } : null,
  };
}

function projectTabs(coordinator: TimelineCoordinator): PopoutTimelineTabPayload[] {
  return useAppStore.getState().tabs.map((tab) => {
    const portId = tab.kind === 'serial' ? tab.portId : tab.kind === 'plugin' ? (tab.boundPortId ?? undefined) : undefined;
    const participant = coordinator.participantForSlot(tab.id);
    return {
      id: tab.id,
      title: tab.title,
      kind: tab.kind,
      portId,
      sourceKind: tab.kind === 'replay' ? 'replay' : 'live',
      clockId: participant?.clockId ?? (tab.kind === 'serial' ? HOST_CLOCK_ID : undefined),
    };
  });
}

export interface MainTimelineBridgeOptions {
  coordinator?: TimelineCoordinator;
  emitSync?: (payload: PopoutTimelineSyncPayload) => Promise<void> | void;
  emitTarget?: (payload: PopoutTimelineTargetPayload) => Promise<void> | void;
}

export interface MainTimelineBridge {
  pushSync: () => void;
  applyFromPopout: (payload: PopoutTimelineFromPopoutPayload) => void;
  dispose: () => void;
}

/**
 * Main-window cross-window timeline bridge:
 * - Registers proxy participants for popped-out serial tabs so main-window
 *   TimelinePanel keeps them selectable and LIVE-eligible.
 * - Broadcasts group structure changes (`popout:timeline:sync`) and browse
 *   preview/commit timestamps (`popout:timeline:target`) to popouts.
 * - Applies incoming popout timeline actions/navigation (`popout:timeline:from-popout`)
 *   under a loop-prevention guard.
 */
export function createMainTimelineBridge(options: MainTimelineBridgeOptions = {}): MainTimelineBridge {
  const coordinator = options.coordinator ?? timelineCoordinator;
  const emitSync = (payload: PopoutTimelineSyncPayload) => {
    if (!options.emitSync) return;
    void Promise.resolve(options.emitSync(payload)).catch((e) => console.debug('[MainTimelineBridge] emitSync failed:', e));
  };
  const emitTarget = (payload: PopoutTimelineTargetPayload) => {
    if (!options.emitTarget) return;
    void Promise.resolve(options.emitTarget(payload)).catch((e) => console.debug('[MainTimelineBridge] emitTarget failed:', e));
  };

  let disposed = false;
  let applyingFromPopout = false;
  const proxies = new Map<string, { portId: string; handle: TimelineParticipantHandle }>();
  const lastAnchors = new Map<string, GroupAnchorCache>();
  let lastSyncedKey = '';

  const seedAnchors = () => {
    lastAnchors.clear();
    for (const g of coordinator.getSnapshot().groups) {
      lastAnchors.set(g.id, {
        preview: g.previewAnchor?.timeMs ?? null,
        committed: g.committedAnchor?.timeMs ?? null,
      });
    }
  };
  seedAnchors();

  const syncProxyParticipants = () => {
    if (disposed) return;
    const poppedTabs = useAppStore.getState().tabs.filter((t): t is SerialTabItem => t.kind === 'serial' && Boolean(t.poppedOut));
    const poppedMap = new Map(poppedTabs.map((t) => [t.id, t.portId]));

    for (const [slotId, entry] of proxies) {
      if (poppedMap.get(slotId) !== entry.portId) {
        entry.handle.dispose();
        proxies.delete(slotId);
      }
    }

    for (const tab of poppedTabs) {
      if (proxies.has(tab.id)) continue;
      // Avoid stealing an active non-proxy participant if one exists.
      if (coordinator.participantForSlot(tab.id)) continue;
      const portId = tab.portId;
      const handle = coordinator.registerParticipant({
        participantId: `popout-proxy:${tab.id}:${portId}`,
        slotId: tab.id,
        sourceId: serialSourceId(portId),
        sourceKind: 'live',
        generation: 1,
        sourceGeneration: hasViewportManager(portId) ? getViewportManager(portId).sourceGeneration : 1,
        clockId: HOST_CLOCK_ID,
        capabilities: { preview: 'bounded', canDrive: true },
        availability: { available: true, visible: true },
        readAnchor: () => {
          if (!hasViewportManager(portId)) return null;
          const vm = getViewportManager(portId);
          if (vm.buffer.length === 0) return null;
          const line = vm.buffer.getBySeq(vm.buffer.lastSeq);
          return line ? { timeMs: line.timestamp, recordKey: String(vm.buffer.lastSeq) } : null;
        },
        seek: (request) => ({ status: 'exact', actualTimeMs: request.timeMs }),
      });
      proxies.set(tab.id, { portId, handle });
    }
  };

  const buildSyncPayload = (): PopoutTimelineSyncPayload => ({
    groups: coordinator.getSnapshot().groups.map(projectGroupPayload),
    tabs: projectTabs(coordinator),
    fromCrossWindow: true,
  });

  const pushSync = () => {
    if (disposed) return;
    const payload = buildSyncPayload();
    lastSyncedKey = JSON.stringify({
      groups: coordinator.getSnapshot().groups.map(projectGroupStructure),
      tabs: payload.tabs,
    });
    emitSync(payload);
  };

  const handleCoordinatorChange = () => {
    if (disposed || applyingFromPopout) return;
    const groups = coordinator.getSnapshot().groups;
    const hasPoppedOut = useAppStore.getState().tabs.some((t) => t.kind === 'serial' && t.poppedOut);
    const tabs = projectTabs(coordinator);
    const structureKey = JSON.stringify({
      groups: groups.map(projectGroupStructure),
      tabs,
    });

    if (structureKey !== lastSyncedKey) {
      if (hasPoppedOut || lastSyncedKey !== '') {
        lastSyncedKey = structureKey;
        emitSync({ groups: groups.map(projectGroupPayload), tabs, fromCrossWindow: true });
      }
    }

    const activeIds = new Set<string>();
    for (const group of groups) {
      activeIds.add(group.id);
      const prev = lastAnchors.get(group.id);
      const previewMs = group.previewAnchor?.timeMs ?? null;
      const committedMs = group.committedAnchor?.timeMs ?? null;

      if (hasPoppedOut) {
        if (previewMs !== null && previewMs !== prev?.preview) {
          emitTarget({
            groupId: group.id,
            timestamp: previewMs,
            phase: 'preview',
            mode: group.mode,
            fromCrossWindow: true,
          });
        } else if (
          committedMs !== null &&
          previewMs === null &&
          committedMs !== prev?.committed &&
          group.mode !== 'live'
        ) {
          emitTarget({
            groupId: group.id,
            timestamp: committedMs,
            phase: 'commit',
            mode: group.mode,
            fromCrossWindow: true,
          });
        }
      }
      lastAnchors.set(group.id, { preview: previewMs, committed: committedMs });
    }
    for (const id of lastAnchors.keys()) {
      if (!activeIds.has(id)) lastAnchors.delete(id);
    }
  };

  syncProxyParticipants();
  const unsubCoordinator = coordinator.subscribe(handleCoordinatorChange);
  let prevTabs = useAppStore.getState().tabs;
  const unsubApp = useAppStore.subscribe((state) => {
    if (state.tabs === prevTabs) return;
    prevTabs = state.tabs;
    syncProxyParticipants();
    if (state.tabs.some((t) => t.kind === 'serial' && t.poppedOut)) {
      pushSync();
    }
  });

  const applyFromPopout = (payload: PopoutTimelineFromPopoutPayload) => {
    if (disposed || !payload || !payload.fromCrossWindow) return;
    let needsSync = false;
    applyingFromPopout = true;
    try {
      if (payload.kind === 'target') {
        const group = coordinator.getSnapshot().groups.find((g) => g.id === payload.groupId);
        if (!group) return;
        const prev = lastAnchors.get(payload.groupId);
        lastAnchors.set(
          payload.groupId,
          payload.phase === 'preview'
            ? { preview: payload.timestamp, committed: prev?.committed ?? null }
            : { preview: null, committed: payload.timestamp },
        );
        coordinator.seek(payload.groupId, payload.timestamp, payload.phase);
        const poppedCount = useAppStore.getState().tabs.filter((t) => t.kind === 'serial' && t.poppedOut).length;
        if (poppedCount > 1) {
          emitTarget({
            groupId: payload.groupId,
            timestamp: payload.timestamp,
            phase: payload.phase,
            mode: 'browse',
            originSlotId: payload.slotId,
            fromCrossWindow: true,
          });
        }
      } else if (payload.kind === 'create') {
        if (!coordinator.getSnapshot().groups.some((g) => g.id === payload.group.id)) {
          coordinator.createGroup({
            id: payload.group.id,
            name: payload.group.name,
            color: payload.group.color,
            memberSlots: payload.group.memberSlots,
            dragSyncPolicy: payload.group.dragSyncPolicy,
            referenceSourceId: payload.group.referenceSourceId,
            anchor: payload.group.anchor,
          });
          if (payload.group.mode === 'live' && coordinator.canSetLive(payload.group.id)) {
            coordinator.setMode(payload.group.id, 'live');
          }
          needsSync = true;
        }
      } else if (payload.kind === 'members') {
        const group = coordinator.getSnapshot().groups.find((g) => g.id === payload.groupId);
        if (!group) return;
        if (payload.memberSlots.length === 0) {
          coordinator.deleteGroup(payload.groupId);
        } else {
          for (const slot of payload.memberSlots) coordinator.addMember(payload.groupId, slot);
          for (const slot of group.memberSlots) {
            if (!payload.memberSlots.includes(slot)) coordinator.removeMember(slot);
          }
        }
        needsSync = true;
      } else if (payload.kind === 'delete') {
        if (coordinator.getSnapshot().groups.some((g) => g.id === payload.groupId)) {
          coordinator.deleteGroup(payload.groupId);
          needsSync = true;
        }
      } else if (payload.kind === 'mode') {
        const group = coordinator.getSnapshot().groups.find((g) => g.id === payload.groupId);
        if (group && group.mode !== payload.mode) {
          try {
            coordinator.setMode(payload.groupId, payload.mode);
            needsSync = true;
          } catch (e) {
            console.debug('[MainTimelineBridge] setMode failed:', e);
          }
        }
      } else if (payload.kind === 'dragSyncPolicy') {
        const group = coordinator.getSnapshot().groups.find((g) => g.id === payload.groupId);
        if (group && group.dragSyncPolicy !== payload.policy) {
          coordinator.setDragSyncPolicy(payload.groupId, payload.policy);
          needsSync = true;
        }
      } else if (payload.kind === 'mapping') {
        const group = coordinator.getSnapshot().groups.find((g) => g.id === payload.groupId);
        if (group) {
          coordinator.setMapping(payload.groupId, payload.mapping);
          needsSync = true;
        }
      }
      seedAnchors();
    } finally {
      applyingFromPopout = false;
    }
    if (needsSync) pushSync();
  };

  return {
    pushSync,
    applyFromPopout,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubCoordinator();
      unsubApp();
      for (const entry of proxies.values()) entry.handle.dispose();
      proxies.clear();
    },
  };
}

export interface PopoutTimelineBridgeOptions {
  portId: string;
  slotId: string;
  coordinator?: TimelineCoordinator;
  emitFromPopout?: (payload: PopoutTimelineFromPopoutPayload) => Promise<void> | void;
}

export interface PopoutTimelineBridge {
  setSlotId: (slotId: string) => void;
  applySync: (payload: PopoutTimelineSyncPayload) => void;
  applyTarget: (payload: PopoutTimelineTargetPayload) => void;
  dispose: () => void;
}

/**
 * Popout-window cross-window timeline bridge:
 * - Mirrors main-window groups & tab descriptors into the popout's local
 *   `timelineCoordinator` and `useAppStore.tabs`.
 * - Applies incoming `popout:timeline:target` seeks without echoing back.
 * - Forwards local popout navigation/group/mode changes to main via
 *   `popout:timeline:from-popout`.
 */
export function createPopoutTimelineBridge(options: PopoutTimelineBridgeOptions): PopoutTimelineBridge {
  const coordinator = options.coordinator ?? timelineCoordinator;
  let currentSlotId = options.slotId;
  const emitFromPopout = (payload: PopoutTimelineFromPopoutPayload) => {
    if (!options.emitFromPopout) return;
    void Promise.resolve(options.emitFromPopout(payload)).catch((e) => console.debug('[PopoutTimelineBridge] emitFromPopout failed:', e));
  };

  let disposed = false;
  let applyingFromMain = false;
  const remoteProxies = new Map<string, { signature: string; handle: TimelineParticipantHandle }>();
  const lastGroups = new Map<string, GroupStructureSnapshot>();
  const lastAnchors = new Map<string, GroupAnchorCache>();

  const captureLocalState = () => {
    lastGroups.clear();
    lastAnchors.clear();
    for (const g of coordinator.getSnapshot().groups) {
      lastGroups.set(g.id, projectGroupStructure(g));
      lastAnchors.set(g.id, {
        preview: g.previewAnchor?.timeMs ?? null,
        committed: g.committedAnchor?.timeMs ?? null,
      });
    }
  };
  captureLocalState();

  const syncTabsAndProxies = (tabs: PopoutTimelineTabPayload[]) => {
    const storeTabs: TabItem[] = tabs.map((t) => {
      if (t.kind === 'replay') {
        return {
          id: t.id,
          title: t.title,
          kind: 'replay',
          sessionId: t.id,
          trackId: t.id,
          isPinned: false,
          splitPaneId: 'main',
        };
      }
      if (t.kind === 'plugin') {
        return {
          id: t.id,
          title: t.title,
          kind: 'plugin',
          pluginId: t.id,
          installGeneration: '',
          viewId: t.id,
          instanceKey: t.id,
          restoreOnStartup: false,
          boundPortId: t.portId ?? null,
          isPinned: false,
          splitPaneId: 'main',
        };
      }
      return {
        id: t.id,
        title: t.title,
        kind: 'serial',
        portId: t.portId ?? options.portId,
        isPinned: false,
        splitPaneId: 'main',
      };
    });

    if (!storeTabs.some((t) => t.id === currentSlotId)) {
      storeTabs.push({
        id: currentSlotId,
        title: options.portId,
        kind: 'serial',
        portId: options.portId,
        isPinned: false,
        splitPaneId: 'main',
      });
    }
    const appState = useAppStore.getState();
    if (!jsonEqual(appState.tabs, storeTabs)) {
      useAppStore.setState({ tabs: storeTabs, activeTabId: currentSlotId });
    }

    const remoteIds = new Set(tabs.filter((t) => t.id !== currentSlotId && t.kind !== 'plugin').map((t) => t.id));
    for (const [id, entry] of remoteProxies) {
      if (!remoteIds.has(id)) {
        entry.handle.dispose();
        remoteProxies.delete(id);
      }
    }

    for (const t of tabs) {
      if (t.id === currentSlotId || t.kind === 'plugin') continue;
      const sourceKind = t.sourceKind ?? (t.kind === 'replay' ? 'replay' : 'live');
      const clockId = t.clockId ?? (sourceKind === 'live' ? HOST_CLOCK_ID : `replay:${t.id}`);
      const sig = `${sourceKind}|${clockId}|${t.portId ?? ''}`;
      const existing = remoteProxies.get(t.id);
      if (existing && existing.signature === sig) continue;
      existing?.handle.dispose();
      const handle = coordinator.registerParticipant({
        participantId: `main-proxy:${t.id}`,
        slotId: t.id,
        sourceId: t.portId ? serialSourceId(t.portId) : `replay:${t.id}`,
        sourceKind,
        generation: 1,
        sourceGeneration: 1,
        clockId,
        capabilities: { preview: 'bounded', canDrive: true },
        availability: { available: true, visible: true },
        readAnchor: () => null,
        seek: (req) => ({ status: 'exact', actualTimeMs: req.timeMs }),
      });
      remoteProxies.set(t.id, { signature: sig, handle });
    }
  };

  const applySync = (payload: PopoutTimelineSyncPayload) => {
    if (disposed || !payload) return;
    applyingFromMain = true;
    try {
      if (payload.tabs) {
        syncTabsAndProxies(payload.tabs);
      }
      const remoteIds = new Set(payload.groups.map((g) => g.id));
      for (const local of [...coordinator.getSnapshot().groups]) {
        if (!remoteIds.has(local.id)) {
          coordinator.deleteGroup(local.id);
        }
      }
      for (const remote of payload.groups) {
        let local = coordinator.getSnapshot().groups.find((g) => g.id === remote.id);
        if (!local) {
          coordinator.createGroup({
            id: remote.id,
            name: remote.name,
            color: remote.color,
            memberSlots: remote.memberSlots,
            dragSyncPolicy: remote.dragSyncPolicy,
            referenceSourceId: remote.referenceSourceId,
            anchor: remote.committedAnchor ?? undefined,
          });
        } else {
          if (!jsonEqual(local.memberSlots, remote.memberSlots)) {
            for (const slot of remote.memberSlots) coordinator.addMember(remote.id, slot);
            for (const slot of local.memberSlots) {
              if (!remote.memberSlots.includes(slot)) coordinator.removeMember(slot);
            }
          }
          if (local.dragSyncPolicy !== remote.dragSyncPolicy) {
            coordinator.setDragSyncPolicy(remote.id, remote.dragSyncPolicy);
          }
          if (!jsonEqual(local.mappings, remote.mappings)) {
            for (const mapping of remote.mappings) coordinator.setMapping(remote.id, mapping);
          }
        }
        local = coordinator.getSnapshot().groups.find((g) => g.id === remote.id);
        if (local && local.mode !== remote.mode) {
          if (remote.mode === 'live' && coordinator.canSetLive(remote.id)) {
            coordinator.setMode(remote.id, 'live');
          } else if (remote.mode === 'browse') {
            coordinator.setMode(remote.id, 'browse');
          }
        }
        local = coordinator.getSnapshot().groups.find((g) => g.id === remote.id);
        if (local && remote.mode !== 'live') {
          if (remote.previewAnchor && remote.previewAnchor.timeMs !== local.previewAnchor?.timeMs) {
            coordinator.seek(remote.id, remote.previewAnchor.timeMs, 'preview');
          } else if (remote.committedAnchor && remote.committedAnchor.timeMs !== local.committedAnchor?.timeMs) {
            coordinator.seek(remote.id, remote.committedAnchor.timeMs, 'commit');
          }
        }
      }
      captureLocalState();
    } finally {
      applyingFromMain = false;
    }
  };

  const applyTarget = (payload: PopoutTimelineTargetPayload) => {
    if (disposed || !payload) return;
    if (payload.originSlotId && payload.originSlotId === currentSlotId) return;
    const group = coordinator.getSnapshot().groups.find((g) => g.id === payload.groupId);
    if (!group) return;
    applyingFromMain = true;
    try {
      const prev = lastAnchors.get(payload.groupId);
      lastAnchors.set(
        payload.groupId,
        payload.phase === 'preview'
          ? { preview: payload.timestamp, committed: prev?.committed ?? null }
          : { preview: null, committed: payload.timestamp },
      );
      coordinator.seek(payload.groupId, payload.timestamp, payload.phase);
      captureLocalState();
    } finally {
      applyingFromMain = false;
    }
  };

  const handleLocalChange = () => {
    if (disposed || applyingFromMain) return;
    const currentGroups = coordinator.getSnapshot().groups;
    const currentById = new Map(currentGroups.map((g) => [g.id, g]));

    for (const [id] of lastGroups) {
      if (!currentById.has(id)) {
        emitFromPopout({
          kind: 'delete',
          groupId: id,
          portId: options.portId,
          slotId: currentSlotId,
          fromCrossWindow: true,
        });
      }
    }

    for (const group of currentGroups) {
      const prev = lastGroups.get(group.id);
      if (!prev) {
        emitFromPopout({
          kind: 'create',
          portId: options.portId,
          slotId: currentSlotId,
          group: {
            id: group.id,
            name: group.name,
            color: group.color,
            memberSlots: [...group.memberSlots],
            dragSyncPolicy: group.dragSyncPolicy,
            referenceSourceId: group.referenceSourceId,
            anchor: group.committedAnchor ?? undefined,
            mode: group.mode,
          },
          fromCrossWindow: true,
        });
        continue;
      }

      if (!jsonEqual(prev.memberSlots, group.memberSlots)) {
        emitFromPopout({
          kind: 'members',
          groupId: group.id,
          portId: options.portId,
          slotId: currentSlotId,
          memberSlots: [...group.memberSlots],
          fromCrossWindow: true,
        });
      }
      if (prev.mode !== group.mode) {
        emitFromPopout({
          kind: 'mode',
          groupId: group.id,
          portId: options.portId,
          slotId: currentSlotId,
          mode: group.mode,
          fromCrossWindow: true,
        });
      }
      if (prev.dragSyncPolicy !== group.dragSyncPolicy) {
        emitFromPopout({
          kind: 'dragSyncPolicy',
          groupId: group.id,
          portId: options.portId,
          slotId: currentSlotId,
          policy: group.dragSyncPolicy,
          fromCrossWindow: true,
        });
      }
      if (!jsonEqual(prev.mappings, group.mappings)) {
        for (const m of group.mappings) {
          if (!prev.mappings.some((pm) => jsonEqual(pm, m))) {
            emitFromPopout({
              kind: 'mapping',
              groupId: group.id,
              portId: options.portId,
              slotId: currentSlotId,
              mapping: { ...m },
              fromCrossWindow: true,
            });
          }
        }
      }

      if (group.memberSlots.includes(currentSlotId)) {
        const prevAnchor = lastAnchors.get(group.id);
        const previewMs = group.previewAnchor?.timeMs ?? null;
        const committedMs = group.committedAnchor?.timeMs ?? null;
        if (previewMs !== null && previewMs !== prevAnchor?.preview) {
          emitFromPopout({
            kind: 'target',
            groupId: group.id,
            portId: options.portId,
            slotId: currentSlotId,
            timestamp: previewMs,
            phase: 'preview',
            fromCrossWindow: true,
          });
        } else if (
          committedMs !== null &&
          previewMs === null &&
          committedMs !== prevAnchor?.committed &&
          group.mode !== 'live'
        ) {
          emitFromPopout({
            kind: 'target',
            groupId: group.id,
            portId: options.portId,
            slotId: currentSlotId,
            timestamp: committedMs,
            phase: 'commit',
            fromCrossWindow: true,
          });
        }
      }
    }

    captureLocalState();
  };

  const unsub = coordinator.subscribe(handleLocalChange);

  return {
    setSlotId: (slotId: string) => {
      if (currentSlotId === slotId) return;
      const oldProxy = remoteProxies.get(slotId);
      if (oldProxy) {
        oldProxy.handle.dispose();
        remoteProxies.delete(slotId);
      }
      currentSlotId = slotId;
    },
    applySync,
    applyTarget,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsub();
      for (const entry of remoteProxies.values()) entry.handle.dispose();
      remoteProxies.clear();
    },
  };
}
