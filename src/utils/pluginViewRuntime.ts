import { useAppStore, getActivePortId, getTabPortId } from '../stores/useAppStore';
import { useSystemStore } from '../stores/useSystemStore';
import type { PluginConfigEntry, PluginManifestView, PluginTabItem, PluginView, PortMetaEntry, TabItem } from '../types';
import { RETRIABLE_PLUGIN_VIEW_FAILURES } from '../types/pluginViews';
import type { PluginViewBinding, PluginViewDeclaration, PluginViewEnvironment, PluginViewFailureCode, PluginViewPreference, PluginViewRect, PluginViewportRect, PluginViewState, PluginTabOpenOptions, PluginNativeMessage, PluginViewHostMessage, PluginViewInteractionStatus, RemotePluginViewOpenOptions } from '../types/pluginViews';
import { getPluginViews, subscribePluginViews } from './pluginConfigSnapshot';
import { pluginHost, subscribePluginSessions, subscribePluginWorkerViewLifecycle, type PluginSession } from './pluginHost';
import { PluginTimeline } from './pluginTimeline';
import { ViewBinaryReceiver, ViewBinarySender, viewBinaryBudget, type ViewBinaryAbort } from './pluginViewBinary';
import { pluginViewService } from '../services/pluginView';
import { controlService } from '../services/tauri';
import { acquirePluginDialog } from './pluginDialogBudget';
import { subscribePluginViewInput } from './pluginViewInput';
import { collectLeaves, findLeafById } from './paneTree';
import { sendToPort } from '../hooks/useSerialSend';
import { checkPortScope } from './pluginRpc';
import { boundedPluginViewJson } from './pluginViewJson';
import { releaseUnusedPortState } from '../stores/releaseTerminalState';
import { collectPortMeta, saveCurrentPortMeta, savePluginSlotPreference } from '../hooks/useConfigPersistence';

export const RIGHT_DOCK_SLOT_ID = '00000000-0000-4000-8000-000000000001';
export const QUICK_SEND_SLOT_ID = '00000000-0000-4000-8000-000000000002';

const MAX_PER_PLUGIN = 8;
const MAX_ALL = 16;
const MAX_SNAPSHOT_BYTES = 256 * 1024;
const MAX_PLUGIN_PENDING_BYTES = 1024 * 1024;
const MAX_OCCLUSIONS = 64;
const MAX_OCCLUSION_SIZE = 1_000_000;
/** Trusted documents only start this watchdog after a successful navigation:
 *  slow loading itself is never failed by a fixed deadline. */
export const TRUSTED_READY_TIMEOUT_MS = 30_000;
const EMPTY_STATE: PluginViewState = { status: 'unavailable', error: null, instanceId: null, code: null };
const listeners = new Set<() => void>();
let states: Record<string, PluginViewState> = {};
let started = false;
let runtimeGeneration = 0;
let reconcileQueued = false;
let overlayBlocked = false;
let modalInputBlocked = false;
let currentOcclusions: PluginViewportRect[] = [];
let quickSendPopoutActive = false;
let pendingQuickSendPlacement: { rect: PluginViewRect; visible: boolean; occlusions?: PluginViewportRect[] } | null = null;
let nativeUnlisten: (() => void) | null = null;
const records = new Map<string, ViewRecord>();
const failures = new Map<string, string>();
const tabSessions = new Map<string, string>();
const openParams = new Map<string, unknown>();
const dismissed = new Map<string, Set<string>>();
const rates = new Map<string, { tokens: number; time: number }>();
const viewRates = new Map<string, { tokens: number; time: number }>();
const actionTokens = new Map<string, { pluginId: string; generation: string; portId: string | null; paneId: string; expires: number }>();

type ViewBinarySession = PluginSession & {
  postViewBinary?: (payload: {
    instanceId: string; documentId: string; transferId: string; type: string; bytes: Uint8Array;
  }) => Promise<void>;
  cancelViewBinary?: (instanceId: string, documentId: string) => void;
};

interface RemoteViewRecordState {
  profileId: string;
  remoteInstanceId: string | null;
  pollAbort: AbortController;
  pendingBinaryChunks: PluginViewHostMessage[];
}

interface ViewRecord {
  binding: PluginViewBinding;
  declaration: PluginViewDeclaration;
  /** Independent trusted pages never construct, subscribe, or wait for a Worker. */
  usesWorker: boolean;
  remote?: RemoteViewRecordState;
  documentId: string | null;
  binarySender: ViewBinarySender | null;
  binaryReceiver: ViewBinaryReceiver | null;
  timeline: PluginTimeline | null;
  alive: boolean;
  nativeCreated: boolean;
  nativeReady: boolean;
  nativeInitializing: boolean;
  workerReady: boolean;
  retirement: Promise<void> | null;
  visible: boolean;
  rect: PluginViewRect | null;
  occlusions?: PluginViewportRect[];
  layoutRevision: number;
  revision: number;
  inFlight: { revision: number; bytes: number } | null;
  latest: { snapshot: unknown; bytes: number } | null;
  retained: { snapshot: unknown; bytes: number } | null;
  readyTimer: ReturnType<typeof setTimeout> | null;
  navigationReadyTimer: ReturnType<typeof setTimeout> | null;
  ackTimer: ReturnType<typeof setTimeout> | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  workerReadyTimer: number | null;
  lastSentAt: number;
  unsubscribeInput: (() => void) | null;
  interactionTokens: number;
  interactionTime: number;
  interactionDocumentRouted: boolean;
  lastEnvironment: string;
}

function emit(): void { for (const listener of listeners) listener(); }
function setState(tabId: string, state: PluginViewState): void {
  const previous = states[tabId];
  if (previous?.status === state.status && previous.error === state.error
    && previous.instanceId === state.instanceId && previous.code === state.code) return;
  states = { ...states, [tabId]: state }; emit();
}
export function subscribePluginViewState(listener: () => void): () => void { listeners.add(listener); return () => listeners.delete(listener); }
export function getPluginViewState(tabId: string): PluginViewState { return states[tabId] ?? EMPTY_STATE; }
/** Retrying a structural rejection (installation, grants, consent, view
 *  declaration, port binding) can never succeed — the surface must offer the
 *  page that fixes the cause instead of a retry button. `capacity` is included:
 *  the user can free a slot by closing another plugin view. */
export function isRetriablePluginViewFailure(code: PluginViewFailureCode | null): boolean {
  return code !== null && RETRIABLE_PLUGIN_VIEW_FAILURES.has(code);
}
/** Only failures that already consumed a native instance may latch: the latch
 *  exists to stop a mount/fail loop, never to hide a cause the user can fix. */
const LATCHED_PLUGIN_VIEW_FAILURES: ReadonlySet<PluginViewFailureCode> = new Set([
  'worker-stopped', 'init-timeout', 'runtime',
]);

/** A failure that carries why it happened, so the surface can localize a stable
 *  reason and stop offering a retry that cannot succeed. */
class PluginViewFailure extends Error {
  constructor(readonly code: PluginViewFailureCode, message: string) { super(message); }
}
function failure(code: PluginViewFailureCode, message: string): PluginViewFailure {
  return new PluginViewFailure(code, message);
}
function failureCode(error: unknown): PluginViewFailureCode {
  return error instanceof PluginViewFailure ? error.code : 'runtime';
}
/** `unavailable` states always carry both the message and its classification. */
function unavailableState(error: unknown): PluginViewState {
  return { status: 'unavailable', error: errorText(error), instanceId: null, code: failureCode(error) };
}

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function normalizeOcclusions(occlusions: PluginViewportRect[]): PluginViewportRect[] {
  if (!Array.isArray(occlusions) || occlusions.length > MAX_OCCLUSIONS) throw new Error('invalid plugin view occlusions');
  return occlusions.map((rect) => {
    if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)
      || rect.width < 0 || rect.height < 0 || rect.width > MAX_OCCLUSION_SIZE || rect.height > MAX_OCCLUSION_SIZE) {
      throw new Error('invalid plugin view occlusion rectangle');
    }
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });
}
function jsonBytes(value: unknown, maximum: number): number {
  return boundedPluginViewJson(value, maximum).bytes;
}
function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object required');
  return value as Record<string, unknown>;
}
function requireString(object: Record<string, unknown>, key: string, max = 128): string {
  const value = object[key];
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`invalid ${key}`);
  return value;
}
function preferenceFor(tab: TabItem): PluginViewPreference | null {
  if (tab.kind === 'plugin') return { pluginId: tab.pluginId, installGeneration: tab.installGeneration, viewId: tab.viewId };
  const state = useAppStore.getState();
  if (tab.kind !== 'serial') return null;
  const port = state.ports.find(item => item.id === tab.portId);
  return port ? port.displayView ?? null : state.config.portMeta.find(item => item.portId === tab.portId)?.displayView ?? null;
}
export function getTabViewPreference(tab: TabItem): PluginViewPreference | null { return preferenceFor(tab); }
export function isRawSerialDisplay(tab: TabItem | undefined): boolean {
  return tab?.kind === 'serial' && (!preferenceFor(tab) || getPluginViewState(tab.id).status === 'unavailable');
}
function eligible(preference: PluginViewPreference, portId: string | null, placement: PluginViewBinding['placement']): { plugin: PluginView; view: PluginViewDeclaration } {
  const config = useAppStore.getState().config.pluginConfigs.find(entry => entry.id === preference.pluginId);
  const plugin = getPluginViews().find(item => item.id === preference.pluginId && item.installGeneration === preference.installGeneration);
  // Precise reasons: the surface must be able to tell an install the user can fix
  // (re-enable/update) from one that can never work as remembered.
  if (!config) throw failure('plugin-missing', 'plugin is not installed');
  if (!config.enabled) throw failure('plugin-disabled', 'plugin is disabled');
  if (config.installGeneration !== preference.installGeneration) throw failure('install-changed', 'plugin installation changed');
  if (!plugin?.manifest) throw failure('plugin-missing', 'plugin manifest unavailable');
  if (!config.grantedPermissions.includes('ui:view')) throw failure('grant-missing', 'plugin requires ui:view');
  const view = plugin.manifest.ui?.views?.find(item => item.id === preference.viewId);
  if (!view) throw failure('view-missing', 'plugin does not declare this view');
  if (!view.placements.includes(placement)) throw failure('view-missing', 'plugin view placement unavailable');
  if (view.mode === 'trusted-web' && config.trustedWebGranted !== true) throw failure('trusted-web', 'trusted webpage requires explicit approval');
  if ((view.portBinding === 'required' || view.input !== 'none') && !portId) throw failure('port-binding', 'plugin view requires a port');
  if (view.portBinding === 'none' && portId) throw failure('port-binding', 'plugin view does not accept a port');
  if (portId) {
    const port = useAppStore.getState().ports.find(item => item.id === portId);
    if (!port) throw failure('port-unavailable', 'bound port unavailable');
    if (!view.modes.includes(port.mode ?? 'trx')) throw failure('port-mode', 'port mode unsupported by plugin view');
  }
  const inputPermission = inputPermissionFor(view);
  if (inputPermission && !config.grantedPermissions.includes(inputPermission)) throw failure('grant-missing', `plugin requires ${inputPermission}`);
  return { plugin, view };
}
/** The extra grant a view's input mode needs; `none` needs no input permission. */
function inputPermissionFor(view: PluginViewDeclaration): 'rx:bytes' | 'terminal:read' | null {
  return view.input === 'bytes' ? 'rx:bytes' : view.input === 'lines' ? 'terminal:read' : null;
}
/**
 * Resolve a remembered page descriptor against the install that is current now.
 *
 * A descriptor (`portMeta.displayView` for serial content, a plugin tab's
 * `installGeneration`) stores the install identity the page was chosen from.
 * Reinstalling the same plugin id replaces that identity, and the restore path
 * cannot ask the user to choose again — without re-pointing, the remembered page
 * is rejected forever: serial content silently falls back to the raw terminal and
 * a workspace tab stays a dead placeholder whose retry can never succeed.
 *
 * Re-pointing grants nothing by itself: it requires the current install to be
 * enabled, to hold every permission the view needs (ui:view, the input permission,
 * trusted-web consent) and to still declare the same view. A disabled, revoked,
 * uninstalled or changed install keeps the existing refusal, and every
 * placement/port/mode check still runs in `eligible` against the current manifest.
 */
type GenerationResolution =
  | { status: 'current' }
  | { status: 'resolved'; preference: PluginViewPreference }
  | { status: 'rejected'; code: PluginViewFailureCode; reason: string };

function reResolveInstallGeneration(preference: PluginViewPreference): GenerationResolution {
  const entry: PluginConfigEntry | undefined = useAppStore.getState().config.pluginConfigs.find(item => item.id === preference.pluginId);
  if (!entry) return { status: 'rejected', code: 'plugin-missing', reason: 'plugin is not installed' };
  if (entry.installGeneration === preference.installGeneration) return { status: 'current' };
  if (!entry.enabled) return { status: 'rejected', code: 'plugin-disabled', reason: 'current installation is disabled' };
  const declaration = getPluginViews()
    .find(item => item.id === preference.pluginId && item.installGeneration === entry.installGeneration)
    ?.manifest?.ui?.views?.find(item => item.id === preference.viewId);
  if (!declaration) return { status: 'rejected', code: 'view-missing', reason: 'current installation does not declare this view' };
  if (!entry.grantedPermissions.includes('ui:view')) return { status: 'rejected', code: 'grant-missing', reason: 'current installation lacks ui:view' };
  const inputPermission = inputPermissionFor(declaration);
  if (inputPermission && !entry.grantedPermissions.includes(inputPermission)) return { status: 'rejected', code: 'grant-missing', reason: `current installation lacks ${inputPermission}` };
  if (declaration.mode === 'trusted-web' && entry.trustedWebGranted !== true) return { status: 'rejected', code: 'trusted-web', reason: 'current installation lacks trusted-web consent' };
  return { status: 'resolved', preference: { ...preference, installGeneration: entry.installGeneration } };
}
/** Rejection reasons already reported, keyed by descriptor identity, so a page
 *  that stays rejected across every reconcile pass is logged exactly once. */
const reportedRejections = new Map<string, string>();
/** Persist a serial-content display view through the same CAS-safe chain the
 *  picker uses, including the "tab outlives its port" (portMeta) branch.
 *
 *  Both memory copies stay in step: `ports` is authoritative while the port is
 *  online, `config.portMeta` is the projection that survives an unplug or a
 *  restart and is what a later enumeration backfills from. Updating only one of
 *  them would let a stale install identity be read back from the other copy. */
function persistSerialDisplayView(portId: string, preference: PluginViewPreference | null): void {
  const store = useAppStore.getState();
  const port = store.ports.find(item => item.id === portId);
  const existing = store.config.portMeta.find(entry => entry.portId === portId);
  const entry: PortMetaEntry = port
    ? { portId, alias: port.alias, isHidden: port.isHidden, mode: port.mode, displayView: preference }
    : { portId, alias: existing?.alias, isHidden: existing?.isHidden ?? false, mode: existing?.mode, displayView: preference };
  store.setConfig({ portMeta: [...store.config.portMeta.filter(item => item.portId !== portId), entry] });
  if (port) {
    // Online port: the projection above is persisted by the existing port-meta
    // auto-save; the live entry is what the picker and surfaces read.
    store.updatePort(portId, { displayView: preference });
    return;
  }
  // The tab outlives its port (unplugged / not re-enumerated). `updatePort`
  // is a no-op then, so persist the choice in portMeta; the preference
  // survives until the port reappears and drives the picker immediately.
  const live = useAppStore.getState().ports;
  void saveCurrentPortMeta({
    entries: [...collectPortMeta(live), entry],
    presentIds: [...live.map(port => port.id), portId],
  }).catch((error) => console.debug('[pluginViewRuntime] persist display view failed:', error));
}
/** Converge remembered pages before any record work in this pass: a descriptor
 *  whose install identity was replaced is re-pointed at the reviewed current
 *  install, none is silently dropped. The store write re-queues reconcile, which
 *  then mounts the page against the current manifest.
 *
 *  A descriptor that cannot be re-pointed stays rejected (host placeholder / raw
 *  terminal) — and says why once, so "the page is gone after a reinstall" is
 *  diagnosable instead of invisible. */
function migrateRememberedPages(tabs: TabItem[]): boolean {
  let migrated = false;
  const present = new Set<string>();
  for (const tab of tabs) {
    if (tab.kind === 'plugin' && tab.remoteProfileId) continue;
    const stored = preferenceFor(tab);
    if (!stored) continue;
    const key = identity(tab, stored);
    present.add(key);
    const resolution = reResolveInstallGeneration(stored);
    if (resolution.status === 'current') continue;
    if (resolution.status === 'rejected') {
      if (reportedRejections.get(key) === resolution.reason) continue;
      reportedRejections.set(key, resolution.reason);
      console.warn(`[pluginViewRuntime] remembered page not restored: ${resolution.reason}`, {
        tabId: tab.id, pluginId: stored.pluginId, viewId: stored.viewId,
        storedGeneration: stored.installGeneration,
        currentGeneration: useAppStore.getState().config.pluginConfigs.find(item => item.id === stored.pluginId)?.installGeneration ?? null,
      });
      continue;
    }
    failures.delete(key);
    reportedRejections.delete(key);
    if (tab.kind === 'plugin') useAppStore.getState().migratePluginTabGeneration(tab.id, resolution.preference.installGeneration);
    else if (tab.kind === 'serial') persistSerialDisplayView(tab.portId, resolution.preference);
    migrated = true;
  }
  const slotConfigs: Array<{ slotId: string; active: boolean; key: 'rightDockView' | 'quickSendView'; preference: PluginViewPreference | null | undefined }> = [
    { slotId: RIGHT_DOCK_SLOT_ID, active: useSystemStore.getState().ui.rightDockOpen, key: 'rightDockView', preference: useAppStore.getState().config.rightDockView },
    { slotId: QUICK_SEND_SLOT_ID, active: quickSendPopoutActive, key: 'quickSendView', preference: useAppStore.getState().config.quickSendView },
  ];
  for (const slot of slotConfigs) {
    if (!slot.active || !slot.preference) continue;
    const boundPortId = slot.slotId === RIGHT_DOCK_SLOT_ID ? resolveRightDockBoundPortId(slot.preference) : null;
    const key = slotIdentity(slot.slotId, slot.preference, boundPortId, null);
    present.add(key);
    const resolution = reResolveInstallGeneration(slot.preference);
    if (resolution.status === 'current') continue;
    if (resolution.status === 'rejected') {
      if (reportedRejections.get(key) === resolution.reason) continue;
      reportedRejections.set(key, resolution.reason);
      console.warn(`[pluginViewRuntime] remembered slot not restored: ${resolution.reason}`, {
        slotId: slot.slotId, pluginId: slot.preference.pluginId, viewId: slot.preference.viewId,
        storedGeneration: slot.preference.installGeneration,
        currentGeneration: useAppStore.getState().config.pluginConfigs.find(item => item.id === slot.preference!.pluginId)?.installGeneration ?? null,
      });
      continue;
    }
    failures.delete(key);
    reportedRejections.delete(key);
    useAppStore.getState().setConfig({ [slot.key]: resolution.preference });
    void savePluginSlotPreference(slot.key).catch(error => console.debug(`[pluginViewRuntime] persist ${slot.key} failed:`, error));
    migrated = true;
  }
  // Closed tabs must not accumulate rejection bookkeeping for the whole session.
  for (const key of reportedRejections.keys()) if (!present.has(key)) reportedRejections.delete(key);
  return migrated;
}
export function getAvailablePluginViews(portId: string | null, placement: PluginViewBinding['placement']): Array<{ preference: PluginViewPreference; declaration: PluginViewDeclaration; pluginName: string }> {
  const result: Array<{ preference: PluginViewPreference; declaration: PluginViewDeclaration; pluginName: string }> = [];
  for (const plugin of getPluginViews()) for (const view of plugin.manifest?.ui?.views ?? []) {
    const preference = { pluginId: plugin.id, installGeneration: plugin.installGeneration, viewId: view.id };
    try { eligible(preference, portId, placement); result.push({ preference, declaration: view, pluginName: plugin.manifest!.name }); } catch { /* unavailable choices must not execute */ }
  }
  return result;
}
function isVirtualSlotId(id: string): boolean {
  return id === RIGHT_DOCK_SLOT_ID || id === QUICK_SEND_SLOT_ID;
}
function isOverlayBlockedFor(record: ViewRecord): boolean {
  return record.binding.hostWindow !== 'quick-send' && overlayBlocked;
}
function slotIdentity(
  slotId: string,
  preference: PluginViewPreference,
  boundPortId: string | null,
  remoteProfileId: string | null = null,
): string {
  return JSON.stringify([slotId, preference.pluginId, preference.installGeneration, preference.viewId, boundPortId, remoteProfileId]);
}
function resolveRightDockBoundPortId(preference: PluginViewPreference): string | null {
  const view = getPluginViews()
    .find(item => item.id === preference.pluginId && item.installGeneration === preference.installGeneration)
    ?.manifest?.ui?.views?.find(item => item.id === preference.viewId);
  if (view && (view.portBinding === 'required' || view.input !== 'none')) {
    return getActivePortId(useAppStore.getState());
  }
  return null;
}
function clearSlotFailures(slotId: string): void {
  for (const key of [...failures.keys()]) {
    try {
      const parts = JSON.parse(key) as unknown;
      if (Array.isArray(parts) && parts[0] === slotId) failures.delete(key);
    } catch { failures.delete(key); }
  }
}
function identity(tab: TabItem, preference: PluginViewPreference): string {
  return slotIdentity(tab.id, preference, getTabPortId(tab), tab.kind === 'plugin' ? (tab.remoteProfileId ?? null) : null);
}
function live(record: ViewRecord): boolean { return record.alive && records.get(record.binding.tabId) === record; }
function environment(record: ViewRecord): PluginViewEnvironment {
  const state = useAppStore.getState();
  return {
    theme: state.config.theme === 'light' ? 'light' : 'dark', language: state.config.language,
    fontFamily: state.config.uiFont, fontSize: state.config.uiFontSize, zoomPercent: state.config.uiScalePercent,
    visible: record.visible && !isOverlayBlockedFor(record), focused: state.activeTabId === record.binding.tabId,
    portStatus: record.binding.boundPortId ? state.ports.find(port => port.id === record.binding.boundPortId)?.status ?? 'disconnected' : null,
  };
}
function clearTimer(record: ViewRecord, key: 'readyTimer' | 'navigationReadyTimer' | 'ackTimer' | 'flushTimer' | 'workerReadyTimer'): void {
  clearTimeout(record[key] ?? undefined);
  record[key] = null;
}
/** A top-level navigation starts a fresh native document: retired transfers are
 *  rejected, the current retained model is kept, and init is replayed on ready. */
function beginDocument(record: ViewRecord, documentId: string): boolean {
  if (record.documentId === documentId) return false;
  // A transfer queued by the Worker before the first document existed must
  // survive this initial assignment; only an actual replacement cancels it.
  const previousDocument = record.documentId;
  const replacingDocument = previousDocument !== null;
  if (replacingDocument && record.usesWorker) {
    // A worker handler awaiting a multi-MiB UI transfer would otherwise retain
    // it forever; document authority releases the delivery and its bytes.
    (pluginHost.get(record.binding.pluginId) as ViewBinarySession | null)
      ?.cancelViewBinary?.(record.binding.viewInstanceId, previousDocument);
  }
  record.timeline?.dispose(); record.timeline = null;
  record.documentId = documentId;
  clearTimer(record, 'ackTimer');
  clearTimer(record, 'flushTimer');
  clearTimer(record, 'navigationReadyTimer');
  record.inFlight = null;
  record.latest = null;
  record.nativeReady = false;
  record.nativeInitializing = false;
  record.lastEnvironment = '';
  if (replacingDocument) {
    record.binarySender?.cancel('plugin view document changed');
    record.binarySender = null;
    record.binaryReceiver?.reset();
    record.binaryReceiver = null;
  }
  setState(record.binding.tabId, { status: 'loading', error: null, instanceId: record.binding.viewInstanceId, code: null });
  record.interactionDocumentRouted = false;
  if (record.usesWorker) {
    const session = pluginHost.get(record.binding.pluginId);
    if (session?.epoch === record.binding.workerEpoch) {
      record.interactionDocumentRouted = session.post({ type: 'view.document', payload: { instanceId: record.binding.viewInstanceId, documentId } });
    }
  }
  return true;
}
function binarySenderFor(record: ViewRecord): ViewBinarySender {
  if (!record.usesWorker) throw new Error('plugin view has no Worker binary peer');
  if (!record.binarySender) {
    record.binarySender = new ViewBinarySender({
      documentId: () => (live(record) ? record.documentId : null),
      ready: () => live(record) && record.nativeReady && record.documentId !== null,
      sendFast: !record.remote && typeof pluginViewService.stageBinary === 'function' ? async args => {
        try {
          await pluginViewService.stageBinary(record.binding.viewInstanceId, args.documentId, args.transferId, args.transferType, args.bytes);
          return true;
        } catch (error) {
          if (!live(record) || record.documentId !== args.documentId) throw error;
          console.debug('[pluginView] fast binary staging failed, falling back to chunked transport', error);
          return false;
        }
      } : undefined,
      send: message => pluginViewService.send(record.binding.viewInstanceId, message),
    }, { budget: viewBinaryBudget, owner: record.binding.pluginId });
  }
  return record.binarySender;
}

function acknowledgeUiBinary(record: ViewRecord, message: PluginNativeMessage, ok: boolean, error?: string): void {
  if (!record.documentId || message.documentId !== record.documentId) return;
  const ack: PluginViewHostMessage = {
    type: 'binary-ack', documentId: record.documentId,
    transferId: message.transferId, seq: message.seq, done: message.done === true, ok,
  };
  if (error) ack.error = error.slice(0, 2048);
  void pluginViewService.send(record.binding.viewInstanceId, ack).catch(cause => console.debug('[pluginView] binary ack', cause));
}
/** Receiver-side abort (idle/LRU): the page must learn its abandoned transfer
 *  did not complete, otherwise its sendBinary promise would wait an ACK forever. */
function acknowledgeBinaryAbort(record: ViewRecord, abort: ViewBinaryAbort): void {
  acknowledgeUiBinary(record, {
    instanceId: record.binding.viewInstanceId,
    type: 'binary',
    documentId: record.documentId ?? undefined,
    transferId: abort.transferId,
    seq: abort.seq,
    done: abort.done,
  }, false, abort.reason);
}
function binaryReceiverFor(record: ViewRecord): ViewBinaryReceiver {
  if (!record.binaryReceiver) {
    record.binaryReceiver = new ViewBinaryReceiver({
      budget: viewBinaryBudget, owner: record.binding.pluginId,
      abort: (abort) => acknowledgeBinaryAbort(record, abort),
    });
  }
  return record.binaryReceiver;
}
/** Trusted pages have no fixed ready deadline while loading, but a document that
 *  already finished navigating yet never reports `ready` must not stay loading
 *  forever: arm a generous watchdog only after a successful navigation. */
function armTrustedReadyWatchdog(record: ViewRecord, documentId: string): void {
  if (record.declaration.mode !== 'trusted-web' || record.nativeReady) return;
  clearTimer(record, 'navigationReadyTimer');
  record.navigationReadyTimer = setTimeout(() => {
    if (live(record) && record.documentId === documentId && !record.nativeReady) fail(record, failure('init-timeout', 'plugin UI did not become ready'));
  }, TRUSTED_READY_TIMEOUT_MS);
}
function handleUiInteraction(record: ViewRecord, documentId: string, message: PluginNativeMessage): void {
  const { requestId, interaction, messageType } = message;
  if (typeof requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)
    || (interaction !== 'action' && interaction !== 'preview')) throw new Error('invalid UI interaction receipt identity');
  const acknowledge = (status: PluginViewInteractionStatus): void => {
    if (!live(record) || record.documentId !== documentId) return;
    // A lost receipt is unknown to the caller, not a reason to retire the view.
    void pluginViewService.send(record.binding.viewInstanceId, { type: 'interaction-ack', documentId, requestId, status }).catch(() => {});
  };
  if (message.type === 'interaction-busy') { acknowledge('busy'); return; }
  if (typeof messageType !== 'string' || !messageType || messageType.length > 128) throw new Error('invalid UI message');
  if (record.remote) {
    if (!record.remote.remoteInstanceId) { acknowledge('unavailable'); return; }
    if (!record.nativeReady) { acknowledge('busy'); return; }
    const now = Date.now();
    record.interactionTokens = Math.min(32, record.interactionTokens + Math.max(0, now - record.interactionTime) * 0.03);
    record.interactionTime = now;
    if (record.interactionTokens < 1) { acknowledge('busy'); return; }
    record.interactionTokens--;
    jsonBytes(message.payload ?? null, 16 * 1024);
    const { profileId, remoteInstanceId } = record.remote;
    void controlService.remoteSendPluginViewInput({
      profileId,
      remoteInstanceId,
      kind: interaction,
      payload: { type: messageType, payload: message.payload ?? null },
    }).then(() => acknowledge('accepted'), () => acknowledge('unavailable'));
    return;
  }
  const worker = pluginHost.get(record.binding.pluginId);
  if (!record.usesWorker || !worker?.loaded || worker.epoch !== record.binding.workerEpoch || !record.interactionDocumentRouted) {
    acknowledge('unavailable'); return;
  }
  if (!record.nativeReady || !record.workerReady) { acknowledge('busy'); return; }
  const now = Date.now();
  record.interactionTokens = Math.min(32, record.interactionTokens + Math.max(0, now - record.interactionTime) * 0.03);
  record.interactionTime = now;
  if (record.interactionTokens < 1) { acknowledge('busy'); return; }
  record.interactionTokens--;
  jsonBytes(message.payload ?? null, 16 * 1024);
  const status = worker.postViewInteraction({ instanceId: message.instanceId, documentId, type: messageType, payload: message.payload },
    interaction === 'preview' ? () => {
      if (pluginHost.get(record.binding.pluginId) === worker && worker.epoch === record.binding.workerEpoch) acknowledge('accepted');
    } : undefined);
  if (interaction === 'action' || status !== 'accepted') acknowledge(status);
}
function retire(record: ViewRecord, reason: string | Error | null): void {
  if (!record.alive) return;
  record.timeline?.dispose(); record.timeline = null;
  record.alive = false;
  clearTimer(record, 'readyTimer'); clearTimer(record, 'ackTimer'); clearTimer(record, 'flushTimer');
  clearTimer(record, 'workerReadyTimer'); clearTimer(record, 'navigationReadyTimer');
  record.unsubscribeInput?.(); record.unsubscribeInput = null;
  if (record.remote) {
    record.remote.pollAbort.abort();
    record.remote.pendingBinaryChunks.length = 0;
    if (record.remote.remoteInstanceId) {
      void controlService.remoteClosePluginView(record.remote.profileId, record.remote.remoteInstanceId).catch(() => {});
    }
  }
  if (record.usesWorker && record.documentId) {
    (pluginHost.get(record.binding.pluginId) as ViewBinarySession | null)
      ?.cancelViewBinary?.(record.binding.viewInstanceId, record.documentId);
  }
  record.binarySender?.cancel('plugin view closed');
  record.binarySender = null;
  record.binaryReceiver?.reset();
  record.binaryReceiver = null;
  if (record.usesWorker) {
    const worker = pluginHost.get(record.binding.pluginId);
    if (worker?.loaded && !worker.post({ type: 'view.close', payload: { instanceId: record.binding.viewInstanceId, reason } })) {
      pluginHost.disable(record.binding.pluginId);
    }
  }
  records.delete(record.binding.tabId);
  record.retirement = pluginViewService.destroy(record.binding.viewInstanceId);
  void record.retirement.catch(error => console.debug('[pluginView] destroy', error));
  record.latest = null; record.retained = null; record.inFlight = null; record.documentId = null;
  if (reason) {
    const code = failureCode(reason);
    if (isVirtualSlotId(record.binding.tabId)) {
      const preference = record.binding.tabId === RIGHT_DOCK_SLOT_ID
        ? useAppStore.getState().config.rightDockView ?? null
        : useAppStore.getState().config.quickSendView ?? null;
      if (preference && LATCHED_PLUGIN_VIEW_FAILURES.has(code)) {
        failures.set(slotIdentity(record.binding.tabId, preference, record.binding.boundPortId, null), errorText(reason));
      }
    } else {
      const tab = useAppStore.getState().tabs.find(item => item.id === record.binding.tabId);
      const preference = tab && preferenceFor(tab);
      // Latch only failures that already consumed a native instance and could
      // immediately recur (mount/fail loop). A structural rejection is deterministic
      // given the current install, so reconcile re-evaluates it cheaply every pass —
      // latching it would mean re-enabling the plugin, re-granting the view or
      // freeing an instance slot could never bring the page back.
      if (tab && preference && LATCHED_PLUGIN_VIEW_FAILURES.has(code)) failures.set(identity(tab, preference), errorText(reason));
    }
    setState(record.binding.tabId, { status: 'unavailable', error: errorText(reason), instanceId: null, code });
  }
}
export function failPluginViewInstance(pluginId: string, instanceId: string, reason: string): void {
  const record = [...records.values()].find(item => item.binding.viewInstanceId === instanceId && item.binding.pluginId === pluginId);
  if (record) fail(record, reason);
}
function updateTimelineVisibility(record: ViewRecord): void {
  record.timeline?.setVisible(live(record) && record.nativeReady && record.workerReady && record.visible && !isOverlayBlockedFor(record));
}
function updateReadyState(record: ViewRecord): void {
  updateTimelineVisibility(record);
  if (live(record) && record.nativeReady && record.workerReady) {
    setState(record.binding.tabId, { status: 'ready', error: null, instanceId: record.binding.viewInstanceId, code: null });
  }
}
export function markPluginViewWorkerReady(pluginId: string, instanceId: string): void {
  const record = [...records.values()].find(item => item.binding.viewInstanceId === instanceId && item.binding.pluginId === pluginId);
  if (!record || !live(record) || !record.usesWorker) return;
  record.workerReady = true;
  clearTimer(record, 'workerReadyTimer');
  updateReadyState(record);
  void place(record).catch(error => fail(record, error));
  flush(record);
}
function fail(record: ViewRecord, error: unknown): void { if (live(record)) retire(record, error instanceof Error ? error : errorText(error)); }
function armAck(record: ViewRecord): void {
  clearTimer(record, 'ackTimer');
  if (record.inFlight && record.visible && !isOverlayBlockedFor(record)) record.ackTimer = setTimeout(() => fail(record, failure('runtime', 'plugin UI did not acknowledge state')), 5000);
}
async function sendEnvironment(record: ViewRecord): Promise<void> {
  if (!live(record) || !record.nativeReady || !record.documentId) return;
  const documentId = record.documentId;
  const next = environment(record);
  const signature = JSON.stringify(next);
  if (record.lastEnvironment === signature) return;
  record.lastEnvironment = signature;
  try {
    await pluginViewService.send(record.binding.viewInstanceId, { type: 'environment', documentId, environment: next });
  } catch (error) {
    // A navigation can retire this document while the native send is in flight;
    // that is not a failure of the replacement document.
    if (live(record) && record.documentId === documentId) throw error;
  }
}
function pendingBytes(pluginId: string): number {
  let total = 0;
  for (const record of records.values()) if (record.binding.pluginId === pluginId) total += (record.latest?.bytes ?? 0) + (record.inFlight?.bytes ?? 0);
  return total;
}
function flush(record: ViewRecord): void {
  if ((!record.usesWorker && !record.remote) || !live(record) || !record.nativeReady || !record.workerReady || !record.visible || isOverlayBlockedFor(record) || record.inFlight || !record.latest || !record.documentId) return;
  const remaining = 34 - (Date.now() - record.lastSentAt);
  if (remaining > 0) {
    if (record.flushTimer === null) record.flushTimer = setTimeout(() => { record.flushTimer = null; flush(record); }, remaining);
    return;
  }
  const next = record.latest; record.latest = null;
  const revision = ++record.revision;
  record.inFlight = { revision, bytes: next.bytes }; record.lastSentAt = Date.now();
  armAck(record);
  const documentId = record.documentId;
  void pluginViewService.send(record.binding.viewInstanceId, { type: 'state', documentId, revision, snapshot: next.snapshot })
    .catch(error => { if (live(record) && record.documentId === documentId) fail(record, error); });
}
async function createRecordForTarget(
  target: {
    id: string;
    placement: PluginViewBinding['placement'];
    boundPortId: string | null;
    hostWindow?: 'main' | 'quick-send';
  },
  preference: PluginViewPreference,
  view: PluginViewDeclaration,
  plugin: PluginView,
): Promise<void> {
  const usesWorker = view.worker !== false && (plugin.manifest?.entry?.length ?? 0) > 0;
  const worker = usesWorker ? pluginHost.get(preference.pluginId) : null;
  if (usesWorker && !worker?.loaded) {
    // Worker is restarting/disabled: never leave a stale `ready` state with a
    // dead instance id (the stock terminal would stay hidden). Reconcile runs
    // again when the session starts. Independent local pages never wait here.
    setState(target.id, unavailableState(failure('worker-unavailable', 'plugin Worker unavailable')));
    return;
  }
  if (records.size >= MAX_ALL || [...records.values()].filter(record => record.binding.pluginId === preference.pluginId).length >= MAX_PER_PLUGIN) {
    // No latch: closing another plugin view frees a slot and the next pass mounts
    // this page. Retrying is still offered by the surface.
    setState(target.id, unavailableState(failure('capacity', 'plugin view instance capacity exceeded'))); return;
  }
  const tabSessionId = tabSessions.get(target.id) ?? crypto.randomUUID(); tabSessions.set(target.id, tabSessionId);
  const portId = target.boundPortId;
  const binding: PluginViewBinding = {
    ...preference,
    tabId: target.id,
    placement: target.placement,
    boundPortId: portId,
    portMode: portId ? useAppStore.getState().ports.find(port => port.id === portId)?.mode ?? 'trx' : null,
    ...(target.hostWindow ? { hostWindow: target.hostWindow } : {}),
    tabSessionId,
    viewInstanceId: crypto.randomUUID(),
    workerEpoch: usesWorker ? worker!.epoch : 0,
    streamEpoch: 0,
  };
  const initialQuickSend = target.id === QUICK_SEND_SLOT_ID ? pendingQuickSendPlacement : null;
  const record: ViewRecord = {
    binding,
    declaration: view,
    usesWorker,
    documentId: null,
    binarySender: null,
    binaryReceiver: null,
    timeline: null,
    alive: true,
    nativeCreated: false,
    nativeReady: false,
    nativeInitializing: false,
    workerReady: !usesWorker,
    retirement: null,
    visible: initialQuickSend?.visible ?? false,
    rect: initialQuickSend?.rect ?? null,
    ...(initialQuickSend?.occlusions ? { occlusions: initialQuickSend.occlusions } : {}),
    layoutRevision: 0,
    revision: 0,
    inFlight: null,
    latest: null,
    retained: null,
    readyTimer: null,
    navigationReadyTimer: null,
    workerReadyTimer: null,
    ackTimer: null,
    flushTimer: null,
    lastSentAt: 0,
    unsubscribeInput: null,
    interactionTokens: 32,
    interactionTime: Date.now(),
    interactionDocumentRouted: false,
    lastEnvironment: '',
  };
  records.set(target.id, record); setState(target.id, { status: 'loading', error: null, instanceId: binding.viewInstanceId, code: null });
  try {
    await pluginViewService.create(binding);
    if (!live(record)) { await pluginViewService.destroy(binding.viewInstanceId); return; }
    record.nativeCreated = true;
    // Trusted local documents may legitimately take as long as they need; a
    // genuine native load/process failure still arrives as a native error.
    if (!record.nativeReady && !record.nativeInitializing && view.mode !== 'trusted-web') record.readyTimer = setTimeout(() => fail(record, failure('init-timeout', 'plugin UI initialization timed out')), 5000);
    if (usesWorker) {
      if (!worker!.post({ type: 'view.open', payload: { context: binding, params: openParams.get(target.id) ?? null, documentId: record.documentId } })) throw new Error('plugin Worker control capacity exceeded');
      if (!record.workerReady) record.workerReadyTimer = window.setTimeout(() => fail(record, failure('init-timeout', 'plugin parser initialization timed out')), 10000);
      record.unsubscribeInput = subscribePluginViewInput(binding, view.input, {
        onInput: (batch, streamEpoch, gapBefore) => {
          if (!live(record) || worker!.epoch !== binding.workerEpoch) return false;
          if (binding.streamEpoch !== streamEpoch) record.timeline?.updateSourceGeneration(streamEpoch);
          binding.streamEpoch = streamEpoch;
          return worker!.post({ type: 'view.input', payload: { instanceId: binding.viewInstanceId, streamEpoch, gapBefore, batch } });
        },
        onDiscontinuity: (reason, streamEpoch) => { if (binding.streamEpoch !== streamEpoch) record.timeline?.updateSourceGeneration(streamEpoch); binding.streamEpoch = streamEpoch; worker!.post({ type: 'view.discontinuity', payload: { instanceId: binding.viewInstanceId, reason, streamEpoch } }); },
        onStatus: (status, streamEpoch) => { if (binding.streamEpoch !== streamEpoch) record.timeline?.updateSourceGeneration(streamEpoch); binding.streamEpoch = streamEpoch; worker!.post({ type: 'view.status', payload: { instanceId: binding.viewInstanceId, status, streamEpoch } }); },
      });
    }
    if (record.rect) await place(record);
  } catch (error) { fail(record, error); }
}
async function createRecord(tab: TabItem, preference: PluginViewPreference, view: PluginViewDeclaration, plugin: PluginView): Promise<void> {
  return createRecordForTarget(
    {
      id: tab.id,
      placement: tab.kind === 'serial' ? 'serial-content' : 'workspace-tab',
      boundPortId: getTabPortId(tab),
    },
    preference,
    view,
    plugin,
  );
}

async function handleRemoteArtifactPick(
  record: ViewRecord,
  profileId: string,
  remoteInstanceId: string,
  payload: unknown,
): Promise<void> {
  const obj = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  const requestId = typeof obj.requestId === 'string' ? obj.requestId : '';
  if (!requestId) return;
  const opts = obj.options && typeof obj.options === 'object' && !Array.isArray(obj.options)
    ? obj.options as { title?: unknown; filters?: unknown }
    : {};
  const title = typeof opts.title === 'string' ? opts.title : undefined;
  const filters = Array.isArray(opts.filters)
    ? opts.filters.filter((f): f is { name: string; extensions: string[] } =>
      !!f && typeof f === 'object' && typeof (f as { name?: unknown }).name === 'string' &&
      Array.isArray((f as { extensions?: unknown }).extensions) &&
      (f as { extensions: unknown[] }).extensions.every(ext => typeof ext === 'string'))
    : undefined;
  try {
    const artifact = await controlService.remotePickAndUploadArtifact({ profileId, title, filters });
    await controlService.remoteSendPluginViewInput({
      profileId,
      remoteInstanceId,
      kind: 'artifact-picked',
      payload: { requestId, artifact },
    });
  } catch (error) {
    if (!live(record)) return;
    await controlService.remoteSendPluginViewInput({
      profileId,
      remoteInstanceId,
      kind: 'artifact-picked',
      payload: { requestId, artifact: null, error: errorText(error) },
    }).catch(() => {});
  }
}

async function pollRemoteEvents(record: ViewRecord): Promise<void> {
  const remote = record.remote;
  if (!remote || !remote.remoteInstanceId) return;
  const { profileId, remoteInstanceId, pollAbort } = remote;
  let afterSeq: number | undefined;
  let consecutiveErrors = 0;

  while (live(record) && !pollAbort.signal.aborted) {
    try {
      const page = await controlService.remotePollPluginViewEvents({
        profileId,
        remoteInstanceId,
        afterSeq,
        waitMs: 800,
      });
      consecutiveErrors = 0;
      if (!live(record) || pollAbort.signal.aborted) break;

      for (const ev of page.events) {
        if (!live(record) || pollAbort.signal.aborted) break;
        if (ev.kind === 'state') {
          const obj = ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
            ? ev.payload as { snapshot?: unknown }
            : null;
          const snapshot = obj && 'snapshot' in obj ? obj.snapshot : ev.payload;
          const normalized = boundedPluginViewJson(snapshot, MAX_SNAPSHOT_BYTES);
          record.retained = { snapshot: normalized.value, bytes: normalized.bytes };
          record.latest = record.retained;
          flush(record);
        } else if (ev.kind === 'binary') {
          const obj = ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
            ? ev.payload as { transferId?: unknown; transferType?: unknown; seq?: unknown; done?: unknown; data?: unknown }
            : null;
          if (obj && typeof obj.transferId === 'string' && typeof obj.transferType === 'string' &&
            typeof obj.seq === 'number' && typeof obj.done === 'boolean' && typeof obj.data === 'string') {
            const chunkMsg: PluginViewHostMessage = {
              type: 'binary-chunk',
              documentId: record.documentId ?? '',
              transferId: obj.transferId,
              transferType: obj.transferType,
              seq: obj.seq,
              done: obj.done,
              data: obj.data,
            };
            if (record.nativeReady && record.documentId) {
              void pluginViewService.send(record.binding.viewInstanceId, chunkMsg).catch(error => {
                if (live(record)) fail(record, error);
              });
            } else {
              remote.pendingBinaryChunks.push(chunkMsg);
            }
          }
        } else if (ev.kind === 'pick-artifact') {
          void handleRemoteArtifactPick(record, profileId, remoteInstanceId, ev.payload);
        } else if (ev.kind === 'error') {
          const obj = ev.payload && typeof ev.payload === 'object' ? ev.payload as { error?: unknown } : null;
          fail(record, typeof obj?.error === 'string' ? obj.error : 'remote plugin view failed');
          return;
        } else if (ev.kind === 'closed') {
          fail(record, failure('runtime', 'remote plugin view closed'));
          return;
        }
      }

      afterSeq = page.nextSeq;
      if (page.closed) {
        fail(record, failure('runtime', 'remote plugin view closed'));
        return;
      }
    } catch (error) {
      if (!live(record) || pollAbort.signal.aborted) break;
      consecutiveErrors++;
      if (consecutiveErrors >= 3) {
        fail(record, error);
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
    }
  }
}

async function createRemoteRecord(tab: PluginTabItem): Promise<void> {
  const profileId = tab.remoteProfileId;
  if (!profileId) return;
  if (records.size >= MAX_ALL || [...records.values()].filter(record => record.binding.pluginId === tab.pluginId).length >= MAX_PER_PLUGIN) {
    setState(tab.id, unavailableState(failure('capacity', 'plugin view instance capacity exceeded')));
    return;
  }
  const tabSessionId = tabSessions.get(tab.id) ?? crypto.randomUUID();
  tabSessions.set(tab.id, tabSessionId);
  const portId = tab.boundPortId;
  const binding: PluginViewBinding = {
    pluginId: tab.pluginId,
    installGeneration: tab.installGeneration,
    viewId: tab.viewId,
    tabId: tab.id,
    placement: 'workspace-tab',
    boundPortId: portId,
    portMode: portId ? useAppStore.getState().ports.find(port => port.id === portId)?.mode ?? 'trx' : null,
    tabSessionId,
    viewInstanceId: crypto.randomUUID(),
    workerEpoch: 1,
    streamEpoch: 0,
  };
  const declaration: PluginViewDeclaration = {
    id: tab.viewId,
    label: tab.title,
    entry: 'ui.js',
    mode: 'isolated',
    worker: true,
    styles: [],
    assets: [],
    modes: ['trx', 'tty'],
    input: 'none',
    placements: ['workspace-tab'],
    portBinding: 'optional',
    restoreOnStartup: false,
  };
  const remoteState: RemoteViewRecordState = {
    profileId,
    remoteInstanceId: null,
    pollAbort: new AbortController(),
    pendingBinaryChunks: [],
  };
  const record: ViewRecord = {
    binding,
    declaration,
    usesWorker: false,
    remote: remoteState,
    documentId: null,
    binarySender: null,
    binaryReceiver: null,
    timeline: null,
    alive: true,
    nativeCreated: false,
    nativeReady: false,
    nativeInitializing: false,
    workerReady: true,
    retirement: null,
    visible: false,
    rect: null,
    layoutRevision: 0,
    revision: 0,
    inFlight: null,
    latest: null,
    retained: null,
    readyTimer: null,
    navigationReadyTimer: null,
    workerReadyTimer: null,
    ackTimer: null,
    flushTimer: null,
    lastSentAt: 0,
    unsubscribeInput: null,
    interactionTokens: 32,
    interactionTime: Date.now(),
    interactionDocumentRouted: false,
    lastEnvironment: '',
  };
  records.set(tab.id, record);
  setState(tab.id, { status: 'loading', error: null, instanceId: binding.viewInstanceId, code: null });

  try {
    const sessionDto = await controlService.remoteOpenPluginView({
      profileId,
      pluginId: tab.pluginId,
      viewId: tab.viewId,
      boundPortId: portId,
      params: openParams.get(tab.id) ?? null,
    });
    if (!live(record) || remoteState.pollAbort.signal.aborted) {
      void controlService.remoteClosePluginView(profileId, sessionDto.remoteInstanceId).catch(() => {});
      return;
    }
    remoteState.remoteInstanceId = sessionDto.remoteInstanceId;
    await pluginViewService.createProjected(binding, sessionDto);
    if (!live(record) || remoteState.pollAbort.signal.aborted) {
      await pluginViewService.destroy(binding.viewInstanceId);
      return;
    }
    record.nativeCreated = true;
    if (!record.nativeReady && !record.nativeInitializing) {
      record.readyTimer = setTimeout(() => fail(record, failure('init-timeout', 'plugin UI initialization timed out')), 5000);
    }
    if (record.rect) await place(record);
    void pollRemoteEvents(record);
  } catch (error) {
    fail(record, error);
  }
}
function queueReconcile(): void {
  if (!started || reconcileQueued) return;
  reconcileQueued = true;
  queueMicrotask(() => { reconcileQueued = false; reconcile(); });
}
function reconcile(): void {
  if (!started || !nativeUnlisten || !useSystemStore.getState().ui.configReady) return;
  const state = useAppStore.getState();
  // A remembered page whose install identity was replaced is re-pointed at the
  // current reviewed install first; the store write re-queues this pass, which
  // then mounts the page against the current manifest.
  if (migrateRememberedPages(state.tabs)) return;
  const slotTargets: Array<{
    slotId: string;
    preference: PluginViewPreference;
    placement: 'right-dock' | 'quick-send-panel';
    hostWindow: 'main' | 'quick-send';
    boundPortId: string | null;
  }> = [];
  if (useSystemStore.getState().ui.rightDockOpen && state.config.rightDockView) {
    slotTargets.push({
      slotId: RIGHT_DOCK_SLOT_ID,
      preference: state.config.rightDockView,
      placement: 'right-dock',
      hostWindow: 'main',
      boundPortId: resolveRightDockBoundPortId(state.config.rightDockView),
    });
  }
  if (quickSendPopoutActive && state.config.quickSendView) {
    slotTargets.push({
      slotId: QUICK_SEND_SLOT_ID,
      preference: state.config.quickSendView,
      placement: 'quick-send-panel',
      hostWindow: 'quick-send',
      boundPortId: null,
    });
  }
  const activeIds = new Set([...state.tabs.map(tab => tab.id), ...slotTargets.map(target => target.slotId)]);
  for (const record of [...records.values()]) {
    if (isVirtualSlotId(record.binding.tabId)) {
      const target = slotTargets.find(item => item.slotId === record.binding.tabId);
      if (!target) { retire(record, null); continue; }
      try {
        eligible(target.preference, target.boundPortId, target.placement);
        if (slotIdentity(target.slotId, target.preference, target.boundPortId, null) !==
          slotIdentity(record.binding.tabId, record.binding, record.binding.boundPortId, null)) {
          retire(record, null);
          continue;
        }
        if (record.usesWorker) {
          const worker = pluginHost.get(target.preference.pluginId);
          if (!worker?.loaded || worker.epoch !== record.binding.workerEpoch) { retire(record, failure('worker-stopped', 'plugin Worker stopped')); continue; }
        }
        void sendEnvironment(record).catch(error => fail(record, error));
      } catch (error) { fail(record, error); }
      continue;
    }
    const tab = state.tabs.find(item => item.id === record.binding.tabId);
    const preference = tab && preferenceFor(tab);
    if (!tab || !preference) { retire(record, null); continue; }
    try {
      if (tab.kind === 'plugin' && tab.remoteProfileId) {
        if (!record.remote || identity(tab, preference) !== JSON.stringify([record.binding.tabId, record.binding.pluginId, record.binding.installGeneration, record.binding.viewId, record.binding.boundPortId, record.remote.profileId])) {
          retire(record, null);
          continue;
        }
        void sendEnvironment(record).catch(error => fail(record, error));
        continue;
      }
      const placement = tab.kind === 'serial' ? 'serial-content' : 'workspace-tab';
      eligible(preference, getTabPortId(tab), placement);
      if (identity(tab, preference) !== JSON.stringify([record.binding.tabId, record.binding.pluginId, record.binding.installGeneration, record.binding.viewId, record.binding.boundPortId, null])) { retire(record, null); continue; }
      if (record.usesWorker) {
        const worker = pluginHost.get(preference.pluginId);
        if (!worker?.loaded || worker.epoch !== record.binding.workerEpoch) { retire(record, failure('worker-stopped', 'plugin Worker stopped')); continue; }
      }
      void sendEnvironment(record).catch(error => fail(record, error));
    } catch (error) { fail(record, error); }
  }
  for (const tabId of [...tabSessions.keys()]) if (!activeIds.has(tabId)) { tabSessions.delete(tabId); openParams.delete(tabId); }
  const liveIdentityKeys = new Set([
    ...state.tabs.flatMap(tab => { const preference = preferenceFor(tab); return preference ? [identity(tab, preference)] : []; }),
    ...slotTargets.map(target => slotIdentity(target.slotId, target.preference, target.boundPortId, null)),
  ]);
  for (const key of failures.keys()) if (!liveIdentityKeys.has(key)) failures.delete(key);
  let removed = false;
  for (const tabId of Object.keys(states)) if (!activeIds.has(tabId)) { const copy = { ...states }; delete copy[tabId]; states = copy; removed = true; }
  if (removed) emit();
  for (const tab of state.tabs) {
    const preference = preferenceFor(tab);
    if (!preference || records.has(tab.id)) continue;
    const key = identity(tab, preference);
    if (failures.has(key)) continue;
    if (tab.kind === 'plugin' && tab.remoteProfileId) {
      void createRemoteRecord(tab);
      continue;
    }
    try {
      const { plugin, view } = eligible(preference, getTabPortId(tab), tab.kind === 'serial' ? 'serial-content' : 'workspace-tab');
      if (tab.kind === 'plugin' && !openParams.has(tab.id) && !view.restoreOnStartup) throw failure('view-missing', 'plugin view cannot restore automatically');
      void createRecord(tab, preference, view, plugin);
    } catch (error) {
      setState(tab.id, unavailableState(error));
    }
  }
  for (const target of slotTargets) {
    if (records.has(target.slotId)) continue;
    const key = slotIdentity(target.slotId, target.preference, target.boundPortId, null);
    if (failures.has(key)) continue;
    try {
      const { plugin, view } = eligible(target.preference, target.boundPortId, target.placement);
      void createRecordForTarget(
        { id: target.slotId, placement: target.placement, boundPortId: target.boundPortId, hostWindow: target.hostWindow },
        target.preference,
        view,
        plugin,
      );
    } catch (error) {
      setState(target.slotId, unavailableState(error));
    }
  }
}
async function place(record: ViewRecord): Promise<void> {
  if (!live(record) || !record.nativeCreated || !record.rect) return;
  const occlusions = record.binding.hostWindow === 'quick-send' ? (record.occlusions ?? []) : currentOcclusions;
  await pluginViewService.update(
    record.binding.viewInstanceId,
    modalInputBlocked && record.binding.hostWindow !== 'quick-send' ? { ...record.rect, inputBlocked: true } : record.rect,
    record.visible && !isOverlayBlockedFor(record) && record.nativeReady && record.workerReady,
    ++record.layoutRevision,
    occlusions,
  );
}
export function placePluginView(tabId: string, rect: PluginViewRect, visible: boolean): void {
  const record = records.get(tabId);
  if (!record) return;
  const wasVisible = record.visible; record.rect = rect; record.visible = visible;
  updateTimelineVisibility(record);
  if (!visible) clearTimer(record, 'ackTimer');
  else if (!wasVisible) {
    if (record.retained) record.latest = record.retained;
    armAck(record); flush(record);
  }
  void place(record).catch(error => fail(record, error));
  void sendEnvironment(record).catch(error => fail(record, error));
}
export function placeQuickSendPluginView(rect: PluginViewRect, visible: boolean, occlusions?: PluginViewportRect[]): void {
  const normalized = occlusions !== undefined ? normalizeOcclusions(occlusions) : undefined;
  if (quickSendPopoutActive) {
    pendingQuickSendPlacement = { rect, visible, ...(normalized !== undefined ? { occlusions: normalized } : {}) };
  }
  const record = records.get(QUICK_SEND_SLOT_ID);
  if (!record) return;
  if (normalized !== undefined) record.occlusions = normalized;
  placePluginView(QUICK_SEND_SLOT_ID, rect, visible);
}
export async function suppressPluginViews(suppressed: boolean, occlusions: PluginViewportRect[] = [], inputBlocked = false): Promise<void> {
  currentOcclusions = normalizeOcclusions(occlusions);
  overlayBlocked = suppressed;
  modalInputBlocked = inputBlocked;
  await Promise.all([...records.values()]
    .filter(record => record.binding.hostWindow !== 'quick-send')
    .map(async record => {
      updateTimelineVisibility(record);
      if (suppressed) clearTimer(record, 'ackTimer'); else { armAck(record); flush(record); }
      try { await place(record); await sendEnvironment(record); } catch (error) {
        fail(record, error);
        // A failed visibility or exclusion update cannot authorize host overlays until the child is destroyed.
        await record.retirement;
      }
    }));
}
export function retryPluginView(tabId: string): void {
  if (isVirtualSlotId(tabId)) {
    const preference = tabId === RIGHT_DOCK_SLOT_ID
      ? useAppStore.getState().config.rightDockView ?? null
      : useAppStore.getState().config.quickSendView ?? null;
    if (!preference) return;
    clearSlotFailures(tabId);
    const record = records.get(tabId);
    if (record) retire(record, null);
    queueReconcile();
    return;
  }
  const tab = useAppStore.getState().tabs.find(item => item.id === tabId); const preference = tab && preferenceFor(tab);
  if (!tab || !preference) return;
  failures.delete(identity(tab, preference)); const record = records.get(tabId); if (record) retire(record, null);
  queueReconcile();
}
export function selectRightDockView(preference: PluginViewPreference | null): void {
  const record = records.get(RIGHT_DOCK_SLOT_ID);
  if (record) retire(record, null);
  clearSlotFailures(RIGHT_DOCK_SLOT_ID);
  useAppStore.getState().setConfig({ rightDockView: preference });
  void savePluginSlotPreference('rightDockView').catch(error => console.debug('[pluginViewRuntime] persist rightDockView failed:', error));
  if (preference !== null) {
    useSystemStore.getState().setUIState({ rightDockOpen: true });
  } else {
    setState(RIGHT_DOCK_SLOT_ID, EMPTY_STATE);
  }
  queueReconcile();
}
export function selectQuickSendView(preference: PluginViewPreference | null): void {
  const record = records.get(QUICK_SEND_SLOT_ID);
  if (record) retire(record, null);
  clearSlotFailures(QUICK_SEND_SLOT_ID);
  useAppStore.getState().setConfig({ quickSendView: preference });
  void savePluginSlotPreference('quickSendView').catch(error => console.debug('[pluginViewRuntime] persist quickSendView failed:', error));
  if (preference === null) {
    setState(QUICK_SEND_SLOT_ID, EMPTY_STATE);
  }
  queueReconcile();
}
export function setQuickSendPopoutActive(active: boolean): void {
  quickSendPopoutActive = active;
  if (!active) {
    pendingQuickSendPlacement = null;
    const record = records.get(QUICK_SEND_SLOT_ID);
    if (record) retire(record, null);
  }
  queueReconcile();
}
/** Reload installed code: retire that plugin's native pages and remount open
 *  tabs against the current snapshot. Independent HTML pages remount too. */
export function reloadPluginViews(pluginId: string): void {
  for (const record of [...records.values()]) if (record.binding.pluginId === pluginId) retire(record, null);
  for (const key of [...failures.keys()]) {
    try {
      const parts = JSON.parse(key) as unknown;
      if (Array.isArray(parts) && parts[1] === pluginId) failures.delete(key);
    } catch { failures.delete(key); }
  }
  queueReconcile();
}
export function selectSerialPluginView(tabId: string, preference: PluginViewPreference | null): void {
  const tab = useAppStore.getState().tabs.find(item => item.id === tabId);
  if (tab?.kind !== 'serial') throw new Error('serial tab required');
  if (preference) {
    eligible(preference, tab.portId, 'serial-content');
    const candidates = useAppStore.getState().tabs.filter(item => item.id !== tabId).flatMap(item => {
      const selected = preferenceFor(item); return selected ? [selected] : [];
    });
    if (candidates.length >= MAX_ALL || candidates.filter(item => item.pluginId === preference.pluginId).length >= MAX_PER_PLUGIN) throw new Error('plugin view instance capacity exceeded');
  }
  const record = records.get(tabId); if (record) retire(record, null);
  if (preference) failures.delete(identity(tab, preference));
  persistSerialDisplayView(tab.portId, preference);
  queueReconcile();
  if (!preference) setState(tabId, EMPTY_STATE);
}
function openKey(pluginId: string, generation: string, viewId: string, portId: string | null, instanceKey: string): string { return JSON.stringify([pluginId, generation, viewId, portId, instanceKey]); }
function rateLimitView(pluginId: string): void {
  const now = Date.now();
  const rate = viewRates.get(pluginId) ?? { tokens: 60, time: now };
  rate.tokens = Math.min(60, rate.tokens + (now - rate.time) / 8); // ~120/s
  rate.time = now;
  if (rate.tokens < 1) throw new Error('plugin view publish rate exceeded');
  rate.tokens--;
  viewRates.set(pluginId, rate);
}
function rateLimit(pluginId: string): void {
  const now = Date.now(); const rate = rates.get(pluginId) ?? { tokens: 4, time: now };
  rate.tokens = Math.min(4, rate.tokens + (now - rate.time) / 500); rate.time = now;
  if (rate.tokens < 1) throw new Error('plugin tab action rate exceeded');
  rate.tokens--; rates.set(pluginId, rate);
}
function currentPlugin(pluginId: string, requireTabs = true): PluginView {
  const plugin = getPluginViews().find(item => item.id === pluginId);
  const config = useAppStore.getState().config.pluginConfigs.find(item => item.id === pluginId);
  if (!plugin?.manifest || !config?.enabled || config.installGeneration !== plugin.installGeneration) throw new Error('plugin unavailable');
  if (!config.grantedPermissions.includes('ui:view') || (requireTabs && !config.grantedPermissions.includes('ui:tabs'))) throw new Error('plugin tab permission denied');
  return plugin;
}
export function issuePluginActionToken(pluginId: string, portId: string | null, paneId: string): string | undefined {
  const config = useAppStore.getState().config.pluginConfigs.find(item => item.id === pluginId);
  if (!config?.enabled) return undefined;
  const now = Date.now(); for (const [token, action] of actionTokens) if (action.expires <= now) actionTokens.delete(token);
  if (actionTokens.size >= 128) return undefined;
  const token = crypto.randomUUID(); actionTokens.set(token, { pluginId, generation: config.installGeneration, portId, paneId, expires: now + 5000 }); return token;
}
function consumeToken(plugin: PluginView, token: unknown, portId: string | null): string {
  if (typeof token !== 'string') throw new Error('foreground activation requires a user action');
  const action = actionTokens.get(token); actionTokens.delete(token);
  if (!action || action.pluginId !== plugin.id || action.generation !== plugin.installGeneration || action.expires < Date.now() || (action.portId && action.portId !== portId)) throw new Error('user action expired or scope mismatch');
  return action.paneId;
}
function openTabFor(pluginId: string, options: PluginTabOpenOptions, user: boolean): { tabId: string; created: boolean; state: PluginViewState['status'] } {
  const plugin = currentPlugin(pluginId, !user); rateLimit(pluginId);
  const viewId = typeof options.viewId === 'string' && options.viewId.trim() && options.viewId.length <= 128 ? options.viewId : (() => { throw new Error('invalid viewId'); })();
  const portId = options.portId ?? null;
  if (portId !== null && (typeof portId !== 'string' || !portId.trim())) throw new Error('invalid portId');
  const instanceKey = options.instanceKey ?? 'default';
  if (typeof instanceKey !== 'string' || !instanceKey.trim() || instanceKey.length > 128) throw new Error('invalid instanceKey');
  if (options.activation !== undefined && options.activation !== 'background' && options.activation !== 'foreground') throw new Error('invalid activation');
  const initialParams = options.params === undefined ? null : boundedPluginViewJson(options.params, 16 * 1024).value;
  const preference = { pluginId, installGeneration: plugin.installGeneration, viewId };
  const { view } = eligible(preference, portId, 'workspace-tab');
  const activate = user || options.activation === 'foreground';
  const sourcePane = user ? useAppStore.getState().focusedPaneId : activate ? consumeToken(plugin, options.actionToken, portId) : collectLeaves(useAppStore.getState().paneTree)[0]?.id;
  const key = openKey(pluginId, plugin.installGeneration, viewId, portId, instanceKey);
  const closed = dismissed.get(pluginId);
  if (!user && !activate && (closed?.has(key) || (closed?.size ?? 0) >= 128)) throw new Error('plugin tab dismissed by user');
  if (user || activate) closed?.delete(key);
  const state = useAppStore.getState();
  const existing = state.tabs.find(tab => tab.kind === 'plugin' && openKey(tab.pluginId, tab.installGeneration, tab.viewId, tab.boundPortId, tab.instanceKey) === key);
  if (existing) { if (activate) state.setActiveTab(existing.id); return { tabId: existing.id, created: false, state: getPluginViewState(existing.id).status }; }
  const ownCount = state.tabs.filter(tab => tab.kind === 'plugin' && tab.pluginId === pluginId).length;
  const allCount = state.tabs.filter(tab => tab.kind === 'plugin').length;
  const serialPreferences = state.tabs.filter(tab => tab.kind === 'serial' && preferenceFor(tab));
  const declaredCount = allCount + serialPreferences.length;
  const ownDeclaredCount = ownCount + serialPreferences.filter(tab => preferenceFor(tab)?.pluginId === pluginId).length;
  if (ownDeclaredCount >= MAX_PER_PLUGIN || declaredCount >= MAX_ALL) throw new Error('plugin tab capacity exceeded');
  const paneId = sourcePane && findLeafById(state.paneTree, sourcePane) ? sourcePane : collectLeaves(state.paneTree)[0]?.id;
  const tabId = state.addPluginTab({ kind: 'plugin', pluginId, installGeneration: plugin.installGeneration, viewId, boundPortId: portId, instanceKey, restoreOnStartup: view.restoreOnStartup, title: view.label }, { paneId, activate });
  openParams.set(tabId, initialParams); queueReconcile();
  return { tabId, created: true, state: 'loading' };
}
export function openPluginTabForUser(preference: PluginViewPreference, portId: string | null, instanceKey?: string): string {
  const plugin = currentPlugin(preference.pluginId, false);
  if (plugin.installGeneration !== preference.installGeneration) throw new Error('plugin installation changed');
  let selectedInstanceKey = instanceKey;
  if (selectedInstanceKey === undefined) {
    const state = useAppStore.getState();
    const matching = state.tabs.filter(tab => tab.kind === 'plugin'
      && tab.pluginId === preference.pluginId
      && tab.installGeneration === preference.installGeneration
      && tab.viewId === preference.viewId
      && tab.boundPortId === portId);
    const existing = matching.find(tab => tab.id === state.activeTabId) ?? matching[0];
    selectedInstanceKey = existing?.kind === 'plugin' ? existing.instanceKey : 'default';
  }
  return openTabFor(preference.pluginId, { viewId: preference.viewId, portId, instanceKey: selectedInstanceKey }, true).tabId;
}

export function openRemotePluginViewTab(options: RemotePluginViewOpenOptions): string {
  const boundPortId = options.boundPortId ?? null;
  const state = useAppStore.getState();
  const existing = state.tabs.find(
    (tab): tab is PluginTabItem =>
      tab.kind === 'plugin'
      && tab.remoteProfileId === options.profileId
      && tab.pluginId === options.pluginId
      && tab.viewId === options.viewId
      && tab.boundPortId === boundPortId,
  );
  if (existing) {
    state.setActiveTab(existing.id);
    return existing.id;
  }

  const ownCount = state.tabs.filter(tab => tab.kind === 'plugin' && tab.pluginId === options.pluginId).length;
  const allCount = state.tabs.filter(tab => tab.kind === 'plugin').length;
  const serialPreferences = state.tabs.filter(tab => tab.kind === 'serial' && preferenceFor(tab));
  const declaredCount = allCount + serialPreferences.length;
  const ownDeclaredCount = ownCount + serialPreferences.filter(tab => preferenceFor(tab)?.pluginId === options.pluginId).length;
  if (ownDeclaredCount >= MAX_PER_PLUGIN || declaredCount >= MAX_ALL) {
    throw new Error('plugin tab capacity exceeded');
  }

  const paneId = findLeafById(state.paneTree, state.focusedPaneId)?.id ?? collectLeaves(state.paneTree)[0]?.id;
  const tabId = state.addPluginTab({
    kind: 'plugin',
    pluginId: options.pluginId,
    installGeneration: options.installGeneration,
    viewId: options.viewId,
    boundPortId,
    instanceKey: `remote:${options.profileId}`,
    restoreOnStartup: false,
    title: options.label,
    remoteProfileId: options.profileId,
    remoteHostLabel: options.hostLabel,
    remotePluginName: options.pluginName,
  }, { paneId, activate: true });

  const initialParams = options.params === undefined ? null : boundedPluginViewJson(options.params, 16 * 1024).value;
  openParams.set(tabId, initialParams);
  queueReconcile();
  return tabId;
}
export function dismissPluginTab(tabId: string): void {
  const tab = useAppStore.getState().tabs.find(item => item.id === tabId);
  if (tab?.kind === 'plugin') {
    const set = dismissed.get(tab.pluginId) ?? new Set<string>();
    if (set.size < 128) set.add(openKey(tab.pluginId, tab.installGeneration, tab.viewId, tab.boundPortId, tab.instanceKey));
    dismissed.set(tab.pluginId, set);
  }
  const record = records.get(tabId); if (record) retire(record, null);
  openParams.delete(tabId);
}
function ownedTab(pluginId: string, args: unknown): TabItem {
  const object = requireObject(args); const tabId = requireString(object, 'tabId');
  const tab = useAppStore.getState().tabs.find(item => item.id === tabId);
  const plugin = currentPlugin(pluginId);
  if (tab?.kind !== 'plugin' || tab.pluginId !== pluginId || tab.installGeneration !== plugin.installGeneration) throw new Error('plugin tab ownership denied');
  return tab;
}
function ownedRecord(pluginId: string, args: unknown): { record: ViewRecord; object: Record<string, unknown> } {
  const object = requireObject(args); const instanceId = requireString(object, 'instanceId');
  const record = [...records.values()].find(item => item.binding.viewInstanceId === instanceId);
  if (!record || !live(record) || record.binding.pluginId !== pluginId) throw new Error('plugin view session expired');
  const slotActive = record.binding.tabId === RIGHT_DOCK_SLOT_ID
    ? useSystemStore.getState().ui.rightDockOpen && !!useAppStore.getState().config.rightDockView
    : record.binding.tabId === QUICK_SEND_SLOT_ID
      ? quickSendPopoutActive && !!useAppStore.getState().config.quickSendView
      : useAppStore.getState().tabs.some(item => item.id === record.binding.tabId);
  if (!slotActive) throw new Error('plugin view tab closed');
  eligible(record.binding, record.binding.boundPortId, record.binding.placement);
  if (record.usesWorker && pluginHost.get(pluginId)?.epoch !== record.binding.workerEpoch) throw new Error('plugin Worker changed');
  return { record, object };
}
export async function executePluginViewApi(pluginId: string, op: string, args: unknown, manifest: PluginManifestView | null, beforeSend?: () => void): Promise<unknown> {
  if (op === 'tabs.open') return openTabFor(pluginId, requireObject(args) as unknown as PluginTabOpenOptions, false);
  if (op === 'tabs.list') { currentPlugin(pluginId); return useAppStore.getState().tabs.filter(tab => tab.kind === 'plugin' && tab.pluginId === pluginId).map(tab => ({ tabId: tab.id, title: tab.title, portId: getTabPortId(tab), state: getPluginViewState(tab.id).status })); }
  if (op.startsWith('tabs.')) {
    const tab = ownedTab(pluginId, args); const object = requireObject(args); rateLimit(pluginId);
    if (op === 'tabs.activate') { consumeToken(currentPlugin(pluginId), object.actionToken, getTabPortId(tab)); useAppStore.getState().setActiveTab(tab.id); return null; }
    if (op === 'tabs.close') {
      if (tab.isPinned) throw new Error('pinned tab requires user close');
      const portId = getTabPortId(tab);
      dismissPluginTab(tab.id); useAppStore.getState().closeTab(tab.id);
      if (portId) releaseUnusedPortState(portId);
      return null;
    }
    if (op === 'tabs.setTitle') { useAppStore.getState().setTabTitle(tab.id, requireString(object, 'title')); return null; }
    throw new Error('unknown plugin tab operation');
  }
  const { record, object } = ownedRecord(pluginId, args);
  if (op === 'view.bindLocalService' || op === 'view.unbindLocalService') {
    if (!record.usesWorker || record.remote) throw new Error('local service requires a local Worker view');
    const serviceId = requireString(object, 'serviceId', 64);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(serviceId)) throw new Error('invalid service id');
    if (op === 'view.unbindLocalService') {
      beforeSend?.();
      await pluginViewService.unbindLocalService(record.binding.viewInstanceId, serviceId);
      beforeSend?.();
      return null;
    }
    if (!useAppStore.getState().config.pluginConfigs.find(entry => entry.id === pluginId)?.grantedPermissions.includes('shell:execute')) throw new Error('shell:execute required');
    const { port, token, allowedMethods } = object;
    if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('invalid service port');
    if (token !== undefined && (typeof token !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(token))) throw new Error('invalid service token');
    if (allowedMethods !== undefined && (!Array.isArray(allowedMethods) || !allowedMethods.length || allowedMethods.some(method => typeof method !== 'string' || !['GET','POST','PUT','DELETE','HEAD','PATCH'].includes(method)))) throw new Error('invalid service methods');
    beforeSend?.();
    await pluginViewService.bindLocalService(record.binding.viewInstanceId, { serviceId, port, token: token as string | undefined, allowedMethods: allowedMethods as string[] | undefined });
    beforeSend?.();
    return null;
  }
  if (op === 'view.sendBinary') {
    if (!record.usesWorker) throw new Error('plugin view has no Worker binary peer');
    const type = requireString(object, 'type', 128);
    if (object.documentId != null && object.documentId !== record.documentId) throw new Error('plugin view document changed');
    if (!(object.bytes instanceof Uint8Array) && !(object.bytes instanceof ArrayBuffer)) throw new Error('invalid binary view bytes');
    // RPC bytes already belong to this window: avoid retaining both the cloned
    // request and a second full sender copy while waiting for page ACKs.
    const sending = binarySenderFor(record).send(type, object.bytes, true);
    object.bytes = null;
    return sending;
  }
  if (op === 'view.publish') {
    if (!record.usesWorker) throw new Error('plugin view has no Worker binary peer');
    // Validate/parse before the frame throttle: bound the CPU spent on snapshots
    // that the 34ms flush would coalesce away anyway.
    rateLimitView(pluginId);
    const normalized = boundedPluginViewJson(object.snapshot, MAX_SNAPSHOT_BYTES);
    if (pendingBytes(pluginId) - (record.latest?.bytes ?? 0) + normalized.bytes > MAX_PLUGIN_PENDING_BYTES) throw new Error('plugin UI pending capacity exceeded');
    record.retained = { snapshot: normalized.value, bytes: normalized.bytes };
    record.latest = record.retained; flush(record); return null;
  }
  if (op === 'view.sendSerial') {
    const portId = record.binding.boundPortId; if (!portId) throw new Error('view has no bound port');
    const authorizeSend = (): void => {
      beforeSend?.();
      ownedRecord(pluginId, args);
      const config = useAppStore.getState().config.pluginConfigs.find(entry => entry.id === pluginId);
      if (!config?.grantedPermissions.includes('serial:send')) throw new Error('plugin requires serial:send');
      const denied = checkPortScope(manifest, portId); if (denied) throw new Error(denied);
    };
    authorizeSend();
    const data = requireString(object, 'data', 65536);
    const bytesWritten = await sendToPort(portId, data, object.isHex === true, typeof object.lineEnding === 'string' ? object.lineEnding : 'None', true, authorizeSend);
    return { bytesWritten };
  }
  if (op === 'view.pickClientArtifact') {
    const rawOptions = object.options && typeof object.options === 'object' && !Array.isArray(object.options)
      ? object.options as Record<string, unknown>
      : {};
    const title = typeof rawOptions.title === 'string' ? rawOptions.title.slice(0, 256) : undefined;
    const filters = Array.isArray(rawOptions.filters)
      ? rawOptions.filters.filter((f): f is { name: string; extensions: string[] } =>
        !!f && typeof f === 'object' && !Array.isArray(f) &&
        typeof (f as { name?: unknown }).name === 'string' &&
        Array.isArray((f as { extensions?: unknown }).extensions) &&
        (f as { extensions: unknown[] }).extensions.every(ext => typeof ext === 'string')).slice(0, 32)
      : undefined;
    const releaseDialog = acquirePluginDialog(pluginId);
    try {
      const staged = await controlService.pluginPickLocalArtifact({ pluginId, title, filters });
      beforeSend?.();
      return staged;
    } finally {
      releaseDialog();
    }
  }
  throw new Error('unknown plugin view operation');
}
async function handleNative(message: PluginNativeMessage): Promise<void> {
  const record = [...records.values()].find(item => item.binding.viewInstanceId === message.instanceId);
  if (!record || !live(record)) return;
  try {
    if (!record.remote) ownedRecord(record.binding.pluginId, { instanceId: message.instanceId });
    const documentId = typeof message.documentId === 'string' && message.documentId ? message.documentId : null;
    if (message.type === 'document') {
      if (documentId) beginDocument(record, documentId);
      return;
    }
    if (message.type === 'ready') {
      if (!documentId) throw new Error('plugin UI ready without a document identity');
      // The native `document` announcement is the authority once a document is
      // known; a delayed ready from a replaced document must not take over.
      if (record.documentId === null) beginDocument(record, documentId);
      else if (record.documentId !== documentId) return;
      if (record.nativeReady || record.nativeInitializing) return;
      record.nativeInitializing = true;
      clearTimer(record, 'readyTimer');
      clearTimer(record, 'navigationReadyTimer');
      const initialEnvironment = environment(record);
      record.lastEnvironment = JSON.stringify(initialEnvironment);
      try {
        await pluginViewService.send(message.instanceId, { type: 'init', documentId, context: record.binding, environment: initialEnvironment });
      } catch (error) {
        if (live(record) && record.documentId === documentId) throw error;
        return;
      }
      if (!live(record) || record.documentId !== documentId) return;
      record.nativeReady = true;
      record.nativeInitializing = false;
      if (record.retained) record.latest = record.retained;
      updateReadyState(record);
      await place(record);
      await sendEnvironment(record);
      flush(record);
      record.binarySender?.pump();
      if (record.remote && record.remote.pendingBinaryChunks.length > 0) {
        const queued = record.remote.pendingBinaryChunks.splice(0);
        for (const chunk of queued) {
          void pluginViewService.send(record.binding.viewInstanceId, { ...chunk, documentId }).catch(error => {
            if (live(record) && record.documentId === documentId) fail(record, error);
          });
        }
      }
      return;
    }
    // Process failures can surface before the first document exists; they are
    // not a stale document event and must still retire the broken instance.
    if (message.type === 'error' && !documentId) { fail(record, message.error ?? 'plugin UI failed'); return; }
    // Every later event is scoped to the document that was initialized above;
    // ACKs, page messages and binary chunks from a replaced document are stale.
    if (!documentId || documentId !== record.documentId) return;
    if (message.type === 'navigation-complete') { armTrustedReadyWatchdog(record, documentId); return; }
    if (message.type === 'timeline') {
      // Native has already supplied/checked document+instance identity. This
      // path is deliberately independent of usesWorker, state ACK and binary.
      if (!record.timeline) record.timeline = new PluginTimeline({
        binding: record.binding, declaration: record.declaration, documentId,
        send: control => pluginViewService.send(record.binding.viewInstanceId, control),
      });
      updateTimelineVisibility(record);
      record.timeline.receive(message.payload);
      return;
    }
    if (message.type === 'ack') {
      if (!record.nativeReady || record.inFlight?.revision !== message.revision) return;
      clearTimer(record, 'ackTimer'); record.inFlight = null; flush(record);
    } else if (message.type === 'error') fail(record, message.error ?? 'plugin UI failed');
    else if (message.type === 'focus') {
      if (
        record.visible &&
        !isOverlayBlockedFor(record) &&
        !modalInputBlocked &&
        (record.binding.placement === 'serial-content' || record.binding.placement === 'workspace-tab')
      ) {
        useAppStore.getState().setActiveTab(record.binding.tabId);
      }
    }
    else if (message.type === 'message' || message.type === 'interaction-busy') handleUiInteraction(record, documentId, message);
    else if (message.type === 'binary') {
      if (!record.nativeReady) return;
      if (typeof message.transferId !== 'string' || typeof message.seq !== 'number' || typeof message.done !== 'boolean'
        || typeof message.transferType !== 'string' || typeof message.data !== 'string') return;
      if (record.remote) {
        if (!record.remote.remoteInstanceId) {
          acknowledgeUiBinary(record, message, false, 'remote view not ready');
          return;
        }
        const { profileId, remoteInstanceId } = record.remote;
        void controlService.remoteSendPluginViewInput({
          profileId,
          remoteInstanceId,
          kind: 'binary',
          payload: {
            transferId: message.transferId,
            transferType: message.transferType,
            seq: message.seq,
            done: message.done,
            data: message.data,
          },
        }).then(() => {
          if (live(record) && record.documentId === documentId) acknowledgeUiBinary(record, message, true);
        }, (error) => {
          if (live(record) && record.documentId === documentId) acknowledgeUiBinary(record, message, false, errorText(error));
        });
        return;
      }
      if (!record.usesWorker) { acknowledgeUiBinary(record, message, false, 'plugin view has no Worker binary peer'); return; }
      const receiver = binaryReceiverFor(record);
      const received = receiver.push({
        documentId, transferId: message.transferId, transferType: message.transferType,
        seq: message.seq, done: message.done, data: message.data,
      });
      if (received.kind === 'error') { acknowledgeUiBinary(record, message, false, received.error); return; }
      if (received.kind === 'buffered') { acknowledgeUiBinary(record, message, true); return; }
      const worker = pluginHost.get(record.binding.pluginId) as ViewBinarySession | null;
      if (!worker?.postViewBinary || worker.epoch !== record.binding.workerEpoch) {
        received.release();
        acknowledgeUiBinary(record, message, false, 'plugin Worker changed');
        return;
      }
      try {
        await worker.postViewBinary({ instanceId: record.binding.viewInstanceId, documentId, transferId: message.transferId, type: received.transferType, bytes: received.bytes });
        if (live(record) && record.documentId === documentId) acknowledgeUiBinary(record, message, true);
      } catch (error) {
        if (live(record) && record.documentId === documentId) acknowledgeUiBinary(record, message, false, errorText(error));
      } finally { received.release(); }
    } else if (message.type === 'binary-ack') {
      if (typeof message.transferId !== 'string' || typeof message.seq !== 'number') return;
      record.binarySender?.acknowledge({
        documentId, transferId: message.transferId, seq: message.seq, done: message.done === true,
        ok: message.ok === true, error: typeof message.error === 'string' ? message.error : undefined,
      });
    }
  } catch (error) { fail(record, error); }
}
export function startPluginViewRuntime(): () => void {
  if (started) throw new Error('plugin view runtime already started');
  started = true;
  const generation = ++runtimeGeneration;
  const unsubscribers = [subscribePluginWorkerViewLifecycle((pluginId, instanceId, error) => {
    if (error !== undefined) failPluginViewInstance(pluginId, instanceId, error);
    else markPluginViewWorkerReady(pluginId, instanceId);
  }), subscribePluginViews(queueReconcile), subscribePluginSessions(queueReconcile), useAppStore.subscribe((state, previous) => {
    if (state.tabs !== previous.tabs || state.ports !== previous.ports || state.config !== previous.config || state.activeTabId !== previous.activeTabId) queueReconcile();
  }), useSystemStore.subscribe((state, previous) => {
    if (state.ui.configReady !== previous.ui.configReady || state.ui.rightDockOpen !== previous.ui.rightDockOpen) queueReconcile();
  })];
  void pluginViewService.onMessage(message => {
    if (started && runtimeGeneration === generation) void handleNative(message);
  }).then(unlisten => {
    if (started && runtimeGeneration === generation) { nativeUnlisten = unlisten; queueReconcile(); } else unlisten();
  }).catch(error => { console.error('[pluginView] event listener', error); });
  return () => {
    if (!started || runtimeGeneration !== generation) return;
    started = false; for (const unsubscribe of unsubscribers) unsubscribe(); nativeUnlisten?.(); nativeUnlisten = null;
    for (const record of [...records.values()]) retire(record, null);
    overlayBlocked = false; modalInputBlocked = false; currentOcclusions = []; quickSendPopoutActive = false; pendingQuickSendPlacement = null;
    states = {}; failures.clear(); tabSessions.clear(); openParams.clear(); dismissed.clear(); rates.clear(); actionTokens.clear(); reportedRejections.clear(); emit();
  };
}
