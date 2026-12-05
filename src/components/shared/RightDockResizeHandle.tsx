import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useSystemStore } from '../../stores/useSystemStore';
import { useDragResize } from './useDragResize';

const MIN_WIDTH = 240;
const MAX_WIDTH = 640;
const DEFAULT_WIDTH = 340;
const KEY_STEP = 16;
const SHIFT_KEY_STEP = 48;

/**
 * Vertical drag handle on the left edge of the right plugin dock.
 * Clamps `ui.rightDockWidth` to [240, 640] px while dragging or keyboard-resizing.
 * Styles live in `styles/plugin-dock.css` (`.right-dock-resize-handle`).
 */
const RightDockResizeHandle: React.FC = () => {
  const { t } = useTranslation();
  const rightDockWidth = useSystemStore((s) => s.ui.rightDockWidth);
  const setUIState = useSystemStore((s) => s.setUIState);
  const startWidthRef = useRef(rightDockWidth);

  const { dragging, onMouseDown } = useDragResize({
    axis: 'x',
    mode: 'delta',
    invert: true,
    onDragStart: () => {
      startWidthRef.current = useSystemStore.getState().ui.rightDockWidth;
    },
    onChange: (delta) => {
      const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidthRef.current + delta));
      if (next !== useSystemStore.getState().ui.rightDockWidth) {
        setUIState({ rightDockWidth: next });
      }
    },
  });

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const step = event.shiftKey ? SHIFT_KEY_STEP : KEY_STEP;
    const delta = event.key === 'ArrowLeft' ? step : -step;
    const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, rightDockWidth + delta));
    if (next !== rightDockWidth) {
      setUIState({ rightDockWidth: next });
    }
  };

  return (
    <div
      className={`right-dock-resize-handle${dragging ? ' dragging' : ''}`}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t('pluginDock.resize')}
      aria-valuenow={rightDockWidth}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      onMouseDown={onMouseDown}
      onKeyDown={handleKeyDown}
      onDoubleClick={() => setUIState({ rightDockWidth: DEFAULT_WIDTH })}
    />
  );
};

export default RightDockResizeHandle;
