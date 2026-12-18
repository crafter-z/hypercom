// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TerminalFilterBar from './TerminalFilterBar';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, fallback?: string | Record<string, unknown>) =>
      typeof fallback === 'string' ? fallback : key,
  }),
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('TerminalFilterBar regex & exclude controls', () => {
  it('renders regex and exclude toggles with aria-pressed and callbacks', async () => {
    const onToggleFilterRegex = vi.fn();
    const onToggleFilterExclude = vi.fn();

    await act(async () => {
      root.render(
        <TerminalFilterBar
          encoding="UTF-8"
          direction="all"
          onDirectionChange={vi.fn()}
          keyword="err.*"
          onKeywordChange={vi.fn()}
          filterRegex={true}
          onToggleFilterRegex={onToggleFilterRegex}
          filterExclude={false}
          onToggleFilterExclude={onToggleFilterExclude}
          matchCount={2}
          showMatchCount={true}
          paused={false}
          onTogglePause={vi.fn()}
        />,
      );
    });

    const regexBtn = host.querySelector<HTMLButtonElement>('button[title="Regular expression"]')!;
    const excludeBtn = host.querySelector<HTMLButtonElement>('button[title="Exclude matches"]')!;
    expect(regexBtn.textContent).toBe('.*');
    expect(regexBtn.getAttribute('aria-pressed')).toBe('true');
    expect(regexBtn.classList.contains('active')).toBe(true);

    expect(excludeBtn.textContent).toBe('!');
    expect(excludeBtn.getAttribute('aria-pressed')).toBe('false');
    expect(excludeBtn.classList.contains('active')).toBe(false);

    await act(async () => {
      regexBtn.click();
      excludeBtn.click();
    });
    expect(onToggleFilterRegex).toHaveBeenCalledTimes(1);
    expect(onToggleFilterExclude).toHaveBeenCalledTimes(1);
  });

  it('applies error class and tooltip on keyword wrapper when filterRegexError is set', async () => {
    await act(async () => {
      root.render(
        <TerminalFilterBar
          encoding="UTF-8"
          direction="all"
          onDirectionChange={vi.fn()}
          keyword="[bad"
          onKeywordChange={vi.fn()}
          filterRegex={true}
          filterRegexError="invalid"
          matchCount={0}
          showMatchCount={false}
          paused={false}
          onTogglePause={vi.fn()}
        />,
      );
    });

    const wrap = host.querySelector<HTMLDivElement>('.terminal-filter-keyword-wrap')!;
    const input = wrap.querySelector<HTMLInputElement>('input.toolbar-input')!;
    expect(wrap.classList.contains('has-error')).toBe(true);
    expect(wrap.getAttribute('title')).toBe('Invalid or unsafe regular expression');
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });

  it('renders note button only when onOpenNoteInput is provided', async () => {
    const onOpenNoteInput = vi.fn();
    await act(async () => {
      root.render(
        <TerminalFilterBar
          encoding="UTF-8"
          direction="all"
          onDirectionChange={vi.fn()}
          keyword=""
          onKeywordChange={vi.fn()}
          matchCount={0}
          showMatchCount={false}
          paused={false}
          onTogglePause={vi.fn()}
          onOpenNoteInput={onOpenNoteInput}
          noteInputOpen={false}
        />,
      );
    });
    const noteBtn = host.querySelector<HTMLButtonElement>('button.terminal-note-trigger')!;
    expect(noteBtn).not.toBeNull();
    act(() => { noteBtn.click(); });
    expect(onOpenNoteInput).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <TerminalFilterBar
          encoding="UTF-8"
          direction="all"
          onDirectionChange={vi.fn()}
          keyword=""
          onKeywordChange={vi.fn()}
          matchCount={0}
          showMatchCount={false}
          paused={false}
          onTogglePause={vi.fn()}
        />,
      );
    });
    expect(host.querySelector('button.terminal-note-trigger')).toBeNull();
  });
});
