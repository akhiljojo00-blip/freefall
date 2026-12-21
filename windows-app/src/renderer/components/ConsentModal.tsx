import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConfirmScope, FocusContext, PendingConfirm } from '../../shared/ipcTypes';

interface ConsentModalProps {
  confirm: PendingConfirm;
  focusContext?: FocusContext | null;
  onReply: (confirmId: string, approved: boolean, scope?: ConfirmScope) => void;
}

export function ConsentModal({ confirm, focusContext, onReply }: ConsentModalProps) {
  const [remaining, setRemaining] = useState(() =>
    Math.max(0, Math.ceil(confirm.countdownS - (Date.now() - confirm.receivedAt) / 1000))
  );
  const [submitted, setSubmitted] = useState(false);
  const repliedIdRef = useRef<string | null>(null);

  const sendReply = useCallback(
    (approved: boolean, scope: ConfirmScope = 'once') => {
      if (repliedIdRef.current === confirm.confirmId) return;
      repliedIdRef.current = confirm.confirmId;
      setSubmitted(true);
      onReply(confirm.confirmId, approved, scope);
    },
    [confirm.confirmId, onReply]
  );

  useEffect(() => {
    repliedIdRef.current = null;
    setSubmitted(false);
  }, [confirm.confirmId]);

  useEffect(() => {
    const update = () => {
      const elapsedMs = Date.now() - confirm.receivedAt;
      const left = Math.max(0, Math.ceil(confirm.countdownS - elapsedMs / 1000));
      setRemaining(left);
      if (elapsedMs >= confirm.countdownS * 1000) {
        sendReply(false, 'once');
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        sendReply(false, 'once');
      }
    };
    const onPageHide = () => {
      sendReply(false, 'once');
    };
    update();
    const timer = setInterval(update, 250);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      clearInterval(timer);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
    };
  }, [confirm.confirmId, confirm.countdownS, confirm.receivedAt, sendReply]);

  const pct =
    confirm.countdownS > 0 ? Math.max(0, Math.min(100, (remaining / confirm.countdownS) * 100)) : 0;

  return (
    <div
      className="modal-backdrop no-drag"
      role="dialog"
      aria-modal="true"
      aria-labelledby="consent-title"
      onClick={() => sendReply(false, 'once')}
    >
      <div className="modal-card no-drag" onClick={(e) => e.stopPropagation()}>
        <div className="section-head">
          <span id="consent-title" style={{ color: 'var(--hold)', fontWeight: 600, fontSize: 12 }}>
            Confirm action
          </span>
          <span className="mono" style={{ color: 'var(--hold)', fontSize: 12 }}>
            {remaining}s
          </span>
        </div>
        <div className="card-text">{confirm.summary}</div>
        {focusContext && (focusContext.windowTitle || focusContext.controlName) && (
          <div style={{ fontSize: 11, color: 'var(--ink-2)' }}>
            Active target:{' '}
            {[focusContext.windowTitle, focusContext.controlName, focusContext.controlType]
              .filter(Boolean)
              .join(' · ')}
          </div>
        )}
        <div className="countdown-track" aria-hidden="true">
          <div className="countdown-fill" style={{ width: `${pct}%` }} />
        </div>
        <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>
          Auto-denies in {remaining}s, on Escape, or when dismissed.
        </span>
        <div className="card-actions" style={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn-secondary"
            disabled={submitted}
            onClick={() => sendReply(false, 'once')}
          >
            Deny
          </button>
          {confirm.allowForTask !== false && (
            <button
              type="button"
              className="btn-secondary"
              disabled={submitted}
              onClick={() => sendReply(true, 'task')}
              title="Approve similar non-destructive actions until this task finishes or Ctrl+Alt+X is pressed"
            >
              Allow for this task
            </button>
          )}
          <button
            type="button"
            className="btn-primary"
            disabled={submitted}
            onClick={() => sendReply(true, 'once')}
          >
            Approve
          </button>
        </div>
      </div>
    </div>
  );
}
