import { suppressPluginViews } from './pluginViewRuntime';
import type { PluginViewportRect } from '../types/pluginViews';

type OverlayRect = PluginViewportRect;
const cutouts = new Map<object, OverlayRect>();

const overlaySelector = '.modal-overlay, .context-menu:not([data-plugin-view-cutout]), .notify-panel, .tab-drag-overlay';
const resizeHandleSelector = '.pane-resize-handle, .operation-panel-resize-handle, .sidebar-resize-handle, .right-dock-resize-handle';
let activeGuards = 0;
let overlayCount = 0;
let dragActive = false;
let sequence = 0;
let observedLayout = '';
let desiredLayout: { key: string; blocked: boolean; occlusions: OverlayRect[] } | null = null;
let suppressionPending: Promise<void> | null = null;

function update(): Promise<void> {
  const blocked = activeGuards > 0 || overlayCount > 0 || dragActive || document.hidden || cutouts.size > 64;
  const occlusions = cutouts.size <= 64 ? [...cutouts.values()] : [];
  const layout = JSON.stringify([blocked, occlusions]);
  desiredLayout = { key: layout, blocked, occlusions };
  if (layout === observedLayout) return suppressionPending ?? Promise.resolve();
  // Overlay changes can happen again before the native child has finished the
  // previous hide/show transition (closing a dialog immediately after opening
  // it is enough to reproduce this). Do not issue overlapping native layout
  // updates: an older hide can otherwise complete after the newer show and
  // leave the plugin page blank. The drain always applies the latest desired
  // state before resolving any caller waiting for readiness.
  if (!suppressionPending) {
    const pending = (async () => {
      while (desiredLayout && desiredLayout.key !== observedLayout) {
        const next: { key: string; blocked: boolean; occlusions: OverlayRect[] } = desiredLayout;
        try {
          await suppressPluginViews(next.blocked, next.occlusions);
          observedLayout = next.key;
        } catch (error) {
          // If another layout superseded the failed transition, continue with
          // that newer state. Otherwise keep the layout uncached so a later
          // open/retry can perform the handshake again.
          if (desiredLayout?.key !== next.key) continue;
          observedLayout = '';
          throw error;
        }
      }
    })();
    suppressionPending = pending;
    pending.then(
      () => { if (suppressionPending === pending) suppressionPending = null; },
      () => { if (suppressionPending === pending) suppressionPending = null; },
    );
  }
  return suppressionPending;
}

function updateObservedOverlay(): void {
  void update().catch(error => console.error('[pluginView] overlay suppression', error));
}

/** Await either a full hide or a native input/paint cutout before showing host UI. */
export function acquirePluginViewOverlay(rect?: OverlayRect): {
  ready: Promise<void>; updateRect: (rect: OverlayRect) => Promise<void>; release: () => void;
} {
  const key = {};
  if (rect) cutouts.set(key, rect); else activeGuards++;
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
  const lifetime = ++sequence;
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
      overlayCount = 0; dragActive = false; observedLayout = '';
      desiredLayout = null; suppressionPending = null;
    }
  };
}
