import { useState } from 'react';

interface AnswerCardProps {
  text: string;
  onCopy: (text: string) => void;
  onDismiss: () => void;
}

export function AnswerCard({ text, onCopy, onDismiss }: AnswerCardProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    onCopy(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <section className="card" aria-label="Brain answer">
      <div className="card-header">
        <span className="card-label">Answer</span>
        <button type="button" className="link-btn" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
      <div className="card-text">{text}</div>
      <div className="card-actions">
        <button type="button" className="btn" onClick={handleCopy}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </section>
  );
}
