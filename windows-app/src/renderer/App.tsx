import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSnapshot } from '../shared/ipcTypes';
import { AudioCaptureController, VoicePlaybackQueue } from './audio';
import { AnswerCard } from './components/AnswerCard';
import { AskBar } from './components/AskBar';
import { CompactPill } from './components/CompactPill';
import { ConsentModal } from './components/ConsentModal';
import type { DropVisualState } from './components/DropMark';
import { Header } from './components/Header';
import { LivePanel } from './components/LivePanel';
import { ModeSwitcher } from './components/ModeSwitcher';
import { NowTaskCard } from './components/NowTaskCard';
import { RecentList } from './components/RecentList';
import { SettingsWindow } from './views/SettingsWindow';

function computeDropState(snap: AppSnapshot): DropVisualState {
  if (snap.pendingConfirm) return 'waiting';
  if (snap.connection === 'error') return 'error';
  if (snap.listening) return 'listening';
  if (snap.transcribing) return 'thinking';
  if (snap.capturing) return 'capturing';
  if (snap.label === 'Thinking') return 'thinking';
  if (snap.label === 'Working' || snap.currentTask) return 'working';
  return 'idle';
}

function pillStatusText(snap: AppSnapshot): string {
  if (snap.pendingConfirm) return 'Confirm';
  if (snap.listening) return 'Listening';
  if (snap.transcribing) return 'Transcribing…';
  if (snap.capturing) return 'Capturing';
  if (snap.currentTask) return 'Working';
  if (snap.connection === 'connected') {
    return snap.label === 'Listening' ? 'Ready' : snap.label;
  }
  if (snap.connection === 'starting-brain') return 'Starting';
  if (snap.connection === 'connecting') return 'Connecting';
  return 'Offline';
}

export default function App() {
  const isSettingsView = new URLSearchParams(window.location.search).get('view') === 'settings';

  if (isSettingsView) {
    return <SettingsWindow onClose={() => void window.freefall.closeSettingsWindow()} />;
  }

  return <CompanionApp />;
}

function CompanionApp() {
  const [snap, setSnap] = useState<AppSnapshot | null>(null);
  const [micLevel, setMicLevel] = useState(0);
  const captureRef = useRef<AudioCaptureController | null>(null);
  const playbackRef = useRef<VoicePlaybackQueue | null>(null);
  const listeningRef = useRef(false);

  const stopRecording = useCallback(async (sendEnd: boolean) => {
    const capture = captureRef.current;
    const wasActive = listeningRef.current || Boolean(capture?.isActive());
    listeningRef.current = false;
    setMicLevel(0);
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
      await captureRef.current.start(
        (chunk) => {
          window.freefall.sendAudioChunk(chunk);
        },
        (level) => {
          setMicLevel(level);
        }
      );
    } catch (err) {
      listeningRef.current = false;
      setMicLevel(0);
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

    return () => {
      mounted = false;
      unsubSnap();
      unsubPtt();
      unsubVoice();
      unsubClear();
      captureRef.current?.stop();
      playbackRef.current?.dispose();
    };
  }, [togglePtt]);

  if (!snap) {
    return (
      <div className="popover-shell">
        <div className="controls-area" style={{ paddingTop: 18 }}>
          <span className="mode-caption">Starting Freefall…</span>
        </div>
      </div>
    );
  }

  const connected = snap.connection === 'connected';
  const busy = snap.currentTask !== null;
  const dropState = computeDropState(snap);

  if (snap.pillMode) {
    return (
      <CompactPill
        label={pillStatusText(snap)}
        dropState={dropState}
        listening={snap.listening}
        micLevel={micLevel}
        capturing={snap.capturing}
        disabled={!connected || busy}
        onExpand={() => void window.freefall.setPillMode(false)}
        onToggleMic={() => void togglePtt()}
      />
    );
  }

  return (
    <div className="popover-shell">
      <Header
        connection={snap.connection}
        label={snap.label}
        dropState={dropState}
        capturing={snap.capturing}
        listening={snap.listening}
        transcribing={snap.transcribing}
        alwaysOnTop={snap.alwaysOnTop}
        onCollapse={() => void window.freefall.setPillMode(true)}
        onTogglePin={() => void window.freefall.toggleAlwaysOnTop()}
        onOpenSettings={() => void window.freefall.openSettingsWindow()}
        onMinimize={() => void window.freefall.minimizeToTray()}
      />

      <div className="controls-area">
        {snap.demoMode && (
          <div className="banner demo">
            <span>Demo model active (offline, free)</span>
            <button
              type="button"
              className="link-btn"
              style={{ color: '#ffe3a3', fontWeight: 600 }}
              onClick={() => void window.freefall.openSettingsWindow()}
            >
              Configure
            </button>
          </div>
        )}

        {!connected && snap.connectionNote && (
          <div className={`banner${snap.connection === 'error' ? ' error' : ''}`}>
            <span>{snap.connectionNote}</span>
            {snap.connection === 'error' && (
              <button
                type="button"
                className="link-btn"
                style={{ color: '#ffd0d9', flexShrink: 0 }}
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
              style={{ color: '#ffd0d9', flexShrink: 0 }}
              onClick={() => void window.freefall.dismissError()}
            >
              Dismiss
            </button>
          </div>
        )}

        <AskBar
          disabled={!connected || busy}
          listening={snap.listening}
          micLevel={micLevel}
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
          demoMode={snap.demoMode}
          disabled={!connected || busy}
          onChange={(mode) => void window.freefall.setMode(mode)}
        />
      </div>

      <div className="activity-scroll">
        {snap.answer && (
          <>
            <div className="divider" />
            <AnswerCard
              text={snap.answer}
              onCopy={(text) => void window.freefall.copyText(text)}
              onDismiss={() => void window.freefall.dismissAnswer()}
            />
          </>
        )}

        {snap.currentTask && (
          <>
            <div className="divider" />
            <NowTaskCard
              task={snap.currentTask}
              plannedLines={snap.plannedLines}
              onStop={() => void window.freefall.stopTask()}
            />
          </>
        )}

        {!snap.currentTask && snap.plannedLines.length > 0 && (
          <>
            <div className="divider" />
            <section className="section-block" aria-label="Last planned">
              <div className="section-head">
                <span>Last planned ({snap.mode})</span>
              </div>
              <div className="sunken-card">
                <div className="timeline">
                  {snap.plannedLines.map((line, idx) => (
                    <div key={idx} className="timeline-row">
                      <span className="timeline-dot" />
                      {line}
                    </div>
                  ))}
                </div>
              </div>
            </section>
          </>
        )}

        <div className="divider" />
        <RecentList
          tasks={snap.recentTasks}
          disabled={!connected || busy}
          onReplay={(title) => void window.freefall.sendText(title, { replay: true })}
        />
      </div>

      <div className="divider" />
      <footer className="popover-footer">
        <span>
          {snap.brainInfo
            ? `${snap.brainInfo.provider ?? 'unknown'} (${snap.brainInfo.decider ?? 'local'})`
            : 'No brain session'}
        </span>
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            className="link-btn"
            onClick={() => void window.freefall.openSettingsWindow()}
          >
            Settings
          </button>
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
