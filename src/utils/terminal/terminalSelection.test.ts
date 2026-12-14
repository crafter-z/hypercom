// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { clearTerminalTextSelection, readTerminalTextSelection } from './terminalSelection';

function setup() {
  const out = document.createElement('div');
  out.innerHTML = '<div class="terminal-line" data-seq="10"><span class="terminal-direction">RX</span><span class="terminal-content">ABC<mark>DEF</mark></span></div>' +
    '<div class="terminal-line" data-seq="22" style="display:none"><span class="terminal-timestamp">12:00</span><span class="terminal-content"> 中🙂<br>  x </span></div>' +
    '<div class="terminal-line" data-seq="23"><span class="terminal-content"></span></div>' +
    '<div class="terminal-line" data-seq="30"><span class="terminal-content">XYZ</span></div>';
  const other = document.createElement('div');
  other.textContent = 'elsewhere';
  document.body.append(out, other);
  const payloads = [...out.querySelectorAll('.terminal-content')];
  return { out, other, payloads, selection: document.getSelection()! };
}

afterEach(() => { document.getSelection()?.removeAllRanges(); document.body.replaceChildren(); });

describe('native terminal selection', () => {
  it('keeps exact partial payloads, hidden rows, whitespace and empty record boundaries', () => {
    const {out, payloads, selection} = setup();
    selection.setBaseAndExtent(payloads[3].firstChild!, 2, payloads[0].firstChild!, 2);
    expect(readTerminalTextSelection(out)).toEqual({ text: 'CDEF\n 中🙂\n  x \n\nXY', seqs: [10, 22, 23, 30] });
  });

  it('preserves a selected record separator even with empty endpoint slices', () => {
    const { out, payloads, selection } = setup();
    const mark = payloads[0].querySelector('mark')!.firstChild!;
    selection.setBaseAndExtent(mark, 3, payloads[1].firstChild!, 0);
    expect(readTerminalTextSelection(out).text).toBe('\n');
  });

  it('fills an unmounted interval between endpoints through the supplied visible projection', () => {
    const { out, payloads, selection } = setup();
    payloads[1].parentElement!.remove();
    payloads[2].parentElement!.remove();
    selection.setBaseAndExtent(payloads[0].firstChild!, 1, payloads[3].firstChild!, 1);
    const readGap = (from: number, to: number) => {
      expect([from, to]).toEqual([11, 29]);
      return [{ seq: 21, text: 'virtualized' }];
    };
    expect(readTerminalTextSelection(out, readGap)).toEqual({ text: 'BCDEF\nvirtualized\nX', seqs: [10, 21, 30] });
  });

  it('clips a drag leaving the originating pane and never reads a selection started outside', () => {
    const {out, other, payloads, selection} = setup();
    selection.setBaseAndExtent(payloads[3].firstChild!, 1, other.firstChild!, 3);
    expect(readTerminalTextSelection(out)).toEqual({text: 'YZ', seqs: [30]});
    selection.setBaseAndExtent(other.firstChild!, 3, payloads[3].firstChild!, 1);
    expect(readTerminalTextSelection(out)).toEqual({text: '', seqs: []});
    clearTerminalTextSelection(out);
    expect(selection.isCollapsed).toBe(false);
  });
});
