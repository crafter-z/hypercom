import { suppressPluginViews } from './pluginViewRuntime';
import type { PluginViewportRect } from '../types/pluginViews';

type OverlayRect = PluginViewportRect;
const cutouts = new Map<object, OverlayRect>();

const overlaySelector = '.modal-overlay:not([data-plugin-view-cutout]), .context-menu:not([data-plugin-view-cutout]), .notify-panel:not([data-plugin-view-cutout]), .tab-drag-overlay';
const resizeHandleSelector = '.pane-resize-handle, .operation-panel-resize-handle, .sidebar-resize-handle, .right-dock-resize-handle';
let activeGuards = 0;
let modalCount = 0;
let overlayCount = 0;
let dragActive = false;
let sequence = 0;
let observedLayout = '';
interface Layout { key: string; blocked: boolean; occlusions: OverlayRect[]; inputBlocked: boolean }
let desiredLayout: Layout | null = null;
let suppressionPending: Promise<void> | null = null;

function update(): Promise<void> {
  const blocked = activeGuards > 0 || overlayCount > 0 || dragActive || document.hidden || cutouts.size > 64;
  const occlusions = cutouts.size <= 64 ? [...cutouts.values()] : [];
  const inputBlocked = modalCount > 0;
  const layout = JSON.stringify([blocked, occlusions, inputBlocked]);
  desiredLayout = { key: layout, blocked, occlusions, inputBlocked };
  if (layout === observedLayout) return suppressionPending ?? Promise.resolve();
  // Keep the latest layout across rapid open/resize/close transitions. Clear
  // the pending slot inside the drain so no update can join a settled promise.
  if (!suppressionPending) suppressionPending = drain(sequence);
  return suppressionPending;
}

async function drain(lifetime: number): Promise<void> {
  try {
    while (desiredLayout && desiredLayout.key !== observedLayout) {
      const next: Layout = desiredLayout;
      try {
        await suppressPluginViews(next.blocked, next.occlusions, next.inputBlocked);
      } catch (error) {
        if (lifetime !== sequence) return;
        observedLayout = '';
        if (desiredLayout?.key !== next.key) continue;
        throw error;
      }
      if (lifetime !== sequence) return;
      observedLayout = next.key;
    }
  } finally {
    if (lifetime === sequence) suppressionPending = null;
  }
}

function updateObservedOverlay(): void {
  void update().catch(error => console.error('[pluginView] overlay suppression', error));
}

/** Await either a full hide or a native input/paint cutout before showing host UI. */
export function acquirePluginViewOverlay(rect?: OverlayRect, modal = false): {
  ready: Promise<void>; updateRect: (rect: OverlayRect) => Promise<void>; release: () => void;
} {
  const key = {};
  if (rect) cutouts.set(key, rect); else activeGuards++;
  if (modal) modalCount++;
  const ready = update();
  let released = false;
  return {
    ready,
    updateRect: next => {
      if (released || !rect) return suppressionPending ?? Promise.resolve();
      cutouts.set(key, next);
      return update();
    },
    release: () => {
      if (released) return;
      released = true;
      if (modal) modalCount--;
      if (rect) cutouts.delete(key); else activeGuards--;
      updateObservedOverlay();
    },
  };
}

/** Catch host-local overlays and pointer drags; explicit overlay components use the handshake above. */
export function startPluginViewOverlayGuard(): () => void {
  const refresh = () => {
    overlayCount = document.querySelectorAll(overlaySelector).length;
    updateObservedOverlay();
  };
  const observer = new MutationObserver(refresh);
  observer.observe(document.body, { childList: true, subtree: true });
  const down = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const handle = target.closest(resizeHandleSelector);
    if (handle) {
      try {
        (handle as Element & { setPointerCapture?: (pointerId: number) => void }).setPointerCapture?.(event.pointerId);
      } catch {
        // Synthetic events or unattached elements may not support pointer capture.
      }
      dragActive = true; updateObservedOverlay();
    }
  };
  const up = () => {
    if (!dragActive) return;
    dragActive = false; updateObservedOverlay();
  };
  const move = (event: PointerEvent | MouseEvent) => {
    if (dragActive && (event.buttons & 1) === 0) {
      dragActive = false; updateObservedOverlay();
    }
  };
  const visibility = () => {
    if (document.hidden) dragActive = false;
    updateObservedOverlay();
  };
  const focus = () => {
    if (dragActive) dragActive = false;
    updateObservedOverlay();
  };
  document.addEventListener('pointerdown', down, true);
  document.addEventListener('pointerup', up, true);
  document.addEventListener('pointercancel', up, true);
  document.addEventListener('lostpointercapture', up, true);
  document.addEventListener('pointermove', move, true);
  document.addEventListener('mousemove', move, true);
  window.addEventListener('blur', up);
  window.addEventListener('focus', focus);
  document.addEventListener('visibilitychange', visibility);
  refresh();
  const lifetime = sequence;
  return () => {
    observer.disconnect(); document.removeEventListener('pointerdown', down, true);
    document.removeEventListener('pointerup', up, true); document.removeEventListener('pointercancel', up, true);
    document.removeEventListener('lostpointercapture', up, true);
    document.removeEventListener('pointermove', move, true);
    document.removeEventListener('mousemove', move, true);
    window.removeEventListener('blur', up);
    window.removeEventListener('focus', focus);
    document.removeEventListener('visibilitychange', visibility);
    if (sequence === lifetime) {
      sequence++;
      overlayCount = 0; dragActive = false; observedLayout = '';
      desiredLayout = null; suppressionPending = null;
    }
  };
}
