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
import { NowTaskCard, stepStatusLabel } from './components/NowTaskCard';
import { RecentList } from './components/RecentList';
import { SettingsWindow } from './views/SettingsWindow';

function computeDropState(snap: AppSnapshot): DropVisualState {
  if (snap.pendingConfirm) return 'waiting';
  if (snap.connection === 'error') return 'error';
  if (snap.listening || snap.live.on) return 'listening';
  if (snap.transcribing) return 'thinking';
  if (snap.capturing) return 'capturing';
  if (snap.label === 'Thinking') return 'thinking';
  if (snap.label === 'Working' || snap.currentTask) return 'working';
  return 'idle';
}

function pillStatusText(snap: AppSnapshot, transcribingSec: number): string {
  if (snap.pendingConfirm) return 'Confirm';
  if (snap.listening) return 'Listening…';
  if (snap.transcribing) return `Transcribing… (${transcribingSec}s)`;
  if (snap.capturing) return 'Capturing';
  if (snap.currentTask) return 'Working…';
  if (snap.live.on) return 'Listening…';
  if (snap.connection === 'connected') {
    if (snap.label === 'Thinking') return 'Thinking…';
    if (snap.label === 'Working') return 'Working…';
    return snap.label === 'Listening' || snap.label === 'Ready' || !snap.label
      ? 'Ready'
      : snap.label;
  }
  if (snap.connection === 'starting-brain') return 'Starting…';
  if (snap.connection === 'connecting') return 'Connecting…';
  if (snap.connection === 'reconnecting') return 'Reconnecting…';
  if (snap.connection === 'error') return 'Error';
  if (snap.connection === 'stopped') return 'Stopped';
  return 'Offline';
}

function useElapsedSeconds(active: boolean, startedAt: number | null): number {
  const [sec, setSec] = useState(() =>
    active && startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0
  );

  useEffect(() => {
    if (!active) {
      setSec(0);
      return;
    }
    const origin = startedAt ?? Date.now();
    const update = () => {
      setSec(Math.max(0, Math.floor((Date.now() - origin) / 1000)));
    };
    update();
    const id = setInterval(update, 500);
    return () => clearInterval(id);
  }, [active, startedAt]);

  return sec;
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
  const [copiedError, setCopiedError] = useState(false);

  const captureRef = useRef<AudioCaptureController | null>(null);
  const playbackRef = useRef<VoicePlaybackQueue | null>(null);
  const snapRef = useRef<AppSnapshot | null>(null);
  const mountedRef = useRef(true);
  const listeningRef = useRef(false);
  const captureOwnerRef = useRef<'none' | 'ptt' | 'live'>('none');
  const liveDesiredRef = useRef(false);
  const liveStartSeqRef = useRef(0);
  const lastEscPressRef = useRef(0);

  const stopRecording = useCallback(async (sendEnd: boolean) => {
    const capture = captureRef.current;
    const wasActive =
      listeningRef.current || (captureOwnerRef.current === 'ptt' && Boolean(capture?.isActive()));
    listeningRef.current = false;
    if (captureOwnerRef.current === 'ptt') {
      captureOwnerRef.current = 'none';
    }
    setMicLevel(0);
    if (capture?.isActive()) {
      await capture.stop();
    }
    if (wasActive && sendEnd) {
      await window.freefall.endAudio();
    } else if (wasActive) {
      await window.freefall.setListening(false);
    }
  }, []);

  const syncLiveMic = useCallback(
    async (shouldRun: boolean) => {
      liveDesiredRef.current = shouldRun;
      if (!captureRef.current) {
        captureRef.current = new AudioCaptureController();
      }
      const capture = captureRef.current;

      if (!shouldRun) {
        liveStartSeqRef.current += 1;
        if (captureOwnerRef.current === 'live') {
          captureOwnerRef.current = 'none';
          setMicLevel(0);
          await capture.stop();
        }
        return;
      }

      if (captureOwnerRef.current === 'live') {
        return;
      }

      if (captureOwnerRef.current === 'ptt' || listeningRef.current) {
        await stopRecording(false);
        if (!mountedRef.current || !liveDesiredRef.current) {
          return;
        }
      }

      captureOwnerRef.current = 'live';
      const seq = ++liveStartSeqRef.current;

      try {
        await capture.start(
          (chunk) => {
            window.freefall.sendAudioChunk(chunk);
          },
          (level) => {
            if (mountedRef.current) {
              setMicLevel(level);
            }
          }
        );

        if (!mountedRef.current || liveStartSeqRef.current !== seq || !liveDesiredRef.current) {
          await capture.stop();
          if (captureOwnerRef.current === 'live') {
            captureOwnerRef.current = 'none';
          }
          if (mountedRef.current) {
            setMicLevel(0);
          }
        }
      } catch (err) {
        if (liveStartSeqRef.current === seq) {
          if (captureOwnerRef.current === 'live') {
            captureOwnerRef.current = 'none';
          }
          if (mountedRef.current) {
            setMicLevel(0);
          }
          const msg = err instanceof Error ? err.message : String(err);
          await window.freefall.stopLive();
          await window.freefall.reportAudioError(msg);
        }
      }
    },
    [stopRecording]
  );

  const togglePtt = useCallback(async () => {
    if (!captureRef.current) {
      captureRef.current = new AudioCaptureController();
    }
    if (
      listeningRef.current ||
      (captureOwnerRef.current === 'ptt' && captureRef.current.isActive())
    ) {
      await stopRecording(true);
      return;
    }

    const cur = snapRef.current;
    if (
      !cur ||
      cur.connection !== 'connected' ||
      cur.currentTask !== null ||
      cur.transcribing ||
      cur.live.on
    ) {
      return;
    }

    try {
      captureOwnerRef.current = 'ptt';
      listeningRef.current = true;
      await window.freefall.setListening(true);
      await captureRef.current.start(
        (chunk) => {
          window.freefall.sendAudioChunk(chunk);
        },
        (level) => {
          if (mountedRef.current) {
            setMicLevel(level);
          }
        }
      );
      if (!mountedRef.current || !listeningRef.current || captureOwnerRef.current !== 'ptt') {
        await captureRef.current.stop();
      }
    } catch (err) {
      listeningRef.current = false;
      if (captureOwnerRef.current === 'ptt') {
        captureOwnerRef.current = 'none';
      }
      setMicLevel(0);
      const msg = err instanceof Error ? err.message : String(err);
      await window.freefall.reportAudioError(msg);
    }
  }, [stopRecording]);

  useEffect(() => {
    mountedRef.current = true;
    captureRef.current = new AudioCaptureController();
    playbackRef.current = new VoicePlaybackQueue();

    void window.freefall.getSnapshot().then((initial) => {
      if (!mountedRef.current) return;
      snapRef.current = initial;
      setSnap(initial);
      if (initial.live.on) {
        void syncLiveMic(true);
      }
    });

    const unsubSnap = window.freefall.onSnapshot((next) => {
      if (!mountedRef.current) return;
      snapRef.current = next;
      setSnap(next);

      if (!next.listening && !next.live.on && captureRef.current?.isActive()) {
        listeningRef.current = false;
        captureOwnerRef.current = 'none';
        setMicLevel(0);
        void captureRef.current.stop();
      } else if (!next.listening && captureOwnerRef.current === 'ptt') {
        listeningRef.current = false;
        captureOwnerRef.current = 'none';
        setMicLevel(0);
        void captureRef.current?.stop();
      }

      if (next.live.on !== liveDesiredRef.current) {
        void syncLiveMic(next.live.on);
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
      const cur = snapRef.current;
      if (!cur?.listening && !cur?.live.on && captureRef.current?.isActive()) {
        listeningRef.current = false;
        captureOwnerRef.current = 'none';
        setMicLevel(0);
        void captureRef.current.stop();
      }
    });

    return () => {
      mountedRef.current = false;
      liveStartSeqRef.current += 1;
      liveDesiredRef.current = false;
      captureOwnerRef.current = 'none';
      unsubSnap();
      unsubPtt();
      unsubVoice();
      unsubClear();
      void captureRef.current?.stop();
      playbackRef.current?.dispose();
    };
  }, [syncLiveMic, togglePtt]);

  // Double-press Esc (within 600 ms) inside the focused Freefall popover stops active tasks.
  // Never register global bare Escape.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (snapRef.current?.pendingConfirm) return;
      const now = Date.now();
      if (now - lastEscPressRef.current <= 600) {
        lastEscPressRef.current = 0;
        if (
          snapRef.current?.currentTask ||
          snapRef.current?.live.on ||
          snapRef.current?.listening ||
          snapRef.current?.transcribing
        ) {
          event.preventDefault();
          void window.freefall.stopTask();
        }
      } else {
        lastEscPressRef.current = now;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const transcribingSec = useElapsedSeconds(
    Boolean(snap?.transcribing),
    snap?.transcribingStartedAt ?? null
  );

  const handleCopyError = async (text: string) => {
    await window.freefall.copyText(text);
    setCopiedError(true);
    setTimeout(() => {
      if (mountedRef.current) {
        setCopiedError(false);
      }
    }, 1500);
  };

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
  const busy = snap.currentTask !== null || snap.transcribing;
  const dropState = computeDropState(snap);

  if (snap.pillMode) {
    return (
      <CompactPill
        label={pillStatusText(snap, transcribingSec)}
        dropState={dropState}
        listening={snap.listening}
        micLevel={micLevel}
        capturing={snap.capturing}
        disabled={!connected || busy || snap.live.on}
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
        transcribingSec={transcribingSec}
        liveOn={snap.live.on}
        hasActiveTask={snap.currentTask !== null}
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
              onClick={() => void window.freefall.openSettingsWindow('models')}
            >
              Configure
            </button>
          </div>
        )}

        {!connected && snap.connectionNote && (
          <div className={`banner${snap.connection === 'error' ? ' error' : ''}`}>
            <span className="banner-msg">{snap.connectionNote}</span>
            {snap.connection === 'error' && (
              <div className="banner-actions">
                <button
                  type="button"
                  className="link-btn banner-action-btn"
                  onClick={() => void window.freefall.reconnect()}
                >
                  Retry
                </button>
                <button
                  type="button"
                  className="link-btn banner-action-btn"
                  onClick={() => void window.freefall.openSettingsWindow('about')}
                >
                  Open Logs
                </button>
              </div>
            )}
          </div>
        )}

        {snap.fallbackNotice && (
          <div className="banner" role="status">
            <span className="banner-msg">{snap.fallbackNotice}</span>
          </div>
        )}

        {snap.pausedByUser && (
          <div className="banner demo" role="status">
            <span className="banner-msg">
              <strong>Paused — You have control.</strong>{' '}
              {snap.pauseReason || 'Freefall stopped and cleared overlays.'}
            </span>
            <button
              type="button"
              className="link-btn"
              style={{ color: '#ffe3a3', fontWeight: 600 }}
              onClick={() => void window.freefall.dismissPausedBanner()}
            >
              Dismiss
            </button>
          </div>
        )}

        {snap.lastError && (
          <div className="banner error" role="alert">
            <span className="banner-msg">
              <strong>{snap.lastError.code}:</strong> {snap.lastError.message}
            </span>
            <div className="banner-actions">
              <button
                type="button"
                className="link-btn banner-action-btn"
                onClick={() =>
                  void handleCopyError(`${snap.lastError!.code}: ${snap.lastError!.message}`)
                }
              >
                {copiedError ? 'Copied' : 'Copy Error'}
              </button>
              {snap.lastError.action?.kind === 'open-models' && (
                <button
                  type="button"
                  className="link-btn banner-action-btn"
                  style={{ color: 'var(--canopy-hi)', fontWeight: 600 }}
                  onClick={() => void window.freefall.openSettingsWindow('models')}
                >
                  {snap.lastError.action.label}
                </button>
              )}
              <button
                type="button"
                className="link-btn banner-action-btn"
                onClick={() => void window.freefall.openSettingsWindow('about')}
              >
                Open Logs
              </button>
              <button
                type="button"
                className="link-btn banner-action-btn"
                onClick={() => void window.freefall.dismissError()}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        <AskBar
          disabled={!connected || busy}
          listening={snap.listening}
          transcribing={snap.transcribing}
          transcribingSec={transcribingSec}
          micLevel={micLevel}
          onSubmit={(text) => window.freefall.sendText(text)}
          onToggleMic={() => void togglePtt()}
        />

        <LivePanel
          live={snap.live}
          micLevel={micLevel}
          disabled={!connected || busy}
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
              commandSteps={snap.commandSteps}
              focusContext={snap.focusContext}
              onStop={() => void window.freefall.stopTask()}
            />
          </>
        )}

        {!snap.currentTask && (snap.commandSteps.length > 0 || snap.plannedLines.length > 0) && (
          <>
            <div className="divider" />
            <section className="section-block" aria-label="Last planned">
              <div className="section-head">
                <span>
                  {snap.commandSteps.length > 0 ? `Last steps (${snap.mode})` : `Last planned (${snap.mode})`}
                </span>
              </div>
              <div className="sunken-card">
                <div className="timeline">
                  {snap.commandSteps.length > 0
                    ? snap.commandSteps.map((step) => (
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
                    : snap.plannedLines.map((line, idx) => (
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
          focusContext={snap.focusContext}
          onReply={(id, approved, scope) => void window.freefall.replyConfirm(id, approved, scope)}
        />
      )}
    </div>
  );
}
