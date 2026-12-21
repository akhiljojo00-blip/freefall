import { useEffect, useState } from 'react';
import type { PendingConfirm } from '../../shared/ipcTypes';

interface ConsentModalProps {
  confirm: PendingConfirm;
  onReply: (confirmId: string, approved: boolean) => void;
}

export function ConsentModal({ confirm, onReply }: ConsentModalProps) {
  const [remaining, setRemaining] = useState(() =>
    Math.max(0, Math.ceil(confirm.countdownS - (Date.now() - confirm.receivedAt) / 1000))
  );

  useEffect(() => {
    const update = () => {
      const left = Math.max(0, Math.ceil(confirm.countdownS - (Date.now() - confirm.receivedAt) / 1000));
      setRemaining(left);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onReply(confirm.confirmId, false);
      }
    };
    update();
    const timer = setInterval(update, 250);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      clearInterval(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [confirm.confirmId, confirm.countdownS, confirm.receivedAt, onReply]);

  const pct = confirm.countdownS > 0 ? Math.max(0, Math.min(100, (remaining / confirm.countdownS) * 100)) : 0;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="consent-title"
      onClick={() => onReply(confirm.confirmId, false)}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="section-head">
          <span id="consent-title" style={{ color: 'var(--hold)', fontWeight: 600, fontSize: 12 }}>
            Confirm action
          </span>
          <span className="mono" style={{ color: 'var(--hold)', fontSize: 12 }}>
            {remaining}s
          </span>
        </div>
        <div className="card-text">{confirm.summary}</div>
        <div className="countdown-track" aria-hidden="true">
          <div className="countdown-fill" style={{ width: `${pct}%` }} />
        </div>
        <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>
          Automatically denies if the timer expires, on Escape, or when dismissed.
        </span>
        <div className="card-actions" style={{ justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => onReply(confirm.confirmId, false)}
          >
            Deny
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => onReply(confirm.confirmId, true)}
          >
            Approve
          </button>
        </div>
      </div>
    </div>
  );
}
