import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSnapshot } from '../shared/ipcTypes';
import { AudioCaptureController, VoicePlaybackQueue } from './audio';
import { AnswerCard } from './components/AnswerCard';
import { AskBar } from './components/AskBar';
import { ConsentModal } from './components/ConsentModal';
import { Header } from './components/Header';
import { LivePanel } from './components/LivePanel';
import { ModeSwitcher } from './components/ModeSwitcher';
import { NowTaskCard } from './components/NowTaskCard';
import { RecentList } from './components/RecentList';
import { SettingsWindow } from './views/SettingsWindow';

export default function App() {
  const [snap, setSnap] = useState<AppSnapshot | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const captureRef = useRef<AudioCaptureController | null>(null);
  const playbackRef = useRef<VoicePlaybackQueue | null>(null);
  const listeningRef = useRef(false);

  const stopRecording = useCallback(async (sendEnd: boolean) => {
    const capture = captureRef.current;
    const wasActive = listeningRef.current || Boolean(capture?.isActive());
    listeningRef.current = false;
    capture?.stop();
    if (wasActive && sendEnd) {
      await window.freefall.endAudio();
    } else if (wasActive) {
      await window.freefall.setListening(false);
    }
  }, []);

  const togglePtt = useCallback(async () => {
    if (!captureRef.current) {
      captureRef.current = new AudioCaptureController();
    }
    if (listeningRef.current || captureRef.current.isActive()) {
      await stopRecording(true);
      return;
    }
    try {
      listeningRef.current = true;
      await window.freefall.setListening(true);
      await captureRef.current.start((chunk) => {
        window.freefall.sendAudioChunk(chunk);
      });
    } catch (err) {
      listeningRef.current = false;
      const msg = err instanceof Error ? err.message : String(err);
      await window.freefall.reportAudioError(msg);
    }
  }, [stopRecording]);

  useEffect(() => {
    captureRef.current = new AudioCaptureController();
    playbackRef.current = new VoicePlaybackQueue();

    let mounted = true;
    void window.freefall.getSnapshot().then((initial) => {
      if (mounted) setSnap(initial);
    });

    const unsubSnap = window.freefall.onSnapshot((next) => {
      if (!mounted) return;
      setSnap(next);
      if (!next.listening && captureRef.current?.isActive()) {
        listeningRef.current = false;
        captureRef.current.stop();
      }
    });
    const unsubPtt = window.freefall.onTogglePtt(() => {
      void togglePtt();
    });
    const unsubVoice = window.freefall.onVoiceOut((pcm16) => {
      playbackRef.current?.enqueue(pcm16);
    });
    const unsubClear = window.freefall.onClearAudio(() => {
      playbackRef.current?.clear();
      if (captureRef.current?.isActive()) {
        listeningRef.current = false;
        captureRef.current.stop();
      }
    });
    const unsubSettings = window.freefall.onOpenSettings(() => {
      setShowSettings(true);
    });

    return () => {
      mounted = false;
      unsubSnap();
      unsubPtt();
      unsubVoice();
      unsubClear();
      unsubSettings();
      captureRef.current?.stop();
      playbackRef.current?.dispose();
    };
  }, [togglePtt]);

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
        listening={snap.listening}
        alwaysOnTop={snap.alwaysOnTop}
        onTogglePin={() => void window.freefall.toggleAlwaysOnTop()}
        onMinimize={() => void window.freefall.minimizeToTray()}
        onOpenSettings={() => setShowSettings((prev) => !prev)}
      />

      <main className="app-body">
        {showSettings ? (
          <SettingsWindow onClose={() => setShowSettings(false)} />
        ) : (
          <>
        {snap.demoMode && (
          <div className="banner demo">
            <span>Test mode active: fake:demo (no API credits used)</span>
            <button
              type="button"
              className="link-btn"
              style={{ color: '#fcd34d' }}
              onClick={() => setShowSettings(true)}
            >
              Configure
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
          listening={snap.listening}
          onSubmit={(text) => void window.freefall.sendText(text)}
          onToggleMic={() => void togglePtt()}
        />

        <LivePanel
          live={snap.live}
          disabled={!connected}
          onStart={(speak) => void window.freefall.startLive(speak)}
          onStop={() => void window.freefall.stopLive()}
          onToggleSpeak={(speak) => void window.freefall.setLiveSpeak(speak)}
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

        <RecentList
          tasks={snap.recentTasks}
          disabled={!connected || busy}
          onReplay={(title) => void window.freefall.sendText(title, { replay: true })}
        />
          </>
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
