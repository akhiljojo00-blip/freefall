import { FormEvent, useState } from 'react';

interface AskBarProps {
  disabled: boolean;
  listening: boolean;
  onSubmit: (text: string) => void;
  onToggleMic: () => void;
}

export function AskBar({ disabled, listening, onSubmit, onToggleMic }: AskBarProps) {
  const [draft, setDraft] = useState('');

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || disabled) return;
    onSubmit(trimmed);
    setDraft('');
  };

  return (
    <div>
      <form className="ask-bar" onSubmit={handleSubmit}>
        <button
          type="button"
          className={`mic-btn ${listening ? 'recording' : ''}`}
          disabled={disabled && !listening}
          onClick={onToggleMic}
          title={
            listening
              ? 'Stop Push-to-Talk (Ctrl+Shift+Space)'
              : 'Start Push-to-Talk (Ctrl+Shift+Space)'
          }
          aria-label={listening ? 'Stop recording' : 'Start push to talk'}
        >
          {listening ? '■' : '●'}
        </button>
        <input
          className="ask-input"
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={listening ? 'Listening... click stop or Ctrl+Shift+Space' : 'Ask Freefall to do something...'}
          disabled={disabled || listening}
          aria-label="Ask Freefall"
        />
        <button type="submit" className="send-btn" disabled={disabled || listening || !draft.trim()}>
          Run
        </button>
      </form>
      <div className="hint-row" style={{ marginTop: 5 }}>
        <span>
          Stop: <span className="kbd">Ctrl+Alt+X</span>
        </span>
        <span>
          Talk: <span className="kbd">Ctrl+Shift+Space</span>
        </span>
      </div>
    </div>
  );
}
