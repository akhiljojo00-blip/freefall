import type { LiveStatus } from '../../shared/ipcTypes';

interface LivePanelProps {
  live: LiveStatus;
  disabled: boolean;
  onStart: (speak: boolean) => void;
  onStop: () => void;
  onToggleSpeak: (speak: boolean) => void;
}

export function LivePanel({ live, disabled, onStart, onStop, onToggleSpeak }: LivePanelProps) {
  const toggleLive = () => {
    if (live.on) {
      onStop();
    } else {
      onStart(live.speak);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div className="live-row">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span className={`status-dot${live.on ? ' working' : ''}`} />
          <div className="live-copy">
            <span className="live-title">Live</span>
            <span className="live-sub">
              {live.on
                ? live.provider
                  ? `Connected to ${live.provider}`
                  : 'Listening and watching'
                : 'Talk while it watches and plans'}
            </span>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {live.on && (
            <label className="speak-toggle" title="Play spoken responses">
              <input
                type="checkbox"
                checked={live.speak}
                onChange={(e) => onToggleSpeak(e.target.checked)}
              />
              Speak
            </label>
          )}
          <button
            type="button"
            role="switch"
            aria-checked={live.on}
            aria-label="Live mode"
            className={`canopy-switch${live.on ? ' on' : ''}`}
            disabled={disabled && !live.on}
            onClick={toggleLive}
          >
            <span className="canopy-thumb" />
          </button>
        </div>
      </div>

      {live.error && <div className="live-error">{live.error}</div>}

      {live.transcript.length > 0 && (
        <div className="transcript-box" aria-live="polite">
          {live.transcript.map((entry) => (
            <div key={entry.id} className={`transcript-row ${entry.role}`}>
              <span className="transcript-role">{entry.role === 'user' ? 'You' : 'Agent'}:</span>{' '}
              <span>{entry.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
