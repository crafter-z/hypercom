/** Owned DOM selection only. A drag may end outside the output; clip it
 * to the output it started in rather than borrowing text from another pane. */
export function terminalSelectionRanges(root: HTMLElement): Range[] {
  const selection = root.ownerDocument.getSelection();
  if (!selection?.anchorNode || selection.isCollapsed || !root.contains(selection.anchorNode)) return [];
  let bounds: Range | undefined;
  const ranges: Range[] = [];
  for (let i = 0; i < selection.rangeCount; i++) {
    const live = selection.getRangeAt(i);
    if (live.collapsed) continue;
    if (root.contains(live.startContainer) && root.contains(live.endContainer)) {
      ranges.push(live);
      continue;
    }
    if (!live.intersectsNode(root)) continue;
    if (!bounds) {
      bounds = root.ownerDocument.createRange();
      bounds.selectNodeContents(root);
    }
    const range = intersect(live, bounds);
    if (range) ranges.push(range);
  }
  return ranges;
}

function intersect(range: Range, bounds: Range): Range | null {
  const clipped = range.cloneRange();
  if (clipped.compareBoundaryPoints(Range.START_TO_START, bounds) < 0)
    clipped.setStart(bounds.startContainer, bounds.startOffset);
  if (clipped.compareBoundaryPoints(Range.END_TO_END, bounds) > 0)
    clipped.setEnd(bounds.endContainer, bounds.endOffset);
  return clipped.collapsed ? null : clipped;
}

export function clearTerminalTextSelection(root: HTMLElement): void {
  if (terminalSelectionRanges(root).length) root.ownerDocument.getSelection()?.removeAllRanges();
}

/** Serialize payloads (not non-selectable timestamp/direction cells). Read
 * the DOM Range, not its layout text, so parked rows and whitespace survive
 * and visual wrapping never inserts a record separator. */
export function readTerminalTextSelection(
  root: HTMLElement,
  readGap?: (from: number, to: number) => Iterable<{ seq: number; text: string }>,
): { text: string; seqs: number[] } {
  const ranges = terminalSelectionRanges(root);
  if (!ranges.length) return { text: '', seqs: [] };
  const rows = root.querySelectorAll<HTMLElement>('.terminal-line[data-seq]');
  const seqs = new Set<number>();
  const parts: string[] = [];
  for (const range of ranges) {
    const lines: string[] = [];
    let previousSeq: number | null = null;
    for (const row of rows) {
      if (!range.intersectsNode(row)) continue;
      const content = row.querySelector('.terminal-content');
      if (!content || !range.intersectsNode(content)) continue;
      const bounds = root.ownerDocument.createRange();
      bounds.selectNodeContents(content);
      const selected = intersect(range, bounds);
      if (!selected && content.hasChildNodes() && !content.contains(range.startContainer) && !content.contains(range.endContainer)) continue;
      const fragment = selected?.cloneContents();
      fragment?.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
      const seq = Number(row.dataset.seq);
      if (readGap && previousSeq !== null && seq > previousSeq + 1) {
        for (const missing of readGap(previousSeq + 1, seq - 1)) {
          lines.push(missing.text);
          seqs.add(missing.seq);
        }
      }
      lines.push(fragment?.textContent ?? '');
      seqs.add(seq);
      previousSeq = seq;
    }
    if (lines.length) parts.push(lines.join('\n'));
  }
  return { text: parts.join('\n'), seqs: [...seqs] };
}
