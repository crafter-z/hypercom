export type PluginViewInput = 'bytes' | 'lines' | 'none';
export type PluginViewPlacement = 'serial-content' | 'workspace-tab' | 'right-dock' | 'quick-send-panel';

export interface PluginViewDeclaration {
  id: string;
  label: string;
  entry: string;
  mode?: 'isolated' | 'trusted-web';
  /** `false` marks a trusted local page that runs without a Worker session. */
  worker?: boolean;
  styles: string[];
  assets: string[];
  modes: Array<'trx' | 'tty'>;
  input: PluginViewInput;
  placements: PluginViewPlacement[];
  portBinding: 'required' | 'optional' | 'none';
  restoreOnStartup: boolean;
}

export interface PluginViewPreference {
  pluginId: string;
  installGeneration: string;
  viewId: string;
}

export interface PluginViewBinding extends PluginViewPreference {
  tabId: string;
  placement: PluginViewPlacement;
  boundPortId: string | null;
  portMode: 'trx' | 'tty' | null;
  hostWindow?: 'main' | 'quick-send';
  tabSessionId: string;
  viewInstanceId: string;
  /** 0 means an independent local page: no Worker peer for this document. */
  workerEpoch: number;
  streamEpoch: number;
}

export interface PluginViewEnvironment {
  theme: 'dark' | 'light';
  language: string;
  fontFamily: string;
  fontSize: number;
  zoomPercent: number;
  visible: boolean;
  focused: boolean;
  portStatus: string | null;
}

export interface PluginViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PluginViewRect extends PluginViewportRect {
  zoomPercent: number;
  /** Host modal: keep the native child painting but reject background input. */
  inputBlocked?: boolean;
}

/** Native -> frontend view event. Every document-scoped event carries the
 *  current `documentId`; `document` announces a new top-level document, and
 *  `navigation-complete` reports that the document finished loading (used for
 *  the trusted-web ready watchdog). */
export interface PluginNativeMessage {
  instanceId: string;
  type: 'ready' | 'ack' | 'message' | 'interaction-busy' | 'focus' | 'error' | 'document' | 'navigation-complete' | 'binary' | 'binary-ack' | 'timeline';
  documentId?: string;
  revision?: number;
  messageType?: string;
  requestId?: string;
  interaction?: 'action' | 'preview';
  payload?: unknown;
  error?: string;
  transferId?: string;
  transferType?: string;
  seq?: number;
  done?: boolean;
  /** Base64-encoded raw chunk bytes (maximum 8 KiB per chunk). */
  data?: string;
  ok?: boolean;
}

/** Host -> native view message. Binary chunks never pass through the bounded
 *  realtime state JSON; each envelope carries at most 8 KiB of raw bytes. */
export interface PluginViewHostMessage {
  type: 'init' | 'state' | 'environment' | 'interaction-ack' | 'binary-chunk' | 'binary-ready' | 'binary-ack' | 'timeline-seek' | 'timeline-cancel';
  documentId: string;
  byteLength?: number;
  context?: PluginViewBinding;
  environment?: PluginViewEnvironment;
  revision?: number;
  snapshot?: unknown;
  /** Independent, bounded timeline control, never a model snapshot. */
  timeline?: PluginTimelineSeek;
  capabilityGeneration?: string;
  requestId?: string;
  status?: PluginViewInteractionStatus;
  transferId?: string;
  transferType?: string;
  seq?: number;
  done?: boolean;
  data?: string;
  ok?: boolean;
  error?: string;
}

export type PluginViewInteractionStatus = 'accepted' | 'busy' | 'unavailable' | 'unknown';
export interface PluginViewInteractionPayload {
  instanceId: string;
  documentId: string;
  type: string;
  payload: unknown;
}

export type PluginTimelineStatus = 'exact' | 'nearest' | 'before-range' | 'after-range' | 'no-time' | 'filtered' | 'held' | 'loading' | 'unsupported';
export interface PluginTimelineAnchor { timeMs: number; recordKey?: string }
export interface PluginTimelineResult { status: PluginTimelineStatus; actualTimeMs?: number; recordKey?: string }
export interface PluginTimelineRegistration {
  version: 1;
  clock: { kind: 'bound-input' } | { kind: 'custom'; id: string };
  capabilities: { preview: 'bounded' | 'commit-only'; canDrive: boolean };
}
export interface PluginTimelineAvailability {
  available: boolean;
  range?: { startMs: number; endMs: number };
}
/** All identities here are assigned by the host, not supplied on register. */
export interface PluginTimelineSeek {
  requestId: string;
  capabilityGeneration: string;
  groupId: string;
  navigationEpoch: number;
  gestureId: string;
  requestSeq: number;
  mappingRevision: number;
  participantGeneration: number;
  sourceGeneration: number;
  timeMs: number;
  phase: 'preview' | 'commit';
  align: 'center';
}

/** Raw bytes used by the bidirectional binary channel (256 MiB per transfer). */
export type PluginViewBinaryBytes = Uint8Array | ArrayBuffer;

export interface PluginTabOpenOptions {
  viewId: string;
  portId?: string | null;
  instanceKey?: string;
  params?: unknown;
  activation?: 'background' | 'foreground';
  actionToken?: string;
}

export interface RemotePluginViewOpenOptions {
  profileId: string;
  hostLabel: string;
  pluginId: string;
  pluginName: string;
  installGeneration: string;
  viewId: string;
  label: string;
  boundPortId?: string | null;
  params?: unknown;
}

/** Why a plugin view could not be shown. Kept separate from the message so the
 *  UI can localize a stable reason and know whether retrying can ever help. */
export type PluginViewFailureCode =
  | 'plugin-missing'
  | 'plugin-disabled'
  | 'install-changed'
  | 'view-missing'
  | 'grant-missing'
  | 'trusted-web'
  | 'port-binding'
  | 'port-unavailable'
  | 'port-mode'
  | 'worker-unavailable'
  | 'worker-stopped'
  | 'init-timeout'
  | 'capacity'
  | 'runtime';

export interface PluginViewState {
  status: 'loading' | 'ready' | 'unavailable';
  error: string | null;
  instanceId: string | null;
  /** Only meaningful while `unavailable`; null while loading or ready. */
  code: PluginViewFailureCode | null;
}

/** Retrying only helps when the outcome can change: transient runtime failures, a
 *  worker that may restart, or capacity the user can free by closing another view.
 *  A changed install, missing grant/consent, dropped view or wrong port binding is
 *  authoritative state — the same attempt would fail every time. */
export const RETRIABLE_PLUGIN_VIEW_FAILURES: ReadonlySet<PluginViewFailureCode> = new Set([
  'worker-unavailable', 'worker-stopped', 'init-timeout', 'capacity', 'runtime',
]);

export interface PluginViewLocalServiceOptions { serviceId: string; port: number; token?: string; allowedMethods?: string[] }
