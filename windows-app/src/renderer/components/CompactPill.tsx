import { DropMark, type DropVisualState } from './DropMark';

interface CompactPillProps {
  label: string;
  dropState: DropVisualState;
  listening: boolean;
  micLevel: number;
  capturing: boolean;
  disabled: boolean;
  onExpand: () => void;
  onToggleMic: () => void;
}

export function CompactPill({
  label,
  dropState,
  listening,
  micLevel,
  capturing,
  disabled,
  onExpand,
  onToggleMic
}: CompactPillProps) {
  const shellClass = `pill-shell drag-region${listening ? ' listening' : ''}${capturing ? ' capturing' : ''}`;
  const ringSpread = listening ? Math.round(2 + micLevel * 7) : 0;
  const ringAlpha = listening ? (0.2 + micLevel * 0.4).toFixed(2) : '0';

  return (
    <div className={shellClass} onDoubleClick={onExpand} title="Double-click or press expand to open Freefall">
      <DropMark size={20} state={dropState} />
      <span className="pill-label">{label}</span>
      <div className="pill-actions no-drag">
        <button
          type="button"
          className={`mic-circle${listening ? ' recording' : ''}`}
          style={{
            width: 26,
            height: 26,
            ...(listening
              ? { boxShadow: `0 0 0 ${ringSpread}px rgba(255, 114, 70, ${ringAlpha})` }
              : {})
          }}
          disabled={disabled && !listening}
          onClick={onToggleMic}
          title={listening ? 'Stop Push-to-Talk' : 'Push-to-Talk (Ctrl+Shift+Space)'}
          aria-label={listening ? 'Stop listening' : 'Start listening'}
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            {listening ? (
              <rect x="6" y="6" width="12" height="12" rx="2" />
            ) : (
              <path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Zm5-3a1 1 0 1 0-2 0 3 3 0 0 1-6 0 1 1 0 1 0-2 0 5 5 0 0 0 4 4.9V19H9a1 1 0 1 0 0 2h6a1 1 0 1 0 0-2h-2v-3.1A5 5 0 0 0 17 11Z" />
            )}
          </svg>
        </button>
        <button
          type="button"
          className="icon-btn"
          style={{ width: 24, height: 24 }}
          onClick={onExpand}
          title="Expand command box"
          aria-label="Expand command box"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
          </svg>
        </button>
      </div>
    </div>
  );
}
