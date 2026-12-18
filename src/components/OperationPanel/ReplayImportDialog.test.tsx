// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReplayImportDialog, { detectReplayFileDefaults, formatUtcOffset } from './ReplayImportDialog';
import type { ReplayPickedSources } from '../../services/file';
import type { ReplayTrackPlan } from '../../utils/replay/replayRuntime';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../shared/usePluginViewOverlay', () => ({ usePluginViewOverlay: () => true }));
vi.mock('../../stores/useToastStore', () => ({ notifyError: vi.fn() }));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const singlePicked: ReplayPickedSources = {
  grantId: 'g1',
  sources: [{ sourceId: 's1', name: 'session.log', path: 'C:/session.log', size: 2048, fingerprint: 'a'.repeat(64) }],
};

const multiPicked: ReplayPickedSources = {
  grantId: 'g2',
  sources: [
    { sourceId: 's1', name: 'a.log', path: 'C:/a.log', size: 2048, fingerprint: 'a'.repeat(64) },
    { sourceId: 's2', name: 'b.log', path: 'C:/b.log', size: 4096, fingerprint: 'b'.repeat(64) },
  ],
};

describe('ReplayImportDialog single-file simplification, auto-detection, and timezone formatting', () => {
  it('formats UTC offsets as UTC±HH:MM', () => {
    expect(formatUtcOffset(480)).toBe('UTC+08:00');
    expect(formatUtcOffset(0)).toBe('UTC+00:00');
    expect(formatUtcOffset(-300)).toBe('UTC-05:00');
    expect(formatUtcOffset(330)).toBe('UTC+05:30');
  });

  it('auto-detects initial format and encoding from filename and probe flags', () => {
    expect(detectReplayFileDefaults({ name: 'export.CSV', validUtf8: true })).toEqual({ format: 'csv', encoding: 'UTF-8' });
    expect(detectReplayFileDefaults({ name: 'export.csv', validUtf8: false })).toEqual({ format: 'csv', encoding: 'GBK' });
    expect(detectReplayFileDefaults({ name: 'dump.bin', validUtf8: false, hasNullBytes: false })).toEqual({ format: 'binary', encoding: 'UTF-8' });
    expect(detectReplayFileDefaults({ name: 'raw.log', hasNullBytes: true, validUtf8: false })).toEqual({ format: 'binary', encoding: 'UTF-8' });
    expect(detectReplayFileDefaults({ name: 'gbk.log', validUtf8: false, hasNullBytes: false })).toEqual({ format: 'text', encoding: 'GBK' });
    expect(detectReplayFileDefaults({ name: 'normal.log', validUtf8: true })).toEqual({ format: 'text', encoding: 'UTF-8' });
  });

  it('hides track/order columns and confirmation checkbox for single-file import', async () => {
    const onConfirm = vi.fn<(plans: ReplayTrackPlan[]) => Promise<void>>(async () => {});
    await act(async () => {
      root.render(<ReplayImportDialog picked={singlePicked} busy={false} onConfirm={onConfirm} onCancel={vi.fn()} />);
    });
    const dialog = document.querySelector('.replay-import-dialog')!;
    const headers = [...dialog.querySelectorAll('th')].map(th => th.textContent);
    expect(headers).toEqual(['replay.file', 'replay.format', 'replay.encoding']);
    expect(dialog.querySelector('input[type="checkbox"]')).toBeNull();
    const tzSelect = dialog.querySelector<HTMLSelectElement>('.replay-import-tz-select')!;
    expect(tzSelect.value).toBe(String(-new Date().getTimezoneOffset()));
    const submitBtn = dialog.querySelector<HTMLButtonElement>('.btn-primary')!;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => submitBtn.click());
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm.mock.calls[0]?.[0]?.[0]?.options.timezoneOffsetMinutes).toBe(-new Date().getTimezoneOffset());
  });

  it('retains track/order columns and confirmation checkbox gate for multi-file imports', async () => {
    const onConfirm = vi.fn(async () => {});
    await act(async () => {
      root.render(<ReplayImportDialog picked={multiPicked} busy={false} onConfirm={onConfirm} onCancel={vi.fn()} />);
    });
    const dialog = document.querySelector('.replay-import-dialog')!;
    const headers = [...dialog.querySelectorAll('th')].map(th => th.textContent);
    expect(headers).toEqual(['replay.file', 'replay.track', 'replay.order', 'replay.format', 'replay.encoding']);
    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const submitBtn = dialog.querySelector<HTMLButtonElement>('.btn-primary')!;
    expect(submitBtn.disabled).toBe(true);
    await act(async () => checkbox.click());
    expect(submitBtn.disabled).toBe(false);
  });

  it('disables encoding selector when binary format is detected or chosen, and submits csv/gbk/binary options', async () => {
    const detectedPicked: ReplayPickedSources = {
      grantId: 'g3',
      sources: [
        { sourceId: 's-bin', name: 'fw.bin', path: 'C:/fw.bin', size: 128, fingerprint: 'a'.repeat(64) },
        { sourceId: 's-csv', name: 'capture.csv', path: 'C:/capture.csv', size: 256, fingerprint: 'b'.repeat(64), validUtf8: false },
      ],
    };
    const onConfirm = vi.fn<(plans: ReplayTrackPlan[]) => Promise<void>>(async () => {});
    await act(async () => {
      root.render(<ReplayImportDialog picked={detectedPicked} busy={false} onConfirm={onConfirm} onCancel={vi.fn()} />);
    });
    const dialog = document.querySelector('.replay-import-dialog')!;
    const formatSelects = [...dialog.querySelectorAll<HTMLSelectElement>('.replay-import-format-select')];
    const encodingSelects = [...dialog.querySelectorAll<HTMLSelectElement>('.replay-import-encoding-select')];

    expect(formatSelects[0].value).toBe('binary');
    expect(encodingSelects[0].disabled).toBe(true);
    expect(formatSelects[1].value).toBe('csv');
    expect(encodingSelects[1].disabled).toBe(false);
    expect(encodingSelects[1].value).toBe('GBK');

    await act(async () => dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => dialog.querySelector<HTMLButtonElement>('.btn-primary')!.click());

    expect(onConfirm).toHaveBeenCalledWith([
      expect.objectContaining({ sourceIds: ['s-bin'], options: expect.objectContaining({ format: 'binary', encoding: 'UTF-8' }) }),
      expect.objectContaining({ sourceIds: ['s-csv'], options: expect.objectContaining({ format: 'csv', encoding: 'GBK' }) }),
    ]);
  });
});
