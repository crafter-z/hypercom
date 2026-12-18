/**
 * Terminal filter strip — extracted from TerminalView.
 *
 * Direction (All/TX/RX) + keyword filtering with a live match readout,
 * pause/resume of the display, the per-tab display controls (scroll lock,
 * timestamp, string/HEX format), and the per-port encoding selector
 * (encoding switches re-decode existing content via setTerminalEncoding).
 *
 * Built on the .segmented / .toolbar-input / .icon-btn / .chip primitives.
 */
import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Pause, Play, Pin, Clock, WrapText, Search, BookmarkPlus, X } from 'lucide-react';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { getRxPipeline } from '../../utils/rxPipeline';
import type { DisplayFormat, Encoding, TerminalState } from '../../types';
import type { DirectionFilter } from '../../utils/lineFilter';
import type { SafeRegexError } from '../../utils/safeRegex';
import { SegmentedControl } from '../shared/SegmentedControl';
import '../../styles/terminal-filter.css';

const DIRECTION_LABEL_KEYS: Record<DirectionFilter, string> = {
  all: 'terminal.filter.all',
  TX: 'terminal.filter.txOnly',
  RX: 'terminal.filter.rxOnly',
};

const DIRECTION_OPTIONS: DirectionFilter[] = ['all', 'TX', 'RX'];

const ENCODING_OPTIONS: Encoding[] = ['ASCII', 'UTF-8', 'GBK', 'ISO-8859-1'];

interface TerminalFilterBarProps {
  portId?: string;
  configId?: string;
  onConfigChange?: (patch: Partial<TerminalState>) => void;
  grouped?: boolean;
  /** Effective Pin state comes from group transport when grouped. */
  onToggleScrollLock?: () => void;
  scrollLockDisabled?: boolean;
  timelineControl?: React.ReactNode;
  encoding: Encoding | undefined;
  scrollLocked?: boolean;
  showTimestamp?: boolean;
  displayFormat?: DisplayFormat;
  hideAsciiNoise?: boolean;
  wordWrap?: boolean;
  direction: DirectionFilter;
  onDirectionChange: (d: DirectionFilter) => void;
  keyword: string;
  onKeywordChange: (k: string) => void;
  filterRegex?: boolean;
  onToggleFilterRegex?: () => void;
  filterExclude?: boolean;
  onToggleFilterExclude?: () => void;
  filterRegexError?: SafeRegexError | null;
  matchCount: number;      // visible line count while the keyword filter is active
  showMatchCount: boolean; // true when a complete debounced keyword result is available
  paused: boolean;
  onTogglePause: () => void;
  onOpenSearch?: () => void;
  searchOpen?: boolean;
  onOpenNoteInput?: () => void;
  noteInputOpen?: boolean;
  viewPicker?: React.ReactNode;
}

const TerminalFilterBar: React.FC<TerminalFilterBarProps> = ({
  portId,
  configId,
  onConfigChange,
  grouped,
  onToggleScrollLock,
  scrollLockDisabled,
  timelineControl,
  encoding,
  scrollLocked,
  showTimestamp,
  displayFormat,
  hideAsciiNoise = false,
  wordWrap = false,
  direction,
  onDirectionChange,
  keyword,
  onKeywordChange,
  filterRegex = false,
  onToggleFilterRegex,
  filterExclude = false,
  onToggleFilterExclude,
  filterRegexError = null,
  matchCount,
  showMatchCount,
  paused,
  onTogglePause,
  onOpenSearch,
  searchOpen = false,
  onOpenNoteInput,
  noteInputOpen = false,
  viewPicker,
}) => {
  const { t } = useTranslation();
  const updateConfig = useCallback((patch: Partial<TerminalState>) => {
    if (onConfigChange) onConfigChange(patch);
    else if (portId) useTerminalStore.getState().setTerminalConfig(portId, patch);
  }, [portId, onConfigChange]);

  // Escape clears the keyword filter (stopPropagation so the terminal
  // container's Escape → close-search handler doesn't also fire).
  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onKeywordChange('');
    }
  }, [onKeywordChange]);

  // Encoding switches apply straight to this port's decode pipeline and
  // re-decode existing content; the bar itself needs no re-render, so write
  // through getState() without subscribing. Flush the RX pipeline's pending
  // tail under the OLD encoding first — otherwise a partially-buffered line
  // (e.g. a half GBK char) would be re-decoded under the new label and
  // corrupt the seam.
  const handleEncodingChange = useCallback((value: string) => {
    if (portId) {
      getRxPipeline().flushAndReset(portId);
      useTerminalStore.getState().setTerminalEncoding(portId, value as Encoding);
    } else updateConfig({ encoding: value as Encoding });
  }, [portId, updateConfig]);

  return (
    <div className="terminal-filter-bar">
      {/* Primary cluster: view picker / timeline entry / direction / keyword.
          Kept together so the responsive rules can put the action cluster on
          its own full-width row in a narrow split pane instead of letting it
          shrink past the right edge. */}
      <div className="terminal-filter-main">
        {viewPicker}
        {timelineControl}
        <select
          className="select terminal-bar-select terminal-direction-select"
          aria-label={t('terminal.filter.direction')}
          title={t('terminal.filter.direction')}
          value={direction}
          onChange={event => onDirectionChange(event.target.value as DirectionFilter)}
        >
          {DIRECTION_OPTIONS.map(d => <option key={d} value={d}>{t(DIRECTION_LABEL_KEYS[d])}</option>)}
        </select>
        <div
          className={`terminal-filter-keyword-wrap${filterRegexError ? ' has-error' : ''}`}
          title={filterRegexError ? t('terminal.filterRegexInvalid', 'Invalid or unsafe regular expression') : undefined}
        >
          <input
            type="text"
            className="toolbar-input"
            value={keyword}
            placeholder={t('terminal.filter.keywordPlaceholder')}
            aria-invalid={filterRegexError ? true : undefined}
            onChange={(e) => onKeywordChange(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          {keyword && (
            <button
              type="button"
              className="terminal-filter-keyword-clear"
              onClick={() => onKeywordChange('')}
              title={t('sidebar.search.clear')}
              aria-label={t('sidebar.search.clear')}
            >
              <X size={12} />
            </button>
          )}
        </div>
        <button
          type="button"
          className={`icon-btn terminal-filter-mode-btn${filterRegex ? ' active' : ''}`}
          onClick={onToggleFilterRegex}
          aria-pressed={filterRegex}
          aria-label={t('terminal.filterRegex', 'Regular expression')}
          title={t('terminal.filterRegex', 'Regular expression')}
        >
          .*
        </button>
        <button
          type="button"
          className={`icon-btn terminal-filter-mode-btn${filterExclude ? ' active' : ''}`}
          onClick={onToggleFilterExclude}
          aria-pressed={filterExclude}
          aria-label={t('terminal.filterExclude', 'Exclude matches')}
          title={t('terminal.filterExclude', 'Exclude matches')}
        >
          !
        </button>
        {showMatchCount && (
          <span className={`chip terminal-filter-count${matchCount === 0 ? ' no-results' : ''}`}>
            {t('terminal.filter.matchCount', { count: matchCount })}
          </span>
        )}
      </div>
      <div className="terminal-filter-actions">
        {paused && (
          <span className="terminal-filter-paused">
            <span className="terminal-filter-paused-dot" />
            {t('terminal.filter.paused')}
          </span>
        )}
        {onOpenSearch && (
          <button
            type="button"
            className={`icon-btn terminal-search-trigger${searchOpen ? ' active' : ''}`}
            onClick={onOpenSearch}
            title={t('terminal.filter.searchTooltip')}
            aria-label={t('terminal.filter.search')}
            aria-pressed={searchOpen}
          >
            <Search size={13} />
          </button>
        )}
        {onOpenNoteInput && (
          <button
            type="button"
            className={`icon-btn terminal-note-trigger${noteInputOpen ? ' active' : ''}`}
            onClick={onOpenNoteInput}
            title={t('terminal.note.buttonTooltip', 'Insert bookmark note (Ctrl+Shift+M)')}
            aria-label={t('terminal.note.buttonLabel', 'Insert note')}
            aria-pressed={noteInputOpen}
          >
            <BookmarkPlus size={13} />
          </button>
        )}
        <button
          type="button"
          className={`icon-btn${paused ? ' active-warn' : ''}`}
          onClick={onTogglePause}
          title={paused ? t('terminal.filter.resume') : t('terminal.filter.pause')}
          aria-pressed={paused}
        >
          {paused ? <Play size={13} /> : <Pause size={13} />}
        </button>
        <label
          className={`checkbox-wrapper terminal-noise-filter${displayFormat !== 'string' ? ' is-disabled' : ''}`}
          title={displayFormat !== 'string' ? t('terminal.filter.textViewOnly') : t('terminal.filter.asciiNoiseHelp')}
        >
          <input
            type="checkbox"
            checked={hideAsciiNoise}
            disabled={displayFormat !== 'string'}
            onChange={event => updateConfig({ hideAsciiNoise: event.target.checked })}
          />
          <span className="terminal-noise-label">{t('terminal.filter.hideAsciiNoise')}</span>
        </label>
        <div className="terminal-filter-display-group">
          <button
            type="button"
            className={`icon-btn${scrollLocked ? ' active' : ''}`}
            title={t(scrollLockDisabled ? 'timeline.liveUnavailable' : grouped ? 'timeline.groupScrollLock' : 'paramsSection.scrollLock')}
            disabled={scrollLockDisabled}
            aria-pressed={!!scrollLocked}
            onClick={onToggleScrollLock ?? (() => updateConfig({ scrollLocked: !scrollLocked }))}
          >
            <Pin size={13} />
          </button>
          <button
            type="button"
            className={`icon-btn${showTimestamp ? ' active' : ''}`}
            title={t('paramsSection.timestamp')}
            aria-pressed={!!showTimestamp}
            onClick={() => updateConfig({ showTimestamp: !showTimestamp })}
          >
            <Clock size={13} />
          </button>
          <button
            type="button"
            className={`icon-btn terminal-wrap-toggle${wordWrap && displayFormat === 'string' ? ' active' : ''}`}
            title={displayFormat !== 'string' ? t('terminal.filter.textViewOnly') : t('terminal.filter.wordWrapHelp')}
            aria-label={t('terminal.filter.wordWrap')}
            aria-pressed={wordWrap && displayFormat === 'string'}
            disabled={displayFormat !== 'string'}
            onClick={() => updateConfig({ wordWrap: !wordWrap })}
          >
            <WrapText size={13} />
          </button>
          <SegmentedControl<DisplayFormat>
            aria-label={t('quickSend.format')}
            value={displayFormat ?? 'string'}
            options={[{ value: 'hex', label: 'HEX' }, { value: 'string', label: t('paramsSection.displayFormat.string') }]}
            onChange={format => updateConfig({ displayFormat: format })}
          />
        </div>
        <div className="terminal-bar-field" title={t('pane.toolbar.encodingLabel')}>
          <label className="eyebrow terminal-encoding-label" htmlFor={`terminal-encoding-${configId ?? portId}`}>
            {t('pane.toolbar.encodingLabel')}
          </label>
          <select
            id={`terminal-encoding-${configId ?? portId}`}
            className="select terminal-bar-select"
            aria-label={t('pane.toolbar.encodingLabel')}
            value={encoding || 'UTF-8'}
            onChange={(e) => handleEncodingChange(e.target.value)}
          >
            {ENCODING_OPTIONS.map((enc) => (
              <option key={enc} value={enc}>{enc}</option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
};

export default TerminalFilterBar;
