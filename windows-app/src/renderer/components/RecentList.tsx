import type { ActiveTask } from '../../shared/ipcTypes';

interface RecentListProps {
  tasks: ActiveTask[];
  disabled: boolean;
  onReplay: (title: string) => void;
}

export function RecentList({ tasks, disabled, onReplay }: RecentListProps) {
  return (
    <section className="section-block" aria-label="Recent tasks">
      <div className="section-head">
        <span>Recent</span>
      </div>
      {tasks.length === 0 ? (
        <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>
          Nothing yet. Ask for something above.
        </span>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {tasks.slice(0, 6).map((task) => {
            const done = task.state === 'done';
            return (
              <div key={String(task.taskId)} className="recent-row">
                <span className={`status-glyph ${done ? 'done' : 'stopped'}`} aria-hidden="true">
                  {done ? '✓' : '×'}
                </span>
                <span className="recent-title" title={task.title}>
                  {task.title}
                </span>
                <button
                  type="button"
                  className="link-btn"
                  disabled={disabled}
                  onClick={() => onReplay(task.title)}
                  title="Replay this request"
                >
                  Replay
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
