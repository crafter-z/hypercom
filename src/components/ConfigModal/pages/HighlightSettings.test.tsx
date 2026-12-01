// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HighlightSettings from './HighlightSettings';
import { fileService } from '../../../services/tauri';
import { notifyError, notifySuccess } from '../../../stores/useToastStore';
import { useAppStore } from '../../../stores/useAppStore';
import { useRuleStore } from '../../../stores/useRuleStore';
import { resetStoresForTests } from '../../../stores/resetStores';
import { getEntityEditorSnapshot } from '../../../utils/entityEditor';
import { serializeCommandSetBundle, serializeHighlightSetBundle } from '../../../utils/ruleSetTransfer';
import type { HighlightRuleSet } from '../../../types';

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

const sampleHighlightSet: HighlightRuleSet = {
  id: 'hl-set-1',
  name: 'Logs',
  isEnabled: true,
  rules: [
    {
      id: 'rule-1',
      name: 'Warn',
      pattern: 'WARN',
      isRegex: false,
      color: '#ffaa00',
      bold: true,
      italic: false,
    },
  ],
};

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetStoresForTests();
  useAppStore.getState().setConfig({ highlightRuleSets: [sampleHighlightSet] });
  useRuleStore.getState().setHighlightRuleSets([sampleHighlightSet]);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<HighlightSettings />);
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.unstubAllGlobals();
});

describe('HighlightSettings independent import/export', () => {
  it('exports a single highlight rule set and reports success', async () => {
    vi.mocked(fileService.pickTextFileAndWrite).mockResolvedValue('C:/exports/logs.json');

    const exportBtn = host.querySelector<HTMLButtonElement>('[aria-label="ruleSetAccordion.export"]')!;
    await act(async () => { exportBtn.click(); });

    expect(fileService.pickTextFileAndWrite).toHaveBeenCalledOnce();
    const [writtenJson, options] = vi.mocked(fileService.pickTextFileAndWrite).mock.calls[0];
    expect(options.defaultFileName).toBe('hypercom-highlight-set-Logs.json');
    expect(JSON.parse(writtenJson)).toMatchObject({
      app: 'hypercom',
      kind: 'highlightRuleSet',
      version: 1,
      ruleSet: { name: 'Logs' },
    });
    expect(notifySuccess).toHaveBeenCalledWith('ruleSetTransfer.exportSuccess');
  });

  it('imports a highlight rule set into the draft and rejects mismatched kinds', async () => {
    const validBundle = serializeHighlightSetBundle({
      id: 'remote-hl',
      name: 'Modem',
      isEnabled: true,
      rules: [{ id: 'r1', name: 'OK', pattern: 'OK', isRegex: false, color: '#00ff00', bold: false, italic: false }],
    });
    vi.mocked(fileService.pickTextFileAndRead).mockResolvedValueOnce(validBundle);

    const importBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('ruleSetAccordion.import'))!;
    await act(async () => { importBtn.click(); });

    const snapshot = getEntityEditorSnapshot<HighlightRuleSet>('highlightRuleSets');
    expect(snapshot.items).toHaveLength(2);
    expect(snapshot.items[1].name).toBe('Modem');
    expect(snapshot.items[1].id).not.toBe('remote-hl');
    expect(snapshot.dirty).toBe(true);
    expect(notifySuccess).toHaveBeenCalledWith('ruleSetTransfer.importSuccess');

    vi.mocked(fileService.pickTextFileAndRead).mockResolvedValueOnce(
      serializeCommandSetBundle({ id: 'c1', name: 'Cmd', isLoop: false, loopDelay: 0, repeatCount: 0, commands: [] }),
    );
    await act(async () => { importBtn.click(); });

    expect(getEntityEditorSnapshot<HighlightRuleSet>('highlightRuleSets').items).toHaveLength(2);
    expect(notifyError).toHaveBeenCalledOnce();
  });
});
