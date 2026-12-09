import React, { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Settings, X } from 'lucide-react';
import type { PluginViewPreference, PluginViewRect, PluginViewState } from '../../types/pluginViews';
import { isRetriablePluginViewFailure } from '../../utils/pluginViewRuntime';
import PluginViewPicker, { type PluginViewChoice } from '../shared/PluginViewPicker';

export interface PluginRightDockProps {
  width: number;
  choices: PluginViewChoice[];
  preference: PluginViewPreference | null;
  state: PluginViewState;
  zoomPercent: number;
  onSelect: (preference: PluginViewPreference | null) => void;
  onClose: () => void;
  onRetry: () => void;
  onOpenSettings: () => void;
  onPlace: (rect: PluginViewRect, visible: boolean) => void;
}

const PluginRightDock: React.FC<PluginRightDockProps> = ({
  width,
  choices,
  preference,
  state,
  zoomPercent,
  onSelect,
  onClose,
  onRetry,
  onOpenSettings,
  onPlace,
}) => {
  const { t } = useTranslation();
  const bodyRef = useRef<HTMLDivElement>(null);
  const onPlaceRef = useRef(onPlace);
  onPlaceRef.current = onPlace;

  const selected = preference ? `${preference.pluginId}/${preference.viewId}` : '';
  const pluginEffective = !!preference && state.status !== 'unavailable';
  const rejected = !!preference && state.status === 'unavailable';
  const retriable = isRetriablePluginViewFailure(state.code);
  const reasonKey = state.code ? `pluginViews.failure.${state.code}` : null;

  const unavailablePreference =
    preference && !choices.some((item) => `${item.preference.pluginId}/${item.preference.viewId}` === selected)
      ? { key: selected, label: `${preference.pluginId}: ${preference.viewId}` }
      : undefined;

  useLayoutEffect(() => {
    const element = bodyRef.current;
    if (!element) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = element.getBoundingClientRect();
        onPlaceRef.current(
          { x: rect.x, y: rect.y, width: rect.width, height: rect.height, zoomPercent },
          pluginEffective,
        );
      });
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    window.addEventListener('resize', update);
    window.addEventListener('focus', update);
    window.addEventListener('scroll', update, true);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('focus', update);
      window.removeEventListener('scroll', update, true);
      document.removeEventListener('visibilitychange', update);
      onPlaceRef.current({ x: 0, y: 0, width: 0, height: 0, zoomPercent }, false);
    };
  }, [
    pluginEffective,
    state.instanceId,
    zoomPercent,
    preference?.pluginId,
    preference?.viewId,
    preference?.installGeneration,
  ]);

  return (
    <aside className="plugin-right-dock" style={{ width }} aria-label={t('pluginDock.title')}>
      <div className="plugin-right-dock-header">
        <PluginViewPicker
          choices={choices}
          value={selected}
          rawOption={{ key: '', label: t('pluginDock.none') }}
          fallbackOption={unavailablePreference}
          triggerLabel={t('pluginDock.selectView')}
          title={t('pluginDock.selectView')}
          ariaLabel={t('pluginDock.selectView')}
          onSelect={(choice) => onSelect(choice?.preference ?? null)}
        />
        <button
          type="button"
          className="icon-btn plugin-right-dock-close"
          title={t('pluginDock.close')}
          aria-label={t('pluginDock.close')}
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </div>

      <div ref={bodyRef} className="plugin-right-dock-body">
        {!preference && (
          <div className="plugin-right-dock-empty">
            <strong>{choices.length > 0 ? t('pluginDock.selectView') : t('pluginDock.empty')}</strong>
            <p>{t('pluginDock.emptyHint')}</p>
          </div>
        )}

        {pluginEffective && state.status === 'loading' && (
          <div className="plugin-view-placeholder">{t('pluginViews.loading')}</div>
        )}

        {rejected && (
          <div className="plugin-view-placeholder">
            <strong>{t('pluginViews.unavailable')}</strong>
            <p>{reasonKey ? t(reasonKey) : state.error}</p>
            <p className="plugin-view-failure-hint">{t('pluginViews.failureHint')}</p>
            <div className="plugin-view-failure-actions">
              <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
                <Settings size={14} /> {t('pluginViews.openSettings')}
              </button>
              {retriable && (
                <button type="button" className="btn btn-sm" onClick={onRetry}>
                  {t('pluginViews.retry')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};

export default PluginRightDock;
