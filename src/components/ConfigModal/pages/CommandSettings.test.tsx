// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CommandSettings from './CommandSettings';
import { fileService } from '../../../services/tauri';
import { notifyError, notifySuccess } from '../../../stores/useToastStore';
import { useAppStore } from '../../../stores/useAppStore';
import { useRuleStore } from '../../../stores/useRuleStore';
import { resetStoresForTests } from '../../../stores/resetStores';
import { getEntityEditorSnapshot } from '../../../utils/entityEditor';
import { serializeCommandSetBundle, serializeHighlightSetBundle } from '../../../utils/ruleSetTransfer';
import type { SendCommandSet } from '../../../types';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../../services/tauri', () => ({
  configService: { getConfig: vi.fn(), setConfig: vi.fn() },
  fileService: { pickTextFileAndRead: vi.fn(), pickTextFileAndWrite: vi.fn() },
}));
vi.mock('../../../stores/useToastStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../stores/useToastStore')>(),
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
}));

const sampleSet: SendCommandSet = {
  id: 'cmd-set-1',
  name: 'AT Init',
  isLoop: false,
  loopDelay: 1000,
  repeatCount: 0,
  commands: [
    {
      id: 'cmd-1',
      name: 'Ping',
      order: 0,
      delay: 100,
      type: 'string',
      content: 'AT',
      appendLineEnding: '\\r\\n',
    },
  ],
};

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Element.prototype.scrollIntoView = vi.fn();
  resetStoresForTests();
  useAppStore.getState().setConfig({ sendCommandSets: [sampleSet] });
  useRuleStore.getState().setSendCommandSets([sampleSet]);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<CommandSettings />);
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.unstubAllGlobals();
});

describe('CommandSettings layout and transfer', () => {
  it('places add-step buttons below the command list and help inside the run bar', async () => {
    const expandBtn = host.querySelector<HTMLButtonElement>(`[aria-label="${sampleSet.name}"]`)!;
    await act(async () => { expandBtn.click(); });

    const editor = host.querySelector('.command-set-editor')!;
    const runBar = editor.querySelector('.command-run-bar')!;
    const help = runBar.querySelector('.command-behavior-details');
    const headings = editor.querySelector('.command-column-headings')!;
    const stepRows = editor.querySelectorAll('.command-step-row');
    const actions = editor.querySelector('.command-list-actions')!;

    expect(help).not.toBeNull();
    expect(stepRows).toHaveLength(1);
    expect(headings.compareDocumentPosition(stepRows[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stepRows[0].compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const addCmdBtn = Array.from(actions.querySelectorAll('button')).find(b => b.textContent?.includes('commandSettings.addCommandButton'))!;
    await act(async () => { addCmdBtn.click(); });

    const updatedRows = editor.querySelectorAll('.command-step-row');
    expect(updatedRows).toHaveLength(2);
    expect(updatedRows[1].compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('exports a command rule set independently and reports success', async () => {
    vi.mocked(fileService.pickTextFileAndWrite).mockResolvedValue('C:/exports/at-init.json');

    const exportBtn = host.querySelector<HTMLButtonElement>('[aria-label="ruleSetAccordion.export"]')!;
    await act(async () => { exportBtn.click(); });

    expect(fileService.pickTextFileAndWrite).toHaveBeenCalledOnce();
    const [writtenJson, options] = vi.mocked(fileService.pickTextFileAndWrite).mock.calls[0];
    expect(options.defaultFileName).toBe('hypercom-command-set-AT Init.json');
    expect(JSON.parse(writtenJson)).toMatchObject({
      app: 'hypercom',
      kind: 'sendCommandSet',
      version: 1,
      ruleSet: { name: 'AT Init' },
    });
    expect(notifySuccess).toHaveBeenCalledWith('ruleSetTransfer.exportSuccess');
    expect(notifyError).not.toHaveBeenCalled();
  });

  it('imports a shared command rule set into the draft with fresh ids and deduplicated name', async () => {
    const sharedJson = serializeCommandSetBundle({
      ...sampleSet,
      id: 'shared-id',
      commands: [{ ...sampleSet.commands[0], id: 'shared-cmd-id', content: 'ATI' }],
    });
    vi.mocked(fileService.pickTextFileAndRead).mockResolvedValue(sharedJson);

    const importBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('ruleSetAccordion.import'))!;
    await act(async () => { importBtn.click(); });

    const snapshot = getEntityEditorSnapshot<SendCommandSet>('sendCommandSets');
    expect(snapshot.items).toHaveLength(2);
    expect(snapshot.items[1].id).not.toBe('shared-id');
    expect(snapshot.items[1].id).not.toBe(sampleSet.id);
    expect(snapshot.items[1].name).toBe('AT Init (2)');
    expect(snapshot.items[1].commands[0].content).toBe('ATI');
    expect(snapshot.dirty).toBe(true);
    expect(notifySuccess).toHaveBeenCalledWith('ruleSetTransfer.importSuccess');
    expect(notifyError).not.toHaveBeenCalled();
  });

  it('rejects a mismatched highlight bundle without mutating the draft', async () => {
    const wrongBundle = serializeHighlightSetBundle({
      id: 'hl-1',
      name: 'Errors',
      isEnabled: true,
      rules: [],
    });
    vi.mocked(fileService.pickTextFileAndRead).mockResolvedValue(wrongBundle);

    const importBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('ruleSetAccordion.import'))!;
    await act(async () => { importBtn.click(); });

    const snapshot = getEntityEditorSnapshot<SendCommandSet>('sendCommandSets');
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.dirty).toBe(false);
    expect(notifyError).toHaveBeenCalledOnce();
    expect(notifySuccess).not.toHaveBeenCalled();
  });
});
