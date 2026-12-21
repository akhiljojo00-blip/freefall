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

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="consent-title"
      onClick={() => onReply(confirm.confirmId, false)}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="card-header">
          <span id="consent-title" className="card-label" style={{ color: '#fbbf24' }}>
            Action confirmation required
          </span>
          <span className="countdown">{remaining}s</span>
        </div>
        <div className="card-text">{confirm.summary}</div>
        <div className="mode-note">
          Auto-denies when the timer reaches 0s or if dismissed.
        </div>
        <div className="card-actions" style={{ justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="btn danger"
            onClick={() => onReply(confirm.confirmId, false)}
          >
            Deny
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => onReply(confirm.confirmId, true)}
          >
            Approve
          </button>
        </div>
      </div>
    </div>
  );
}
