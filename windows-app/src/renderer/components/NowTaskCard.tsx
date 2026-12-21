import { useEffect, useState } from 'react';
import type { ActiveTask } from '../../shared/ipcTypes';

interface NowTaskCardProps {
  task: ActiveTask;
  plannedLines: string[];
  onStop: () => void;
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`;
}

export function NowTaskCard({ task, plannedLines, onStop }: NowTaskCardProps) {
  const [elapsed, setElapsed] = useState(() => formatElapsed(Date.now() - task.startedAt));

  useEffect(() => {
    const id = setInterval(() => {
      setElapsed(formatElapsed(Date.now() - task.startedAt));
    }, 250);
    return () => clearInterval(id);
  }, [task.startedAt]);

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
        {(plannedLines.length > 0 || task.notes.length > 0) && (
          <div className="timeline">
            {task.notes.map((note, idx) => (
              <div key={`n-${idx}`} className="timeline-row">
                <span className="timeline-dot" />
                {note}
              </div>
            ))}
            {plannedLines.map((line, idx) => (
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
