import type { LiveStatus } from '../../shared/ipcTypes';

interface LivePanelProps {
  live: LiveStatus;
  disabled: boolean;
  onStart: (speak: boolean) => void;
  onStop: () => void;
  onToggleSpeak: (speak: boolean) => void;
}

export function LivePanel({ live, disabled, onStart, onStop, onToggleSpeak }: LivePanelProps) {
  return (
    <section className="card" aria-label="Live voice mode">
      <div className="card-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className={`dot ${live.on ? 'connected' : ''}`} />
          <span className="card-label">Live Mode</span>
          {live.on && live.userSpeaking && <span className="badge done">You</span>}
          {live.on && live.agentSpeaking && <span className="badge">Agent</span>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <label className="speak-toggle" title="Play agent spoken audio (PCM16 24 kHz)">
            <input
              type="checkbox"
              checked={live.speak}
              onChange={(e) => onToggleSpeak(e.target.checked)}
            />
            Speak
          </label>
          {live.on ? (
            <button type="button" className="btn danger" onClick={onStop}>
              Stop Live
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              disabled={disabled}
              onClick={() => onStart(live.speak)}
            >
              Start Live
            </button>
          )}
        </div>
      </div>

      {live.error && <div className="live-error">{live.error}</div>}

      {live.on && (
        <div className="mode-note">
          {live.provider ? `Provider: ${live.provider}` : 'Streaming voice and screen'}
          {live.fps ? ` · ${live.fps} fps` : ''}
        </div>
      )}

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
    </section>
  );
}
