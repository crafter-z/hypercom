/**
 * Resolve the tab rendered by one pane.
 *
 * `activeTabId` is global because it is also the operation-panel target, so
 * it can point at a different pane after focus moves. In that case the pane
 * must keep using its own last valid tab instead of falling back to the first
 * tab on every render.
 */
export function resolvePaneDisplayTabId(
  activeTabId: string | null,
  localActiveTabId: string | null,
  visibleTabIds: readonly string[],
): string | null {
  if (activeTabId && visibleTabIds.includes(activeTabId)) return activeTabId;
  if (localActiveTabId && visibleTabIds.includes(localActiveTabId)) return localActiveTabId;
  return visibleTabIds[0] ?? null;
}
