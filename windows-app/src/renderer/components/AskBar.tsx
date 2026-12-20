import { FormEvent, useState } from 'react';

interface AskBarProps {
  disabled: boolean;
  onSubmit: (text: string) => void;
}

export function AskBar({ disabled, onSubmit }: AskBarProps) {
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
          className="mic-btn"
          disabled
          title="Push-to-talk audio lands in Milestone 2 (Ctrl+Shift+Space)"
          aria-label="Microphone coming in Milestone 2"
        >
          Mic
        </button>
        <input
          className="ask-input"
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Ask Freefall to do something..."
          disabled={disabled}
          aria-label="Ask Freefall"
        />
        <button type="submit" className="send-btn" disabled={disabled || !draft.trim()}>
          Run
        </button>
      </form>
      <div className="hint-row" style={{ marginTop: 5 }}>
        <span>
          Stop: <span className="kbd">Ctrl+Alt+X</span>
        </span>
        <span>
          Talk (M2): <span className="kbd">Ctrl+Shift+Space</span>
        </span>
      </div>
    </div>
  );
}
