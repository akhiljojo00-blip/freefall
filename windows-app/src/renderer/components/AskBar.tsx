import { FormEvent, useState } from 'react';

interface AskBarProps {
  disabled: boolean;
  listening: boolean;
  transcribing?: boolean;
  transcribingSec?: number;
  micLevel: number;
  onSubmit: (text: string) => Promise<boolean>;
  onToggleMic: () => void;
}

export function AskBar({
  disabled,
  listening,
  transcribing = false,
  transcribingSec = 0,
  micLevel,
  onSubmit,
  onToggleMic
}: AskBarProps) {
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || disabled || submitting) return;
    setSubmitting(true);
    try {
      const ok = await onSubmit(trimmed);
      if (ok) {
        setDraft('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const ringSpread = listening ? Math.round(2 + micLevel * 8) : 0;
  const ringAlpha = listening ? (0.2 + micLevel * 0.4).toFixed(2) : '0';

  const placeholder = listening
    ? 'Listening… press to finish'
    : transcribing
      ? `Transcribing… (${transcribingSec}s)`
      : 'Ask Freefall to do something';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <form className="ask-field" onSubmit={(e) => void handleSubmit(e)}>
        <button
          type="button"
          className={`mic-circle${listening ? ' recording' : ''}`}
          style={
            listening
              ? { boxShadow: `0 0 0 ${ringSpread}px rgba(255, 114, 70, ${ringAlpha})` }
              : undefined
          }
          disabled={disabled && !listening}
          onClick={onToggleMic}
          title={listening ? 'Stop listening (Ctrl+Shift+Space)' : 'Talk (Ctrl+Shift+Space)'}
          aria-label={listening ? 'Stop listening' : 'Talk'}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            {listening ? (
              <rect x="6" y="6" width="12" height="12" rx="2" />
            ) : (
              <path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Zm5-3a1 1 0 1 0-2 0 3 3 0 0 1-6 0 1 1 0 1 0-2 0 5 5 0 0 0 4 4.9V19H9a1 1 0 1 0 0 2h6a1 1 0 1 0 0-2h-2v-3.1A5 5 0 0 0 17 11Z" />
            )}
          </svg>
        </button>
        <input
          className="ask-input"
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={placeholder}
          disabled={disabled || listening || submitting}
          aria-label="Ask Freefall"
        />
        {draft.trim() && !listening && (
          <button type="submit" className="run-btn" disabled={disabled || submitting}>
            {submitting ? 'Sending…' : 'Run'}
          </button>
        )}
      </form>
      <div className="hint-row">
        <span>
          Talk <span className="keycap">Ctrl+Shift+Space</span>
        </span>
        <span>
          Stop <span className="keycap">Ctrl+Alt+X</span>
        </span>
      </div>
    </div>
  );
}
