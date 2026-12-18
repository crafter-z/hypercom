/**
 * Terminal display pipeline hook — UI-local display modes backed by the
 * viewport manager (方案B, issue #14).
 *
 * Owns the direction + keyword filter inputs (debounced) and the pause
 * toggle. The actual filtering (incremental seq matching) lives in
 * `TerminalViewportManager` — the hook just pushes debounced values into it.
 *
 * This state is deliberately NOT in Zustand — it resets on tab remount.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { compileLineFilterRegex, type DirectionFilter } from '../../utils/lineFilter';
import type { TerminalViewportManager } from '../../utils/terminal/viewportManager';

interface UseTerminalDisplayOptions {
  vm: TerminalViewportManager;
  /** Effective flag: caller disables it outside text display. */
  hideAsciiNoise?: boolean;
}

const KEYWORD_DEBOUNCE_MS = 200;

export function useTerminalDisplay({ vm, hideAsciiNoise = false }: UseTerminalDisplayOptions) {
  const [directionFilter, setDirectionFilter] = useState<DirectionFilter>('all');
  const [keywordInput, setKeywordInput] = useState('');
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  const [filterRegex, setFilterRegex] = useState(false);
  const [filterExclude, setFilterExclude] = useState(false);
  const [paused, setPaused] = useState(false);
  const vmRef = useRef(vm);
  vmRef.current = vm;

  // Debounce keyword filter input — only refilter on the debounced value.
  useEffect(() => {
    const handle = setTimeout(() => setDebouncedKeyword(keywordInput), KEYWORD_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [keywordInput]);

  const filterRegexError = useMemo(() => {
    if (!filterRegex || !debouncedKeyword.trim()) return null;
    return compileLineFilterRegex(debouncedKeyword).error;
  }, [filterRegex, debouncedKeyword]);

  // Push filter changes into the manager (full recompute, one render).
  useEffect(() => {
    vm.setFilter(directionFilter, debouncedKeyword, hideAsciiNoise, {
      isRegex: filterRegex,
      exclude: filterExclude,
    });
  }, [vm, directionFilter, debouncedKeyword, hideAsciiNoise, filterRegex, filterExclude]);

  // Pause freezes the rendered window at the current newest line; data keeps
  // accumulating in the ring buffer. The manager state is pushed from an
  // effect so a remount (pop-out reattach) re-syncs UI and manager instead of
  // leaving a stale frozenSeq behind.
  useEffect(() => {
    vmRef.current.setPaused(paused);
  }, [vm, paused]);

  const togglePause = useCallback(() => setPaused((prev) => !prev), []);
  const toggleFilterRegex = useCallback(() => setFilterRegex((prev) => !prev), []);
  const toggleFilterExclude = useCallback(() => setFilterExclude((prev) => !prev), []);

  return {
    directionFilter,
    setDirectionFilter,
    keywordInput,
    setKeywordInput,
    debouncedKeyword,
    filterRegex,
    setFilterRegex,
    toggleFilterRegex,
    filterExclude,
    setFilterExclude,
    toggleFilterExclude,
    filterRegexError,
    paused,
    togglePause,
  };
}
