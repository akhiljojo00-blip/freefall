import type { ConnectionState } from '../../shared/ipcTypes';
import { DropMark, type DropVisualState } from './DropMark';

interface HeaderProps {
  connection: ConnectionState;
  label: string;
  dropState: DropVisualState;
  capturing: boolean;
  listening: boolean;
  transcribing: boolean;
  transcribingSec: number;
  liveOn: boolean;
  hasActiveTask: boolean;
  alwaysOnTop: boolean;
  onCollapse: () => void;
  onTogglePin: () => void;
  onOpenSettings: () => void;
  onMinimize: () => void;
}

function statusDisplay(
  connection: ConnectionState,
  label: string,
  listening: boolean,
  transcribing: boolean,
  transcribingSec: number,
  liveOn: boolean,
  hasActiveTask: boolean
): { text: string; dotClass: string } {
  if (listening) return { text: 'Listening…', dotClass: 'listening' };
  if (transcribing) return { text: `Transcribing… (${transcribingSec}s)`, dotClass: 'working' };
  switch (connection) {
    case 'connected':
      if (label === 'Thinking') return { text: 'Thinking…', dotClass: 'working' };
      if (label === 'Working' || hasActiveTask) return { text: 'Working…', dotClass: 'working' };
      if (liveOn) return { text: 'Listening…', dotClass: 'listening' };
      if (label === 'Listening' || label === 'Ready' || !label) {
        return { text: 'Ready', dotClass: 'ready' };
      }
      return { text: label, dotClass: 'ready' };
    case 'starting-brain':
      return { text: 'Starting…', dotClass: 'connecting' };
    case 'connecting':
      return { text: 'Connecting…', dotClass: 'connecting' };
    case 'reconnecting':
      return { text: 'Reconnecting…', dotClass: 'connecting' };
    case 'error':
      return { text: 'Error', dotClass: 'error' };
    case 'stopped':
      return { text: 'Stopped', dotClass: '' };
    default:
      return { text: 'Idle', dotClass: '' };
  }
}

export function Header({
  connection,
  label,
  dropState,
  capturing,
  listening,
  transcribing,
  transcribingSec,
  liveOn,
  hasActiveTask,
  alwaysOnTop,
  onCollapse,
  onTogglePin,
  onOpenSettings,
  onMinimize
}: HeaderProps) {
  const status = statusDisplay(
    connection,
    label,
    listening,
    transcribing,
    transcribingSec,
    liveOn,
    hasActiveTask
  );

  return (
    <header className="popover-header drag-region">
      <div className="brand-group">
        <DropMark size={17} state={dropState} />
        <span className="brand-name">Freefall</span>
        <span className="status-chip">
          <span className={`status-dot ${status.dotClass}`} />
          {status.text}
        </span>
        {capturing && (
          <span className="status-chip capturing" title="Screen frames are being sent for the active task">
            <span className="status-dot capturing" />
            Live screen
          </span>
        )}
      </div>

      <div className="header-controls no-drag">
        <button
          type="button"
          className="icon-btn"
          onClick={onCollapse}
          title="Collapse to compact pill"
          aria-label="Collapse to compact pill"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />
          </svg>
        </button>
        <button
          type="button"
          className={`icon-btn${alwaysOnTop ? ' active' : ''}`}
          onClick={onTogglePin}
          title={alwaysOnTop ? 'Always on top (on)' : 'Always on top (off)'}
          aria-label="Toggle always on top"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 1 1 0 0 0 0-2H8a1 1 0 0 0 0 2 1 1 0 0 1 1 1v3.76Z" />
          </svg>
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={onOpenSettings}
          title="Settings"
          aria-label="Open settings"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
          </svg>
        </button>
        <button
          type="button"
          className="icon-btn close"
          onClick={onMinimize}
          title="Hide to system tray"
          aria-label="Hide to tray"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>
    </header>
  );
}
