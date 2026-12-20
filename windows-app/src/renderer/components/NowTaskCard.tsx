import type { ActiveTask } from '../../shared/ipcTypes';

interface NowTaskCardProps {
  task: ActiveTask;
  plannedLines: string[];
  onStop: () => void;
}

export function NowTaskCard({ task, plannedLines, onStop }: NowTaskCardProps) {
  return (
    <section className="card" aria-label="Active task">
      <div className="card-header">
        <span className="card-label">Now · {task.state}</span>
        <button type="button" className="btn danger" onClick={onStop}>
          Stop
        </button>
      </div>
      <div className="card-text" style={{ fontWeight: 600 }}>
        {task.title}
      </div>
      {task.notes.length > 0 && (
        <div className="step-list">
          {task.notes.map((note, idx) => (
            <div key={idx} className="step-item">
              {note}
            </div>
          ))}
        </div>
      )}
      {plannedLines.length > 0 && (
        <div className="step-list">
          <span className="card-label">Planned commands</span>
          {plannedLines.map((line, idx) => (
            <div key={idx} className="step-item">
              {line}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
