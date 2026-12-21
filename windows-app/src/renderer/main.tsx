import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles.css';

function formatRendererError(prefix: string, err: unknown): string {
  if (err instanceof Error) {
    const firstFrame = err.stack?.split('\n')[1]?.trim();
    return `${prefix}: ${err.message}${firstFrame ? ` (${firstFrame})` : ''}`;
  }
  return `${prefix}: ${String(err)}`;
}

window.addEventListener('error', (event) => {
  const detail = event.error
    ? formatRendererError('Renderer error', event.error)
    : `Renderer error: ${event.message || 'Unknown error'}${event.filename ? ` at ${event.filename}:${event.lineno}` : ''}`;
  void window.freefall?.reportRendererError?.(detail.slice(0, 1000));
});

window.addEventListener('unhandledrejection', (event) => {
  const detail = formatRendererError('Unhandled promise rejection', event.reason);
  void window.freefall?.reportRendererError?.(detail.slice(0, 1000));
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
