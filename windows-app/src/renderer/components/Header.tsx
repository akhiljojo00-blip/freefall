import type { ConnectionState } from '../../shared/ipcTypes';

interface HeaderProps {
  connection: ConnectionState;
  label: string;
  capturing: boolean;
  listening: boolean;
  alwaysOnTop: boolean;
  onTogglePin: () => void;
  onMinimize: () => void;
  onOpenSettings?: () => void;
}

function statusMeta(
  connection: ConnectionState,
  label: string,
  listening: boolean
): { text: string; dotClass: string } {
  if (listening) {
    return { text: 'Listening', dotClass: 'listening' };
  }
  switch (connection) {
    case 'connected':
      return {
        text: label === 'Listening' ? 'Ready' : label,
        dotClass: 'connected'
      };
    case 'starting-brain':
      return { text: 'Starting brain', dotClass: 'connecting' };
    case 'connecting':
      return { text: 'Connecting', dotClass: 'connecting' };
    case 'error':
      return { text: 'Offline', dotClass: 'error' };
    case 'stopped':
      return { text: 'Stopped', dotClass: '' };
    default:
      return { text: 'Idle', dotClass: '' };
  }
}

export function Header({
  connection,
  label,
  capturing,
  listening,
  alwaysOnTop,
  onTogglePin,
  onMinimize,
  onOpenSettings
}: HeaderProps) {
  const status = statusMeta(connection, label, listening);

  return (
    <header className="app-header">
      <div className="brand">
        <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
          <path
            d="M16 4 C16 4 7 14.5 7 20 a9 9 0 0 0 18 0 C25 14.5 16 4 16 4 Z"
            fill="#6366f1"
          />
        </svg>
        <span className="brand-title">Freefall</span>
        <span className="status-pill" title={`Session state: ${status.text}`}>
          <span className={`dot ${status.dotClass}`} />
          {status.text}
        </span>
        {capturing && (
          <span className="capturing-pill" title="Screen frames are being sent for the active task">
            <span className="capturing-dot" />
            Capturing
          </span>
        )}
      </div>

      <div className="header-actions">
        {onOpenSettings && (
          <button
            type="button"
            className="icon-btn"
            onClick={onOpenSettings}
            title="Settings"
            aria-label="Open settings"
          >
            ⚙
          </button>
        )}
        <button
          type="button"
          className={`icon-btn ${alwaysOnTop ? 'active' : ''}`}
          onClick={onTogglePin}
          title={alwaysOnTop ? 'Always on top (on)' : 'Always on top (off)'}
          aria-label="Toggle always on top"
        >
          Pin
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={onMinimize}
          title="Hide to system tray"
          aria-label="Hide to tray"
        >
          –
        </button>
      </div>
    </header>
  );
}
