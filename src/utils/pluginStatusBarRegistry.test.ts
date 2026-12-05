import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_STATUS_ITEMS_PER_PLUGIN,
  clearPluginRuntimeStatusItems,
  dispatchPluginStatusBarClick,
  getPluginStatusBarSnapshot,
  rebuildPluginManifestStatusItems,
  registerStatusBarClickDispatcher,
  removePluginRuntimeStatusItem,
  resetPluginStatusBarForTest,
  setPluginRuntimeStatusItem,
  subscribePluginStatusBar,
} from './pluginStatusBarRegistry';

describe('pluginStatusBarRegistry', () => {
  beforeEach(() => {
    resetPluginStatusBarForTest();
  });

  it('registers manifest items from enabled plugins and sorts by priority desc, pluginId, id', () => {
    rebuildPluginManifestStatusItems([
      {
        id: 'plugin.b',
        enabled: true,
        manifest: {
          name: 'Plugin B',
          ui: {
            statusItems: [
              { id: 'b1', text: 'B1', alignment: 'right', priority: 10 },
              { id: 'b2', text: 'B2', alignment: 'left', priority: 5, clickable: true },
            ],
          },
        },
      },
      {
        id: 'plugin.a',
        enabled: true,
        manifest: {
          name: 'Plugin A',
          ui: {
            statusItems: [
              { id: 'a2', text: 'A2', alignment: 'right', priority: 10 },
              { id: 'a1', text: 'A1', alignment: 'right', priority: 10 },
              { id: 'a0', text: 'A0', alignment: 'right', priority: 20 },
            ],
          },
        },
      },
      {
        id: 'plugin.off',
        enabled: false,
        manifest: {
          name: 'Disabled',
          ui: {
            statusItems: [{ id: 'x', text: 'Off' }],
          },
        },
      },
    ]);

    const snap = getPluginStatusBarSnapshot();
    expect(snap.left.map((i) => i.key)).toEqual(['plugin.b:b2']);
    expect(snap.left[0].clickable).toBe(true);
    expect(snap.right.map((i) => i.key)).toEqual([
      'plugin.a:a0',
      'plugin.a:a1',
      'plugin.a:a2',
      'plugin.b:b1',
    ]);
  });

  it('supports runtime set/remove/clear, strips control chars, and overrides manifest items by id', () => {
    const listener = vi.fn();
    const unsub = subscribePluginStatusBar(listener);

    rebuildPluginManifestStatusItems([
      {
        id: 'com.demo',
        enabled: true,
        manifest: {
          name: 'Demo',
          ui: {
            statusItems: [
              { id: 'conn', text: 'Idle', alignment: 'left', color: 'muted' },
            ],
          },
        },
      },
    ]);

    const updated = setPluginRuntimeStatusItem('com.demo', 'Demo', {
      id: 'conn',
      text: 'Ready\n\x07',
      tooltip: 'Line1\tLine2',
      alignment: 'left',
      color: 'success',
      clickable: true,
      priority: 5,
    });
    expect(updated.text).toBe('Ready');
    expect(updated.tooltip).toBe('Line1Line2');
    expect(updated.colorKind).toBe('semantic');
    expect(updated.color).toBe('success');

    setPluginRuntimeStatusItem('com.demo', 'Demo', {
      id: 'temp',
      text: '42 ms',
      color: '#4ec9b0',
    });

    let snap = getPluginStatusBarSnapshot();
    expect(snap.left.map((i) => `${i.id}:${i.text}`)).toEqual(['conn:Ready']);
    expect(snap.right.map((i) => `${i.id}:${i.colorKind}:${i.color}`)).toEqual([
      'temp:css:#4ec9b0',
    ]);

    expect(removePluginRuntimeStatusItem('com.demo', 'temp')).toBe(true);
    expect(removePluginRuntimeStatusItem('com.demo', 'missing')).toBe(false);

    // Removing runtime override restores manifest item
    expect(removePluginRuntimeStatusItem('com.demo', 'conn')).toBe(true);
    snap = getPluginStatusBarSnapshot();
    expect(snap.left.map((i) => `${i.id}:${i.text}`)).toEqual(['conn:Idle']);

    // Add runtime item again and test clearPluginRuntimeStatusItems
    setPluginRuntimeStatusItem('com.demo', 'Demo', { id: 'rt', text: 'Live' });
    clearPluginRuntimeStatusItems('com.demo');
    expect(getPluginStatusBarSnapshot().right).toHaveLength(0);
    expect(listener).toHaveBeenCalled();
    unsub();
  });

  it('enforces the 8-item per-plugin cap across manifest and runtime items', () => {
    rebuildPluginManifestStatusItems([
      {
        id: 'com.cap',
        enabled: true,
        manifest: {
          name: 'Cap',
          ui: {
            statusItems: [
              { id: 'm1', text: 'M1' },
              { id: 'm2', text: 'M2' },
              { id: 'm3', text: 'M3' },
            ],
          },
        },
      },
    ]);

    for (let i = 4; i <= MAX_STATUS_ITEMS_PER_PLUGIN; i += 1) {
      setPluginRuntimeStatusItem('com.cap', 'Cap', { id: `r${i}`, text: `R${i}` });
    }

    // Updating an existing manifest or runtime id is allowed at cap
    expect(() =>
      setPluginRuntimeStatusItem('com.cap', 'Cap', { id: 'm1', text: 'M1 updated' }),
    ).not.toThrow();
    expect(() =>
      setPluginRuntimeStatusItem('com.cap', 'Cap', { id: 'r8', text: 'R8 updated' }),
    ).not.toThrow();

    // Adding a 9th unique id fails
    expect(() =>
      setPluginRuntimeStatusItem('com.cap', 'Cap', { id: 'r9', text: 'Overflow' }),
    ).toThrow(/maximum of 8/i);
  });

  it('validates colors, ids, text, alignment, priority, and clickable strictly', () => {
    expect(() =>
      setPluginRuntimeStatusItem('com.val', 'Val', { id: 'bad id!', text: 'ok' }),
    ).toThrow();
    expect(() =>
      setPluginRuntimeStatusItem('com.val', 'Val', { id: 'ok', text: '\x00\n' }),
    ).toThrow();
    expect(() =>
      setPluginRuntimeStatusItem('com.val', 'Val', { id: 'ok', text: 'a'.repeat(65) }),
    ).toThrow();
    expect(() =>
      setPluginRuntimeStatusItem('com.val', 'Val', {
        id: 'ok',
        text: 'ok',
        tooltip: 'x'.repeat(257),
      }),
    ).toThrow();
    expect(() =>
      setPluginRuntimeStatusItem('com.val', 'Val', {
        id: 'ok',
        text: 'ok',
        color: 'red; background: url(evil)',
      }),
    ).toThrow();
    expect(() =>
      setPluginRuntimeStatusItem('com.val', 'Val', {
        id: 'ok',
        text: 'ok',
        alignment: 'center',
      }),
    ).toThrow();
    expect(() =>
      setPluginRuntimeStatusItem('com.val', 'Val', {
        id: 'ok',
        text: 'ok',
        priority: 1.5,
      }),
    ).toThrow();
    expect(() =>
      setPluginRuntimeStatusItem('com.val', 'Val', {
        id: 'ok',
        text: 'ok',
        clickable: 'yes',
      }),
    ).toThrow();
  });

  it('purges runtime items when plugin is disabled in rebuildPluginManifestStatusItems', () => {
    rebuildPluginManifestStatusItems([
      { id: 'com.live', enabled: true, manifest: { name: 'Live', ui: {} } },
    ]);
    setPluginRuntimeStatusItem('com.live', 'Live', { id: 'stat', text: 'OK' });
    expect(getPluginStatusBarSnapshot().right).toHaveLength(1);

    rebuildPluginManifestStatusItems([
      { id: 'com.live', enabled: false, manifest: { name: 'Live', ui: {} } },
    ]);
    expect(getPluginStatusBarSnapshot().right).toHaveLength(0);
  });

  it('routes clicks via registered click dispatcher', () => {
    const handler = vi.fn();
    registerStatusBarClickDispatcher(handler);
    dispatchPluginStatusBarClick('com.demo', 'btn1');
    expect(handler).toHaveBeenCalledWith('com.demo', 'btn1');

    registerStatusBarClickDispatcher(null);
    dispatchPluginStatusBarClick('com.demo', 'btn1');
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
