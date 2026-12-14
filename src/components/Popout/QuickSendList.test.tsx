// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import QuickSendList from './QuickSendList';
import type { SendCommandSet } from '../../types';

const clipboard = vi.hoisted(() => ({ write: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../utils/clipboard', () => ({ writeClipboardText: clipboard.write }));
vi.mock('../../stores/useToastStore', async importOriginal => ({
  ...await importOriginal<typeof import('../../stores/useToastStore')>(),
  notifyError: clipboard.error, notifyInfo: clipboard.info,
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }), initReactI18next: { type: '3rdParty', init: () => {} } }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const baseline: SendCommandSet[] = [
  {
    id: 'set',
    name: 'First',
    isLoop: false,
    loopDelay: 0,
    repeatCount: 0,
    commands: [
      { id: 'a', name: 'Alpha', content: 'A', order: 0, delay: 0, type: 'string', appendLineEnding: 'None' },
      { id: 'b', name: 'Beta', content: 'B', order: 1, delay: 0, type: 'string', appendLineEnding: 'None' },
    ],
  },
  { id: 'other', name: 'Other', isLoop: false, loopDelay: 0, repeatCount: 0, commands: [] },
];

let container: HTMLDivElement;
let root: Root;
let current: SendCommandSet[];
const send = vi.fn();
const save = vi.fn(async () => false);

function Harness() {
  const [sets, setSets] = useState(baseline);
  const [selected, setSelected] = useState('set');
  const [listMode, setListMode] = useState(true);
  current = sets;
  const dirty = JSON.stringify(sets) !== JSON.stringify(baseline);
  return (
    <>
      <button id="mode" onClick={() => setListMode((value) => !value)}>
        mode
      </button>
      <div hidden={!listMode}>
        <QuickSendList
          active={listMode}
          sets={sets}
          selectedSet={sets.find((set) => set.id === selected) ?? sets[0]}
          onSelectSet={setSelected}
          flashingId={null}
          onSend={send}
          onOpenSetEditor={() => {}}
          ready
          dirty={dirty}
          dirtyIds={new Set(dirty ? ['set'] : [])}
          pending={false}
          saving={false}
          error={null}
          canSend
          onReplaceSets={setSets}
          onSave={save}
          onDiscard={async () => {
            setSets(baseline);
            return true;
          }}
        />
      </div>
    </>
  );
}

function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function click(selector: string) {
  const el = container.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`Missing element: ${selector}`);
  el.click();
}

function enterManageMode() {
  click('.quicksend-manage-btn');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(createElement(Harness));
  });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
});

describe('command deck send mode', () => {
  it('fires saved commands in one click in Grid and Compact List views and supports Alt+1..9', () => {
    const tiles = container.querySelectorAll<HTMLButtonElement>('.quicksend-tile');
    expect(tiles).toHaveLength(2);
    act(() => {
      tiles[0].click();
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith(baseline[0].commands[0]);

    // Alt+2 fires second command directly
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', altKey: true, bubbles: true, cancelable: true }));
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(baseline[0].commands[1]);

    // Switch to Compact List view
    const viewButtons = container.querySelectorAll<HTMLButtonElement>('.quicksend-view-toggle [role="radio"]');
    act(() => {
      viewButtons[1].click();
    });
    const denseRows = container.querySelectorAll<HTMLButtonElement>('.quicksend-dense-row');
    expect(denseRows).toHaveLength(2);
    act(() => {
      denseRows[0].click();
    });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('switches command sets in one click via the horizontal set tabs', () => {
    const tabs = container.querySelectorAll<HTMLButtonElement>('.quicksend-set-tab');
    expect(tabs).toHaveLength(2);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    act(() => {
      tabs[1].click();
    });
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('.quicksend-empty')).not.toBeNull();
  });

  it('copies command content through the shared writer and reports failures', async () => {
    const failure = new Error('clipboard busy');
    clipboard.write.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
    const tile = container.querySelector('.quicksend-tile')!;
    async function copyContent() {
      await act(async () => { tile.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
      const copy = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent?.includes('quickSend.copyContent'))!;
      await act(async () => copy.click());
    }
    await copyContent();
    await copyContent();
    expect(clipboard.write.mock.calls).toEqual([['A'], ['A']]);
    expect(clipboard.info).toHaveBeenCalledExactlyOnceWith('quickSend.copied');
    expect(clipboard.error).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it('opens right-click context menu to jump straight into editing a command', () => {
    const tile = container.querySelector<HTMLButtonElement>('.quicksend-tile')!;
    act(() => {
      tile.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    });
    const editMenuItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('quickSend.editCommand'),
    );
    expect(editMenuItem).toBeDefined();
    act(() => {
      editMenuItem!.click();
    });
    expect(container.querySelector('.quicksend-edit-form textarea')).not.toBeNull();
  });
});

describe('staged popout command list (edit mode)', () => {
  it('flushes a numeric-only buffer before Save even when the published draft is clean', async () => {
    expect(container.querySelector('.quicksend-draft-panel')).toBeNull();
    act(() => {
      enterManageMode();
    });
    const settingsToggle = [...container.querySelectorAll<HTMLButtonElement>('.quicksend-chip-btn')].find((btn) =>
      btn.textContent?.includes('quickSend.setSettings'),
    )!;
    act(() => {
      settingsToggle.click();
    });
    const delay = container.querySelector<HTMLInputElement>('.quicksend-set-fields input[type="number"]')!;
    act(() => {
      delay.focus();
      type(delay, '500');
    });
    expect(current[0].loopDelay).toBe(0);
    const saveButton = container.querySelector<HTMLButtonElement>('.quicksend-draft-actions button')!;
    expect(saveButton.disabled).toBe(false);
    save.mockImplementationOnce(async () => {
      expect(current[0].loopDelay).toBe(500);
      return false;
    });
    await act(async () => {
      saveButton.click();
    });
    expect(save).toHaveBeenCalledOnce();
    expect(current[0].loopDelay).toBe(500);
  });

  it('retains edited fields across set navigation, mode unmount and failed Save', async () => {
    act(() => {
      enterManageMode();
    });
    act(() => {
      click('.quicksend-edit-btn');
    });
    act(() => {
      type(container.querySelector('.quicksend-edit-form textarea') as HTMLTextAreaElement, 'unsaved text');
    });
    const tabs = container.querySelectorAll<HTMLButtonElement>('.quicksend-set-tab');
    act(() => {
      tabs[1].click();
    });
    act(() => {
      tabs[0].click();
    });
    expect(current[0].commands[0].content).toBe('unsaved text');
    act(() => {
      click('#mode');
    });
    act(() => {
      click('#mode');
    });
    expect((container.querySelector('.quicksend-edit-form textarea') as HTMLTextAreaElement).value).toBe('unsaved text');
    await act(async () => {
      click('.quicksend-draft-actions button');
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect((container.querySelector('.quicksend-edit-form textarea') as HTMLTextAreaElement).value).toBe('unsaved text');
  });

  it('suppresses sends while dirty or in edit mode, and ignores drag-handle Enter', async () => {
    act(() => {
      click('.quicksend-tile');
    });
    expect(send).toHaveBeenCalledTimes(1);

    act(() => {
      enterManageMode();
    });
    act(() => {
      click('.quicksend-edit-btn');
    });
    act(() => {
      type(container.querySelector('.quicksend-edit-form textarea') as HTMLTextAreaElement, 'dirty');
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(send).toHaveBeenCalledTimes(1);

    // Exiting edit mode while dirty still blocks tile clicks
    act(() => {
      enterManageMode();
    });
    const dirtyTile = container.querySelector<HTMLButtonElement>('.quicksend-tile')!;
    expect(dirtyTile.getAttribute('aria-disabled')).toBe('true');
    expect(dirtyTile.title).toContain('quickSend.sendDisabledUnsaved');
    act(() => {
      dirtyTile.click();
    });
    expect(send).toHaveBeenCalledTimes(1);

    // Discard restores clean state; in edit mode drag handle Enter never sends
    await act(async () => {
      click('.quicksend-draft-actions button:last-child');
    });
    act(() => {
      enterManageMode();
    });
    const handle = container.querySelector('.quicksend-edit-row-card .editor-drag-handle') as HTMLButtonElement;
    act(() => {
      handle.focus();
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('densely renumbers commands after inserting before the first row and deleting that draft', () => {
    act(() => {
      enterManageMode();
    });
    act(() => {
      click('.quicksend-edit-row-actions button[title="editor.insertAbove"]');
    });
    expect(current[0].commands[1].id).toBe('a');
    expect(current[0].commands.map((command) => command.order)).toEqual([0, 1, 2]);
    act(() => {
      click('.quicksend-edit-row-actions button[title="sendCmdEditor.delete"]');
    });
    expect(current[0].commands.map((command) => command.id)).toEqual(['a', 'b']);
    expect(current[0].commands.map((command) => command.order)).toEqual([0, 1]);
  });

  it('stages command delay/type/line-ending and set loop settings without saving', () => {
    act(() => {
      enterManageMode();
    });
    act(() => {
      click('.quicksend-edit-btn');
    });
    const name = container.querySelector('.quicksend-edit-form input') as HTMLInputElement;
    act(() => {
      type(name, 'Renamed');
    });
    const delay = container.querySelector<HTMLInputElement>('.quicksend-edit-form input[type="number"]')!;
    act(() => {
      type(delay, '125');
    });
    act(() => {
      delay.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    const format = container.querySelector('.quicksend-edit-form select[aria-label="quickSend.format"]') as HTMLSelectElement;
    const ending = container.querySelector('.quicksend-edit-form select[aria-label="quickSend.lineEnding"]') as HTMLSelectElement;
    act(() => {
      ending.value = '\\r\\n';
      ending.dispatchEvent(new Event('change', { bubbles: true }));
    });
    act(() => {
      format.value = 'hex';
      format.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(ending.disabled).toBe(true);
    expect(ending.value).toBe('\\r\\n');
    expect(container.querySelector('.quicksend-edit-row-card')?.querySelector('.quicksend-le')).toBeNull();

    const settingsToggle = [...container.querySelectorAll<HTMLButtonElement>('.quicksend-chip-btn')].find((btn) =>
      btn.textContent?.includes('quickSend.setSettings'),
    )!;
    act(() => {
      settingsToggle.click();
    });
    act(() => {
      click('.quicksend-set-fields input[type="checkbox"]');
    });
    const numbers = container.querySelectorAll<HTMLInputElement>('.quicksend-set-fields input[type="number"]');
    act(() => {
      type(numbers[0], '500');
    });
    act(() => {
      numbers[0].dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    act(() => {
      type(numbers[1], '4');
    });
    act(() => {
      numbers[1].dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(current[0]).toMatchObject({ isLoop: true, loopDelay: 500, repeatCount: 4 });
    expect(current[0].commands[0]).toMatchObject({ name: 'Renamed', delay: 125, type: 'hex', appendLineEnding: '\\r\\n' });
    expect(save).not.toHaveBeenCalled();
  });

  it('disables both command and set drag handles while search is active and shows sort notice in edit mode', () => {
    act(() => {
      enterManageMode();
    });
    const setMgrToggle = [...container.querySelectorAll<HTMLButtonElement>('.quicksend-chip-btn')].find((btn) =>
      btn.textContent?.includes('quickSend.manageSets'),
    )!;
    act(() => {
      setMgrToggle.click();
    });
    act(() => {
      type(container.querySelector('.quicksend-search') as HTMLInputElement, 'Alpha');
    });
    expect(container.querySelector('.quicksend-draft-panel')).toBeNull();
    expect(container.querySelector('.quicksend-sort-notice')?.textContent).toBe('editor.clearSearchToSort');
    expect(container.querySelector<HTMLButtonElement>('.quicksend-set-manager .editor-drag-handle')!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('.quicksend-edit-row-card .editor-drag-handle')!.disabled).toBe(true);
  });

  it('shows inline HEX validation error in edit form', () => {
    act(() => {
      enterManageMode();
    });
    act(() => {
      click('.quicksend-edit-btn');
    });
    const format = container.querySelector('.quicksend-edit-form select[aria-label="quickSend.format"]') as HTMLSelectElement;
    act(() => {
      format.value = 'hex';
      format.dispatchEvent(new Event('change', { bubbles: true }));
    });
    act(() => {
      type(container.querySelector('.quicksend-edit-form textarea') as HTMLTextAreaElement, 'A');
    });
    expect(container.querySelector('.quicksend-edit-error')?.getAttribute('role')).toBe('alert');
  });

  it('hides clean draft controls and keeps dirty controls separate from command sending', () => {
    expect(container.querySelector('.quicksend-draft-panel')).toBeNull();
    act(() => {
      enterManageMode();
    });
    act(() => {
      click('.quicksend-edit-btn');
    });
    act(() => {
      type(container.querySelector('.quicksend-edit-form textarea') as HTMLTextAreaElement, 'dirty');
    });
    const draft = container.querySelector<HTMLElement>('.quicksend-draft-panel');
    expect(draft?.getAttribute('role')).toBe('region');
    expect(draft?.getAttribute('aria-label')).toBe('quickSend.editSet');
    expect(draft?.querySelector('.quicksend-draft-actions')).not.toBeNull();
    expect(draft?.querySelector('.quicksend-tile')).toBeNull();
  });

  it('retains the action surface for pending, error, and conflict states', () => {
    const overwrite = vi.fn(async () => true);
    const reload = vi.fn(async () => true);
    act(() => {
      root.render(
        createElement(QuickSendList, {
          active: true,
          sets: baseline,
          selectedSet: baseline[0],
          onSelectSet: () => {},
          flashingId: null,
          onSend: send,
          onOpenSetEditor: () => {},
          ready: true,
          dirty: false,
          dirtyIds: new Set<string>(),
          pending: true,
          saving: false,
          error: 'editor.conflict',
          conflict: true,
          canSend: true,
          onReplaceSets: () => {},
          onSave: async () => false,
          onDiscard: async () => false,
          onOverwriteHost: overwrite,
          onReloadHost: reload,
        }),
      );
    });
    expect(container.querySelector('.quicksend-draft-panel')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('editor.conflict');
    expect(
      [...container.querySelectorAll('button')].find((button) =>
        button.textContent?.includes('editor.overwriteHostDraft'),
      ),
    ).not.toBeUndefined();
    expect(
      [...container.querySelectorAll('button')].find((button) =>
        button.textContent?.includes('editor.reloadHostDraft'),
      ),
    ).not.toBeUndefined();
  });

  it('renders the per-step wait as a labelled field with a unit, not a bare number', () => {
    act(() => {
      enterManageMode();
    });
    act(() => {
      click('.quicksend-edit-btn');
    });
    const field = container.querySelector('.after-delay-field')!;
    expect(field).not.toBeNull();
    expect(field.textContent).toContain('sendCmdEditor.afterDelayLabel');
    expect(field.textContent).toContain('sendCmdEditor.delayUnit');
    const input = field.querySelector('input')!;
    expect(input.getAttribute('aria-label')).toBe('sendCmdEditor.afterDelayLabel');
    expect(input.getAttribute('title')).toBe('sendCmdEditor.delayTooltip');
  });

  it('executes baud-rate steps on click/Enter in send mode and keeps wait field in edit mode', () => {
    const paramsSet: SendCommandSet = {
      id: 'params',
      name: 'Params',
      isLoop: false,
      loopDelay: 0,
      repeatCount: 0,
      schemaVersion: 2,
      commands: [
        {
          id: 'p',
          name: 'Baud',
          order: 0,
          delay: 100,
          type: 'string',
          content: '',
          appendLineEnding: 'None',
          kind: 'setParams',
          baudRate: 230400,
        },
      ],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const other = createRoot(host);
    const execute = vi.fn();
    act(() => {
      other.render(
        createElement(QuickSendList, {
          active: true,
          sets: [paramsSet],
          selectedSet: paramsSet,
          onSelectSet: () => {},
          flashingId: null,
          onSend: execute,
          onOpenSetEditor: () => {},
          ready: true,
          dirty: false,
          dirtyIds: new Set<string>(),
          pending: false,
          saving: false,
          error: null,
          canSend: true,
          onReplaceSets: () => {},
          onSave: async () => false,
          onDiscard: async () => false,
        }),
      );
    });
    const tile = host.querySelector<HTMLButtonElement>('.quicksend-tile')!;
    expect(tile.classList.contains('is-send-disabled')).toBe(false);
    act(() => {
      tile.click();
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenLastCalledWith(paramsSet.commands[0]);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(execute).toHaveBeenCalledTimes(2);

    // Enter edit mode and verify baud + delay numeric fields
    act(() => {
      (host.querySelector('.quicksend-manage-btn') as HTMLButtonElement).click();
    });
    act(() => {
      (host.querySelector('.quicksend-edit-btn') as HTMLButtonElement).click();
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(host.querySelectorAll('.quicksend-edit-form input[type="number"]')).toHaveLength(2);
    expect(host.querySelector('.after-delay-field')?.querySelector('input')?.value).toBe('100');

    act(() => {
      other.unmount();
    });
    host.remove();
  });
});
