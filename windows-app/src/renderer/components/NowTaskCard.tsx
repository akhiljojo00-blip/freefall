import { useEffect, useState } from 'react';
import type { ActiveTask, CommandStep, FocusContext } from '../../shared/ipcTypes';

interface NowTaskCardProps {
  task: ActiveTask;
  plannedLines: string[];
  commandSteps: CommandStep[];
  focusContext?: FocusContext | null;
  onStop: () => void;
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`;
}

export function stepStatusLabel(step: CommandStep): string {
  switch (step.status) {
    case 'gated':
      return 'Gated';
    case 'running':
      return 'Running';
    case 'ok':
      return step.via ? step.via : 'OK';
    case 'error':
      return 'Error';
  }
}

export function NowTaskCard({
  task,
  plannedLines,
  commandSteps,
  focusContext,
  onStop
}: NowTaskCardProps) {
  const [elapsed, setElapsed] = useState(() => formatElapsed(Date.now() - task.startedAt));

  useEffect(() => {
    const id = setInterval(() => {
      setElapsed(formatElapsed(Date.now() - task.startedAt));
    }, 250);
    return () => clearInterval(id);
  }, [task.startedAt]);

  const hasSteps = commandSteps.length > 0;
  const hasTimeline = hasSteps || plannedLines.length > 0 || task.notes.length > 0;

  return (
    <section className="section-block" aria-label="Active task">
      <div className="section-head">
        <span>Now</span>
        <span className="mono">{elapsed}</span>
      </div>
      <div className="sunken-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span
            style={{
              fontSize: 13,
              fontWeight: 600,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
            title={task.title}
          >
            {task.title}
          </span>
          <button type="button" className="btn-stop" onClick={onStop} aria-label="Stop task">
            <span className="stop-square" />
            Stop
          </button>
        </div>
        {focusContext && (focusContext.windowTitle || focusContext.controlName) && (
          <div
            style={{
              fontSize: 11,
              color: 'var(--ink-2)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
            title={[focusContext.windowTitle, focusContext.controlName, focusContext.controlType]
              .filter(Boolean)
              .join(' · ')}
          >
            Focus:{' '}
            {[focusContext.windowTitle, focusContext.controlName]
              .filter(Boolean)
              .join(' — ')}
          </div>
        )}
        {hasTimeline && (
          <div className="timeline">
            {task.notes.map((note, idx) => (
              <div key={`n-${idx}`} className="timeline-row">
                <span className="timeline-dot" />
                {note}
              </div>
            ))}
            {hasSteps
              ? commandSteps.map((step) => (
                  <div key={step.cmdId} className={`timeline-row step-row step-${step.status}`}>
                    <span className={`timeline-dot step-dot-${step.status}`} />
                    <div className="step-main">
                      <span className="step-line">{step.line}</span>
                      <span className={`step-badge step-badge-${step.status}`}>
                        {stepStatusLabel(step)}
                      </span>
                    </div>
                    {step.error && <div className="step-error">{step.error}</div>}
                  </div>
                ))
              : plannedLines.map((line, idx) => (
                  <div key={`p-${idx}`} className="timeline-row">
                    <span className="timeline-dot" />
                    {line}
                  </div>
                ))}
          </div>
        )}
      </div>
    </section>
  );
}
