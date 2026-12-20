import { useEffect, useState } from 'react';
import type { AppSnapshot } from '../shared/ipcTypes';
import { AnswerCard } from './components/AnswerCard';
import { AskBar } from './components/AskBar';
import { ConsentModal } from './components/ConsentModal';
import { Header } from './components/Header';
import { ModeSwitcher } from './components/ModeSwitcher';
import { NowTaskCard } from './components/NowTaskCard';

export default function App() {
  const [snap, setSnap] = useState<AppSnapshot | null>(null);

  useEffect(() => {
    let mounted = true;
    void window.freefall.getSnapshot().then((initial) => {
      if (mounted) setSnap(initial);
    });
    const unsubscribe = window.freefall.onSnapshot((next) => {
      if (mounted) setSnap(next);
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  if (!snap) {
    return (
      <div className="app-shell">
        <div className="app-body">
          <div className="banner">Loading Freefall...</div>
        </div>
      </div>
    );
  }

  const connected = snap.connection === 'connected';
  const busy = snap.currentTask !== null;

  return (
    <div className="app-shell">
      <Header
        connection={snap.connection}
        label={snap.label}
        capturing={snap.capturing}
        alwaysOnTop={snap.alwaysOnTop}
        onTogglePin={() => void window.freefall.toggleAlwaysOnTop()}
        onMinimize={() => void window.freefall.minimizeToTray()}
      />

      <main className="app-body">
        {snap.demoMode && (
          <div className="banner demo">
            <span>Test mode active: fake:demo (no API credits used)</span>
            <button
              type="button"
              className="link-btn"
              style={{ color: '#fcd34d' }}
              onClick={() => void window.freefall.setDemoMode(false)}
            >
              Switch live
            </button>
          </div>
        )}

        {!connected && snap.connectionNote && (
          <div className={`banner ${snap.connection === 'error' ? 'error' : ''}`}>
            <span>{snap.connectionNote}</span>
            {snap.connection === 'error' && (
              <button
                type="button"
                className="link-btn"
                style={{ color: '#fecaca', flexShrink: 0 }}
                onClick={() => void window.freefall.reconnect()}
              >
                Retry
              </button>
            )}
          </div>
        )}

        {snap.pttNotice && <div className="banner info">{snap.pttNotice}</div>}

        {snap.lastError && (
          <div className="banner error">
            <span>
              <strong>{snap.lastError.code}:</strong> {snap.lastError.message}
            </span>
            <button
              type="button"
              className="link-btn"
              style={{ color: '#fecaca', flexShrink: 0 }}
              onClick={() => void window.freefall.dismissError()}
            >
              Dismiss
            </button>
          </div>
        )}

        <AskBar
          disabled={!connected || busy}
          onSubmit={(text) => void window.freefall.sendText(text)}
        />

        <ModeSwitcher
          mode={snap.mode}
          disabled={!connected || busy}
          onChange={(mode) => void window.freefall.setMode(mode)}
        />

        {snap.answer && (
          <AnswerCard
            text={snap.answer}
            onCopy={(text) => void window.freefall.copyText(text)}
            onDismiss={() => void window.freefall.dismissAnswer()}
          />
        )}

        {snap.currentTask && (
          <NowTaskCard
            task={snap.currentTask}
            plannedLines={snap.plannedLines}
            onStop={() => void window.freefall.stopTask()}
          />
        )}

        {!snap.currentTask && snap.plannedLines.length > 0 && (
          <section className="card" aria-label="Last planned commands">
            <span className="card-label">Last planned ({snap.mode})</span>
            <div className="step-list">
              {snap.plannedLines.map((line, idx) => (
                <div key={idx} className="step-item">
                  {line}
                </div>
              ))}
            </div>
          </section>
        )}

        {snap.recentTasks.length > 0 && (
          <section className="card" aria-label="Recent tasks">
            <span className="card-label">Recent</span>
            <div>
              {snap.recentTasks.map((task) => (
                <div key={String(task.taskId)} className="recent-item">
                  <span className="recent-title" title={task.title}>
                    {task.title}
                  </span>
                  <span className={`badge ${task.state}`}>{task.state}</span>
                </div>
              ))}
            </div>
          </section>
        )}
      </main>

      <footer className="app-footer">
        <span>
          {snap.brainInfo
            ? `${snap.brainInfo.provider ?? 'unknown'} · ${snap.brainInfo.decider ?? 'local'}`
            : 'No brain session'}
        </span>
        <div style={{ display: 'flex', gap: 8 }}>
          {!snap.demoMode && (
            <button
              type="button"
              className="link-btn"
              onClick={() => void window.freefall.setDemoMode(true)}
            >
              Demo mode
            </button>
          )}
          <button
            type="button"
            className="link-btn"
            onClick={() => void window.freefall.quit()}
          >
            Quit
          </button>
        </div>
      </footer>

      {snap.pendingConfirm && (
        <ConsentModal
          confirm={snap.pendingConfirm}
          onReply={(id, approved) => void window.freefall.replyConfirm(id, approved)}
        />
      )}
    </div>
  );
}
