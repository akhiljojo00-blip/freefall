import type { ActiveTask } from '../../shared/ipcTypes';

interface RecentListProps {
  tasks: ActiveTask[];
  disabled: boolean;
  onReplay: (title: string) => void;
}

export function RecentList({ tasks, disabled, onReplay }: RecentListProps) {
  if (tasks.length === 0) return null;

  return (
    <section className="card" aria-label="Recent tasks">
      <span className="card-label">Recent</span>
      <div className="recent-list">
        {tasks.map((task) => (
          <div key={String(task.taskId)} className="recent-item">
            <span className="recent-title" title={task.title}>
              {task.title}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
              <span className={`badge ${task.state}`}>{task.state}</span>
              <button
                type="button"
                className="link-btn"
                disabled={disabled}
                onClick={() => onReplay(task.title)}
                title="Replay this task (replay: true)"
              >
                Replay
              </button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
