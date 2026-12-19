import React from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import i18n from '../../i18n';

interface PopoutErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class PopoutErrorBoundary extends React.Component<
  { children: React.ReactNode },
  PopoutErrorBoundaryState
> {
  state: PopoutErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: unknown): PopoutErrorBoundaryState {
    const message = error instanceof Error ? error.message : String(error ?? '');
    return { hasError: true, message };
  }

  componentDidCatch(error: unknown): void {
    console.error('[PopoutErrorBoundary] uncaught popout render error:', error);
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, message: '' });
  };

  private handleClose = (): void => {
    void getCurrentWindow().close().catch((err) => {
      console.debug('[PopoutErrorBoundary] close window failed:', err);
    });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <div
        role="alert"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '12px',
          height: '100vh',
          padding: '24px',
          background: 'var(--bg-primary, #1e1e1e)',
          color: 'var(--text-primary, #e5e5e5)',
          textAlign: 'center',
        }}
      >
        <h2 style={{ margin: 0, fontSize: '15px' }}>{i18n.t('app.errorBoundary.title')}</h2>
        {this.state.message && (
          <p style={{ margin: 0, fontSize: '12px', opacity: 0.75, maxWidth: '420px', wordBreak: 'break-word' }}>
            {this.state.message}
          </p>
        )}
        <div style={{ display: 'flex', gap: '8px' }}>
          <button type="button" className="btn btn-primary" onClick={this.handleRetry}>
            {i18n.t('app.errorBoundary.retry')}
          </button>
          <button type="button" className="btn btn-secondary" onClick={this.handleClose}>
            {i18n.t('popout.close')}
          </button>
        </div>
      </div>
    );
  }
}
