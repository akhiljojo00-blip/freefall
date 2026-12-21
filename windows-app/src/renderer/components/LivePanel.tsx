import type { LiveStatus } from '../../shared/ipcTypes';

interface LivePanelProps {
  live: LiveStatus;
  micLevel: number;
  disabled: boolean;
  onStart: (speak: boolean) => void;
  onStop: () => void;
  onToggleSpeak: (speak: boolean) => void;
}

export function LivePanel({
  live,
  micLevel,
  disabled,
  onStart,
  onStop,
  onToggleSpeak
}: LivePanelProps) {
  const toggleLive = () => {
    if (live.on) {
      onStop();
    } else {
      onStart(live.speak);
    }
  };

  const pulseSpread = live.on ? Math.round(2 + micLevel * 6) : 0;
  const pulseAlpha = live.on ? (0.2 + micLevel * 0.45).toFixed(2) : '0';

  const subtitle = live.on
    ? live.userSpeaking
      ? 'Listening…'
      : live.agentSpeaking
        ? 'Speaking…'
        : live.provider
          ? `Connected to ${live.provider}`
          : 'Listening and watching'
    : 'Fast real-time Gemini Live voice + screen';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div className="live-row">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span
            className={`status-dot${live.on ? (live.userSpeaking || micLevel > 0.04 ? ' listening' : ' working') : ''}`}
            style={
              live.on
                ? { boxShadow: `0 0 0 ${pulseSpread}px rgba(255, 114, 70, ${pulseAlpha})` }
                : undefined
            }
          />
          <div className="live-copy">
            <span className="live-title">Live</span>
            <span className="live-sub">{subtitle}</span>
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
