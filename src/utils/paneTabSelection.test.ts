import { describe, expect, it } from 'vitest';
import { resolvePaneDisplayTabId } from './paneTabSelection';

describe('resolvePaneDisplayTabId', () => {
  it('keeps the pane-local tab when the global active tab moves to another pane', () => {
    expect(resolvePaneDisplayTabId('right-1', 'left-2', ['left-1', 'left-2'])).toBe('left-2');
  });

  it('follows a newly activated tab when the global active tab belongs to this pane', () => {
    expect(resolvePaneDisplayTabId('left-2', 'left-1', ['left-1', 'left-2'])).toBe('left-2');
  });

  it('falls back to the first visible tab when the remembered tab is no longer present', () => {
    expect(resolvePaneDisplayTabId('right-1', 'left-2', ['left-1'])).toBe('left-1');
    expect(resolvePaneDisplayTabId('right-1', null, [])).toBeNull();
  });
});
