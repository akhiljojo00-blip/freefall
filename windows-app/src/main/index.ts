import {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  session,
  systemPreferences,
  Tray
} from 'electron';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ActiveTask,
  ApiKeyName,
  AppSnapshot,
  CommandStep,
  ConfirmScope,
  DiagnosticsInfo,
  LocalSpeechModelId,
  PublicSettings,
  SaveSettingsInput,
  SaveSettingsResult,
  SelfTestCheck,
  SelfTestResult,
  SessionMode,
  SpeechModelInstallState,
  SpeechModelsStatus
} from '../shared/ipcTypes';
import { BrainManager } from './brainManager';
import { classifyProviderError } from './errorClassifier';
import { LogRingBuffer, redactSecrets } from './logRedactor';
import { extractTransientStatus, getFallbackModel } from './modelFallback';
import { OverlayWindowManager } from './overlayWindow';
import type { DisplayInfo } from './protocol';
import { ScreenCaptureService } from './screenCapture';
import { SettingsStore } from './settingsStore';
import { isAllowedLocalModel, SpeechModelManager } from './speechModelManager';
import { WindowsRunner } from './windowsRunner';
import { FreefallWsClient } from './wsClient';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 8765;

const STOP_SHORTCUT = 'CommandOrControl+Alt+X';
const PTT_SHORTCUT = 'CommandOrControl+Shift+Space';

const POPOVER_WIDTH = 380;
const POPOVER_HEIGHT = 600;
const PILL_WIDTH = 176;
const PILL_HEIGHT = 50;
const EDGE_MARGIN = 18;
const TRANSCRIBING_TIMEOUT_MS = 90_000;
const MAX_WS_RECONNECT_ATTEMPTS = 5;

let activePort = DEFAULT_PORT;
let mainWindow: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let confirmTimer: NodeJS.Timeout | null = null;
let transcribingTimer: NodeJS.Timeout | null = null;
let allowConfirmForTaskId: string | number | null = null;
const DEFAULT_CONFIRM_COUNTDOWN_S = 20;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectAttempt = 0;
let startGeneration = 0;
let activeStartPromise: Promise<{ ok: boolean; error?: string }> | null = null;
let shutdownPromise: Promise<void> | null = null;
let transcriptSeq = 0;
let mediaPermissionHandlersRegistered = false;
let cachedSpeechStatus: SpeechModelsStatus | null = null;
let sessionFallbackProvider: string | null = null;
let lastSubmittedText: string | null = null;
let lastSubmittedReplay = false;
const attemptedProviders = new Set<string>();
let fallbackInFlight = false;
let pendingReplayAfterFallback: { text: string; replay: boolean } | null = null;

// Remember the user's dragged bottom-right anchor offset if moved.
let lastExpandedBounds: { x: number; y: number } | null = null;

const logBuffer = new LogRingBuffer(200);
const brain = new BrainManager();
const speechModels = new SpeechModelManager();
const overlay = new OverlayWindowManager((line) => appendLog(line));
let settingsStore: SettingsStore | null = null;
let lastFrameSize = { width: 1920, height: 1080 };
let lastCapturedDisplayId: number | null = null;
let lastCapturedDisplayBounds: Electron.Rectangle | null = null;
let lastCapturedDisplayScaleFactor = 1;

function getWsUrl(): string {
  return `ws://${HOST}:${activePort}/v1/session`;
}

function getAllSecretValues(): string[] {
  const secrets: string[] = [];
  const ownerToken = brain.getOwnerToken();
  if (ownerToken) secrets.push(ownerToken);
  if (settingsStore) {
    secrets.push(...settingsStore.getConfiguredSecretValues());
  }
  return secrets;
}

function syncLogSecrets(): void {
  logBuffer.setSecrets(getAllSecretValues());
}

function sanitizeText(text: string): string {
  return redactSecrets(text, getAllSecretValues());
}

function initialLiveStatus() {
  return {
    on: false,
    provider: null,
    fps: null,
    audioRate: 24000,
    error: null,
    speak: true,
    userSpeaking: false,
    agentSpeaking: false,
    transcript: []
  };
}

function initialDiagnostics(): DiagnosticsInfo {
  return {
    brainBinPath: null,
    brainBinSource: null,
    pythonPath: null,
    activeHost: HOST,
    activePort,
    wsState: 'closed',
    provider: null,
    decider: null,
    stt: null,
    sttStatus: 'off',
    platform: process.platform,
    focusContext: null
  };
}

const state: AppSnapshot = {
  connection: 'off',
  connectionNote: null,
  label: 'Idle',
  mode: 'dry-run',
  capturing: false,
  listening: false,
  transcribing: false,
  transcribingStartedAt: null,
  pillMode: false,
  alwaysOnTop: true,
  demoMode: process.env.FREEFALL_DEMO !== '0',
  brainInfo: null,
  answer: null,
  answerAt: null,
  currentTask: null,
  recentTasks: [],
  plannedLines: [],
  commandSteps: [],
  pendingConfirm: null,
  live: initialLiveStatus(),
  lastError: null,
  pausedByUser: false,
  pauseReason: null,
  fallbackNotice: null,
  focusContext: null,
  pttNotice: null,
  diagnostics: initialDiagnostics(),
  logsTail: []
};

function appendLog(line: string): void {
  logBuffer.push(line, getAllSecretValues());
  state.logsTail = logBuffer.tail(50);
}

function setLastError(code: string, message: string): void {
  const sanitized = sanitizeText(message).slice(0, 500);
  const classified = classifyProviderError(code, sanitized);
  state.lastError = {
    code,
    message: classified.message,
    at: Date.now(),
    ...(classified.action ? { action: classified.action } : {})
  };
}

function setConnection(conn: AppSnapshot['connection'], note: string | null): void {
  state.connection = conn;
  state.connectionNote = note ? sanitizeText(note) : null;
}

function upsertCommandStep(step: CommandStep): void {
  const idx = state.commandSteps.findIndex((item) => item.cmdId === step.cmdId);
  if (idx >= 0) {
    const existing = state.commandSteps[idx];
    const next: CommandStep = {
      ...existing,
      ...step,
      line: step.line || existing.line
    };
    const copy = [...state.commandSteps];
    copy[idx] = next;
    state.commandSteps = copy;
  } else {
    state.commandSteps = [...state.commandSteps, step].slice(-20);
  }
}

function getPhysicalDisplayRect(display: Electron.Display): Electron.Rectangle {
  if (typeof screen.dipToScreenRect === 'function') {
    return screen.dipToScreenRect(null, display.bounds);
  }
  return {
    x: Math.round(display.bounds.x * display.scaleFactor),
    y: Math.round(display.bounds.y * display.scaleFactor),
    width: Math.round(display.bounds.width * display.scaleFactor),
    height: Math.round(display.bounds.height * display.scaleFactor)
  };
}

function getMatchedDisplay(): Electron.Display {
  const all = screen.getAllDisplays();
  if (lastCapturedDisplayId !== null) {
    const found = all.find((d) => d.id === lastCapturedDisplayId);
    if (found) return found;
  }
  return screen.getPrimaryDisplay();
}

function syncDiagnostics(): void {
  const resInfo = brain.getResolutionInfo();
  const pub = settingsStore?.getPublicSettings();
  const resolved = settingsStore?.getResolvedBrainConfig();
  const sttSpec = state.brainInfo?.stt ?? resolved?.stt ?? (pub?.stt || null);

  let sttStatus: SpeechModelInstallState | 'cloud' | 'off' = 'off';
  if (sttSpec && sttSpec !== 'off') {
    if (isAllowedLocalModel(sttSpec)) {
      sttStatus = cachedSpeechStatus?.models[sttSpec] ?? 'unknown';
    } else {
      sttStatus = 'cloud';
    }
  }

  const wsState: DiagnosticsInfo['wsState'] =
    state.connection === 'reconnecting' ? 'reconnecting' : wsClient.getConnectionPhase();

  state.diagnostics = {
    brainBinPath: resInfo.binPath ? sanitizeText(resInfo.binPath) : null,
    brainBinSource: resInfo.binSource,
    pythonPath: resInfo.pythonPath ? sanitizeText(resInfo.pythonPath) : null,
    activeHost: HOST,
    activePort: resInfo.port ?? activePort,
    wsState,
    provider: state.brainInfo?.provider ?? resolved?.provider ?? null,
    decider: state.brainInfo?.decider ?? resolved?.decider ?? null,
    stt: sttSpec,
    sttStatus,
    platform: process.platform,
    focusContext: state.focusContext
  };
}

function refreshFocusContext(): void {
  if (process.platform !== 'win32') return;
  const binOverride = settingsStore?.getPublicSettings().freefallBin || undefined;
  void windowsRunner
    .getFocus(binOverride)
    .then((ctx) => {
      if (ctx) {
        state.focusContext = ctx;
        pushSnapshot();
      }
    })
    .catch(() => {
      // ignore focus probe errors
    });
}

function clearReconnectTimer(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

const windowsRunner = new WindowsRunner((line) => {
  appendLog(line);
});

const wsClient = new FreefallWsClient({
  onVerified: (created) => {
    clearReconnectTimer();
    reconnectAttempt = 0;
    setConnection('connected', null);
    state.brainInfo = {
      brain: created.brain,
      provider: created.provider ?? null,
      decider: created.decider ?? null,
      stt: created.stt ?? null,
      voiceLocal: created.voice_local === true,
      demoMode: state.demoMode
    };
    const driveConsent = state.mode === 'drive' && !state.demoMode;
    if (driveConsent) {
      wsClient.sendClientState({
        held: [],
        pointer: { x: 0, y: 0 },
        drive_consent: true
      });
    }
    if (pendingReplayAfterFallback) {
      const replayReq = pendingReplayAfterFallback;
      pendingReplayAfterFallback = null;
      fallbackInFlight = false;
      windowsRunner.resetAbort();
      capture.start();
      wsClient.sendText(replayReq.text, replayReq.replay ? { replay: true } : undefined);
      appendLog(`[fallback] Replayed prompt once on ${created.provider ?? sessionFallbackProvider ?? 'fallback'}.`);
    }
    pushSnapshot();
  },
  onLabel: (data) => {
    state.label = data.label;
    if (data.label !== 'Listening' && state.transcribing) {
      clearTranscribing();
    }
    if (data.label === 'Listening' || data.label === 'Paused' || data.label === 'Idle') {
      if (
        !state.live.on &&
        !state.transcribing &&
        (!state.currentTask || state.currentTask.state !== 'active')
      ) {
        capture.stop();
      }
    }
    pushSnapshot();
  },
  onSay: (data) => {
    clearTranscribing();
    state.answer = data.text;
    state.answerAt = Date.now();
    pushSnapshot();
  },
  onTaskUpdated: (data) => {
    clearTranscribing();
    const notes = Array.isArray(data.notes)
      ? data.notes.map((n) => sanitizeText(String(n)))
      : typeof data.notes === 'string' && data.notes.trim()
        ? [sanitizeText(data.notes)]
        : [];
    const updated: ActiveTask = {
      taskId: data.task_id,
      title: data.title,
      state: data.state,
      notes,
      origin: data.origin,
      startedAt:
        state.currentTask && state.currentTask.taskId === data.task_id
          ? state.currentTask.startedAt
          : Date.now()
    };

    if (data.state === 'active' || data.state === 'queued') {
      if (state.currentTask && state.currentTask.taskId !== data.task_id) {
        clearTaskConfirmApproval();
      }
      state.currentTask = updated;
      state.pausedByUser = false;
      state.pauseReason = null;
      capture.start();
      refreshFocusContext();
    } else {
      if (state.currentTask && state.currentTask.taskId === data.task_id) {
        state.currentTask = null;
        clearTaskConfirmApproval();
      }
      if (allowConfirmForTaskId === data.task_id) {
        clearTaskConfirmApproval();
      }
      state.recentTasks = [
        updated,
        ...state.recentTasks.filter((t) => t.taskId !== data.task_id)
      ].slice(0, 20);
      overlay.clearAndHide();
      if (!state.live.on) {
        capture.stop();
      }
    }
    pushSnapshot();
  },
  onSafetyEvent: (type, data) => {
    if (type === 'computer.safety.started') {
      upsertCommandStep({
        cmdId: data.cmd_id,
        line: '',
        status: 'gated',
        at: Date.now()
      });
    } else if (type === 'computer.safety.finished') {
      if (data.withdrawn || data.outcome === 'block') {
        upsertCommandStep({
          cmdId: data.cmd_id,
          line: '',
          status: 'error',
          error: data.reason
            ? sanitizeText(data.reason)
            : data.withdrawn
              ? 'Withdrawn'
              : 'Blocked by safety gate',
          at: Date.now()
        });
      }
    }
    pushSnapshot();
  },
  onCommands: (data) => {
    const cmds = data.cmds || [];
    const lines = cmds.map((c) => c.line);
    if (lines.length > 0) {
      state.plannedLines = [...state.plannedLines, ...lines].slice(-10);
      const isDrive = state.mode === 'drive' && !state.demoMode;
      const actionSpeed = settingsStore?.getPublicSettings().actionSpeed ?? 'balanced';
      for (const cmd of cmds) {
        upsertCommandStep({
          cmdId: cmd.cmd_id,
          line: cmd.line,
          status: isDrive ? 'gated' : 'ok',
          via: isDrive ? 'hid-events' : state.mode === 'guide' ? 'noop' : 'dry-run',
          at: Date.now()
        });
        if (state.mode === 'guide' || !isDrive) {
          overlay.showFromCommandLine(cmd.line, lastFrameSize.width, lastFrameSize.height, actionSpeed);
        }
      }
      pushSnapshot();
    }
  },
  onConfirmRequest: (data) => {
    const highRisk = isHighRiskConfirm(data.summary);
    const activeTaskId = state.currentTask?.taskId ?? null;
    const autoBySetting =
      state.mode === 'drive' &&
      !state.demoMode &&
      Boolean(settingsStore?.getPublicSettings().autoApproveSafeKeys) &&
      isSafeNonDestructiveKeyConfirm(data.summary);
    const autoByTask =
      !highRisk &&
      activeTaskId !== null &&
      allowConfirmForTaskId !== null &&
      allowConfirmForTaskId === activeTaskId;

    if (autoBySetting || autoByTask) {
      appendLog(
        `[confirm] auto-approved (${autoBySetting ? 'safe-key-setting' : 'task-scoped'}): ${data.summary}`
      );
      wsClient.sendConfirmReply(data.confirm_id, true);
      return;
    }

    clearConfirmTimer();
    refreshFocusContext();
    const countdownS =
      Number.isFinite(data.countdown_s) && data.countdown_s > 0
        ? data.countdown_s
        : DEFAULT_CONFIRM_COUNTDOWN_S;
    state.pendingConfirm = {
      confirmId: data.confirm_id,
      cmdId: data.cmd_id ?? null,
      summary: data.summary,
      countdownS,
      receivedAt: Date.now(),
      allowForTask: !highRisk && activeTaskId !== null
    };
    // Expand from pill mode so the user clearly sees the consent prompt.
    if (state.pillMode) {
      applyPillMode(false);
    }
    showWindow();
    confirmTimer = setTimeout(() => {
      if (state.pendingConfirm?.confirmId === data.confirm_id) {
        resolveConfirm(data.confirm_id, false);
      }
    }, Math.ceil(countdownS * 1000));
    pushSnapshot();
  },
  onLiveState: (data) => {
    state.live = {
      ...state.live,
      on: data.on,
      provider: data.provider ?? state.live.provider,
      fps: data.fps ?? null,
      audioRate: data.audio_rate ?? state.live.audioRate,
      error: data.error ? sanitizeText(data.error) : null,
      userSpeaking: data.on ? state.live.userSpeaking : false,
      agentSpeaking: data.on ? state.live.agentSpeaking : false
    };
    if (data.on) {
      capture.start();
    } else {
      clearRendererAudio();
      if (!state.currentTask) {
        capture.stop();
      }
    }
    pushSnapshot();
  },
  onLiveTranscript: (data) => {
    const isFinal = data.final === true;
    const list = [...state.live.transcript];
    const last = list[list.length - 1];
    if (last && last.role === data.role && !last.final) {
      list[list.length - 1] = { ...last, text: data.text, final: isFinal };
    } else {
      transcriptSeq += 1;
      list.push({ id: transcriptSeq, role: data.role, text: data.text, final: isFinal });
    }
    state.live = {
      ...state.live,
      transcript: list.slice(-40)
    };
    pushSnapshot();
  },
  onLiveActivity: (data) => {
    state.live = {
      ...state.live,
      userSpeaking: data.who === 'user' ? data.active : state.live.userSpeaking,
      agentSpeaking: data.who === 'agent' ? data.active : state.live.agentSpeaking
    };
    if (data.who === 'agent' && data.interrupted) {
      clearRendererAudio();
    }
    pushSnapshot();
  },
  onVoiceOut: (pcm16) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const copy = pcm16.buffer.slice(pcm16.byteOffset, pcm16.byteOffset + pcm16.byteLength);
      mainWindow.webContents.send('freefall:voice-out', copy);
    }
  },
  onError: (data) => {
    clearTranscribing();
    if (
      !state.live.on &&
      (!state.currentTask ||
        (state.currentTask.state !== 'active' && state.currentTask.state !== 'queued'))
    ) {
      capture.stop();
    }
    if (tryTriggerModelFallback(data.code, data.message)) {
      return;
    }
    setLastError(data.code, data.message);
    appendLog(`[brain:error:${data.code}] ${data.message}`);
    pushSnapshot();
  },
  onExecuteCommand: async (cmd, mode) => {
    if (mode !== 'drive' || state.demoMode) {
      return {
        ok: true,
        observed: { via: mode === 'guide' ? 'noop' : 'dry-run', planned: [cmd.line] }
      };
    }

    upsertCommandStep({
      cmdId: cmd.cmd_id,
      line: cmd.line,
      status: 'running',
      via: 'hid-events',
      at: Date.now()
    });
    const overlaySpeed = settingsStore?.getPublicSettings().actionSpeed ?? 'balanced';
    overlay.showFromCommandLine(cmd.line, lastFrameSize.width, lastFrameSize.height, overlaySpeed);
    pushSnapshot();

    const openHandled = tryHandleOpenCommand(cmd.line);
    if (openHandled) {
      upsertCommandStep({
        cmdId: cmd.cmd_id,
        line: cmd.line,
        status: openHandled.ok ? 'ok' : 'error',
        via: 'hid-events',
        error: openHandled.error,
        at: Date.now()
      });
      if (!openHandled.ok && openHandled.error) {
        setLastError('drive', openHandled.error);
      }
      pushSnapshot();
      return openHandled;
    }

    if (cmd.image && typeof cmd.image.png === 'string' && cmd.image.png.length > 0) {
      try {
        const pngBuf = Buffer.from(cmd.image.png, 'base64');
        const img = nativeImage.createFromBuffer(pngBuf);
        if (img.isEmpty()) {
          const error = 'Failed to decode copied image region.';
          upsertCommandStep({
            cmdId: cmd.cmd_id,
            line: cmd.line,
            status: 'error',
            via: 'hid-events',
            error,
            at: Date.now()
          });
          setLastError('drive', error);
          pushSnapshot();
          return { ok: false, error, observed: { via: 'hid-events', line: cmd.line } };
        }
        clipboard.writeImage(img);
        upsertCommandStep({
          cmdId: cmd.cmd_id,
          line: cmd.line,
          status: 'ok',
          via: 'hid-events',
          at: Date.now()
        });
        pushSnapshot();
        return {
          ok: true,
          observed: {
            via: 'hid-events',
            line: cmd.line,
            clipboard: 'image',
            ...(cmd.image.width ? { width: cmd.image.width } : {}),
            ...(cmd.image.height ? { height: cmd.image.height } : {})
          }
        };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        upsertCommandStep({
          cmdId: cmd.cmd_id,
          line: cmd.line,
          status: 'error',
          via: 'hid-events',
          error,
          at: Date.now()
        });
        setLastError('drive', error);
        pushSnapshot();
        return { ok: false, error, observed: { via: 'hid-events', line: cmd.line } };
      }
    }

    const matchedDisplay = getMatchedDisplay();
    const physBounds = lastCapturedDisplayBounds && lastCapturedDisplayId === matchedDisplay.id
      ? (typeof screen.dipToScreenRect === 'function'
          ? screen.dipToScreenRect(null, lastCapturedDisplayBounds)
          : {
              x: Math.round(lastCapturedDisplayBounds.x * lastCapturedDisplayScaleFactor),
              y: Math.round(lastCapturedDisplayBounds.y * lastCapturedDisplayScaleFactor),
              width: Math.round(lastCapturedDisplayBounds.width * lastCapturedDisplayScaleFactor),
              height: Math.round(lastCapturedDisplayBounds.height * lastCapturedDisplayScaleFactor)
            })
      : getPhysicalDisplayRect(matchedDisplay);

    const pubSettings = settingsStore?.getPublicSettings();
    const binOverride = pubSettings?.freefallBin || undefined;
    const actionSpeed = pubSettings?.actionSpeed ?? 'balanced';
    const res = await windowsRunner.execute(
      cmd.line,
      {
        width: lastFrameSize.width,
        height: lastFrameSize.height,
        physWidth: physBounds.width,
        physHeight: physBounds.height,
        originX: physBounds.x,
        originY: physBounds.y,
        scale: 1,
        display: 1
      },
      binOverride,
      actionSpeed
    );

    upsertCommandStep({
      cmdId: cmd.cmd_id,
      line: cmd.line,
      status: res.ok ? 'ok' : 'error',
      via: typeof res.observed?.via === 'string' ? res.observed.via : 'hid-events',
      ...(res.error ? { error: sanitizeText(res.error) } : {}),
      at: Date.now()
    });
    if (!res.ok) {
      const nowAt = Date.now();
      state.commandSteps = state.commandSteps.map((step) =>
        step.status === 'gated'
          ? { ...step, status: 'error', error: 'Skipped after prior step failed', at: nowAt }
          : step
      );
      if (res.error) {
        setLastError('drive', res.error);
      }
    }
    pushSnapshot();
    return res;
  },
  onClose: (code, reason) => {
    clearTranscribing();
    capture.stop();
    clearRendererAudio();
    clearPendingConfirm(true);
    state.currentTask = null;
    state.listening = false;
    state.live = { ...initialLiveStatus(), speak: state.live.speak };
    if (isQuitting) return;

    const note = `Disconnected from brain (code=${code}${reason ? `: ${reason}` : ''})`;
    appendLog(`[ws] ${note}`);
    if (brain.isRunning() && state.connection !== 'stopped') {
      scheduleWsReconnect(note);
    } else {
      wsClient.clearPendingTexts();
      setConnection('error', note);
      pushSnapshot();
    }
  },
  onLog: (line) => {
    appendLog(`[ws] ${line}`);
  }
});

const capture = new ScreenCaptureService({
  getClock: () => wsClient.now(),
  onFrame: (frame) => {
    lastFrameSize = { width: frame.width, height: frame.height };
    lastCapturedDisplayId = frame.electronDisplayId;
    lastCapturedDisplayBounds = frame.displayBounds;
    lastCapturedDisplayScaleFactor = frame.displayScaleFactor;
    wsClient.sendScreenFrame(frame);
  },
  onStateChange: (capturing) => {
    state.capturing = capturing;
    pushSnapshot();
  },
  onError: (message) => {
    appendLog(`[capture] ${message}`);
    setLastError('capture', message);
    pushSnapshot();
  }
});

function scheduleWsReconnect(reasonNote: string): void {
  clearReconnectTimer();
  if (isQuitting || !brain.isRunning()) {
    wsClient.clearPendingTexts();
    setConnection('error', reasonNote);
    pushSnapshot();
    return;
  }
  if (reconnectAttempt >= MAX_WS_RECONNECT_ATTEMPTS) {
    wsClient.clearPendingTexts();
    setConnection('error', `${reasonNote}. Reconnect attempts exhausted.`);
    pushSnapshot();
    return;
  }

  const attempt = reconnectAttempt;
  reconnectAttempt += 1;
  const delayMs = Math.min(15_000, 1000 * Math.pow(2, attempt));
  setConnection(
    'reconnecting',
    `Reconnecting to brain in ${Math.round(delayMs / 1000)}s (attempt ${reconnectAttempt}/${MAX_WS_RECONNECT_ATTEMPTS})...`
  );
  pushSnapshot();

  const gen = startGeneration;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (
      isQuitting ||
      gen !== startGeneration ||
      !brain.isRunning() ||
      state.connection !== 'reconnecting'
    ) {
      return;
    }
    const token = brain.getOwnerToken();
    void wsClient
      .connect({
        url: getWsUrl(),
        ownerToken: token,
        mode: state.mode,
        allowDrive: !state.demoMode,
        displays: getDisplays()
      })
      .catch((err) => {
        if (isQuitting || gen !== startGeneration) return;
        const msg = err instanceof Error ? err.message : String(err);
        appendLog(`[ws] Reconnect attempt failed: ${msg}`);
        if (brain.isRunning() && state.connection === 'reconnecting') {
          scheduleWsReconnect(msg);
        } else {
          wsClient.clearPendingTexts();
          setConnection('error', msg);
          pushSnapshot();
        }
      });
  }, delayMs);
}

function clearTranscribing(): void {
  if (transcribingTimer) {
    clearTimeout(transcribingTimer);
    transcribingTimer = null;
  }
  state.transcribing = false;
  state.transcribingStartedAt = null;
}

function surfaceBrainLog(line: string): void {
  appendLog(line);
  const lower = line.toLowerCase();
  const isSpeechFallbackInfo =
    lower.includes('; using ') && lower.includes(' on this computer');
  const isFailure =
    !isSpeechFallbackInfo &&
    line.startsWith('[stderr]') &&
    (lower.includes('error') ||
      lower.includes('failed') ||
      lower.includes('push to talk:') ||
      lower.includes('http 4') ||
      lower.includes('http 5') ||
      lower.includes('missingkey'));
  if (isFailure) {
    const cleaned = sanitizeText(line.replace(/^\[stderr\]\s*/, '')).slice(0, 240);
    if (tryTriggerModelFallback('brain', cleaned)) {
      return;
    }
    // Avoid overwriting a richer protocol error that just arrived.
    if (!state.lastError || Date.now() - state.lastError.at > 500) {
      setLastError('brain', cleaned);
      pushSnapshot();
    }
  }
}

function resetFallbackState(): void {
  sessionFallbackProvider = null;
  attemptedProviders.clear();
  fallbackInFlight = false;
  pendingReplayAfterFallback = null;
  state.fallbackNotice = null;
}

function tryTriggerModelFallback(code: string, message: string): boolean {
  if (fallbackInFlight || !lastSubmittedText || !settingsStore) {
    return false;
  }
  const pub = settingsStore.getPublicSettings();
  if (!pub.autoFallback) {
    return false;
  }
  const status = extractTransientStatus(code, message);
  if (!status) {
    return false;
  }
  const resolved = settingsStore.getResolvedBrainConfig();
  if (resolved.demoMode) {
    return false;
  }
  const currentProvider = (
    state.brainInfo?.provider ??
    sessionFallbackProvider ??
    resolved.provider
  )
    .trim()
    .toLowerCase();
  attemptedProviders.add(currentProvider);

  const target = getFallbackModel(currentProvider, {
    autoFallback: pub.autoFallback,
    secretsPresent: {
      gemini: pub.configuredKeys.gemini,
      openrouter: pub.configuredKeys.openrouter
    },
    attemptedProviders
  });
  if (!target) {
    return false;
  }

  attemptedProviders.add(target);
  fallbackInFlight = true;
  sessionFallbackProvider = target;
  pendingReplayAfterFallback = {
    text: lastSubmittedText,
    replay: lastSubmittedReplay
  };
  state.lastError = null;
  state.fallbackNotice = `High demand on ${currentProvider} (${status}). Switching to ${target} and retrying…`;
  appendLog(
    `[fallback] HTTP ${status} on ${currentProvider}; switching session to ${target} and retrying once.`
  );
  pushSnapshot();
  void startAndConnect({ providerOverride: target, preserveFallbackState: true });
  return true;
}

function clearRendererAudio(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('freefall:clear-audio');
  }
}

const HIGH_RISK_CONFIRM_PATTERN =
  /\b(alt\+f4|ctrl\+w|ctrl\+q|cmd\+q|close|quit|exit|delete|remove|erase|format|rm|del|shutdown|restart|reboot|powershell|cmd\.exe|terminal|bash|shell|sudo|send|submit|pay|buy|purchase|transfer|password|secret|token|api\s*key)\b/i;

const SAFE_NAV_KEY_PATTERN =
  /^press\s+(return|enter|tab|space|left|right|up|down|home|end|pageup|pagedown)\b/i;

function isHighRiskConfirm(summary: string): boolean {
  return HIGH_RISK_CONFIRM_PATTERN.test(summary);
}

function isSafeNonDestructiveKeyConfirm(summary: string): boolean {
  if (isHighRiskConfirm(summary)) return false;
  return SAFE_NAV_KEY_PATTERN.test(summary.trim());
}

function clearTaskConfirmApproval(): void {
  allowConfirmForTaskId = null;
}

function clearConfirmTimer(): void {
  if (confirmTimer) {
    clearTimeout(confirmTimer);
    confirmTimer = null;
  }
}

function clearPendingConfirm(sendDeny: boolean): void {
  const pending = state.pendingConfirm;
  clearConfirmTimer();
  state.pendingConfirm = null;
  if (sendDeny && pending) {
    wsClient.sendConfirmReply(pending.confirmId, false);
  }
}

function resolveConfirm(confirmId: string, approved: boolean, scope: ConfirmScope = 'once'): void {
  const pending = state.pendingConfirm;
  if (!pending || pending.confirmId !== confirmId) {
    return;
  }
  clearConfirmTimer();
  state.pendingConfirm = null;
  if (approved && scope === 'task' && !isHighRiskConfirm(pending.summary) && state.currentTask) {
    allowConfirmForTaskId = state.currentTask.taskId;
    appendLog(`[confirm] task-scoped approval enabled for task ${String(state.currentTask.taskId)}`);
  }
  if (!approved) {
    overlay.clearAndHide();
    state.pausedByUser = true;
    state.pauseReason = 'Action denied — you have control.';
  }
  wsClient.sendConfirmReply(confirmId, approved);
  pushSnapshot();
}

function emitSettingsUpdated(settings: PublicSettings): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('freefall:settings-updated', settings);
  }
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send('freefall:settings-updated', settings);
  }
}

function pushSnapshot(): void {
  syncDiagnostics();
  state.logsTail = logBuffer.tail(50);
  const payload: AppSnapshot = { ...state };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('freefall:snapshot', payload);
  }
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send('freefall:snapshot', payload);
  }
  updateTrayTooltip();
}

function getDisplays(): DisplayInfo[] {
  const all = screen.getAllDisplays();
  const primary = getMatchedDisplay();
  const ordered = [primary, ...all.filter((d) => d.id !== primary.id)];
  return ordered.map((d, idx) => {
    const phys = getPhysicalDisplayRect(d);
    return {
      id: idx + 1,
      width_pt: phys.width,
      height_pt: phys.height,
      scale: 1,
      origin: [phys.x, phys.y]
    };
  });
}

function clampToWorkArea(x: number, y: number, w: number, h: number): { x: number; y: number } {
  const { workArea } = screen.getPrimaryDisplay();
  const minX = workArea.x + 8;
  const maxX = Math.max(minX, workArea.x + workArea.width - w - 8);
  const minY = workArea.y + 8;
  const maxY = Math.max(minY, workArea.y + workArea.height - h - 8);
  return {
    x: Math.min(maxX, Math.max(minX, Math.round(x))),
    y: Math.min(maxY, Math.max(minY, Math.round(y)))
  };
}

function applyPillMode(pill: boolean): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (state.pillMode === pill) return;

  const { workArea } = screen.getPrimaryDisplay();
  const cur = mainWindow.getBounds();
  if (!state.pillMode && pill) {
    lastExpandedBounds = { x: cur.x, y: cur.y };
    state.pillMode = true;
    const targetX = cur.x + cur.width - PILL_WIDTH;
    const targetY = cur.y + cur.height - PILL_HEIGHT;
    const pos = clampToWorkArea(targetX, targetY, PILL_WIDTH, PILL_HEIGHT);
    mainWindow.setBounds({ x: pos.x, y: pos.y, width: PILL_WIDTH, height: PILL_HEIGHT });
    mainWindow.setAlwaysOnTop(true, 'floating');
  } else {
    state.pillMode = false;
    const defaultX = workArea.x + workArea.width - POPOVER_WIDTH - EDGE_MARGIN;
    const defaultY = workArea.y + workArea.height - POPOVER_HEIGHT - EDGE_MARGIN;
    const wantedX = lastExpandedBounds ? lastExpandedBounds.x : defaultX;
    const wantedY = lastExpandedBounds ? lastExpandedBounds.y : defaultY;
    const pos = clampToWorkArea(wantedX, wantedY, POPOVER_WIDTH, POPOVER_HEIGHT);
    mainWindow.setBounds({ x: pos.x, y: pos.y, width: POPOVER_WIDTH, height: POPOVER_HEIGHT });
    mainWindow.setAlwaysOnTop(state.alwaysOnTop, 'floating');
  }
  pushSnapshot();
}

async function startAndConnect(options?: {
  providerOverride?: string;
  preserveFallbackState?: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  const gen = ++startGeneration;
  clearReconnectTimer();
  reconnectAttempt = 0;

  if (!options?.preserveFallbackState) {
    resetFallbackState();
  }

  const prev = activeStartPromise;
  const run = (async (): Promise<{ ok: boolean; error?: string }> => {
    if (prev) {
      try {
        await prev;
      } catch {
        // ignore previous attempt error
      }
    }
    if (gen !== startGeneration || isQuitting) {
      return { ok: false, error: 'Superseded by a newer connection request.' };
    }

    capture.stop();
    clearTranscribing();
    clearRendererAudio();
    clearPendingConfirm(false);
    wsClient.close({ preserveQueue: true });
    state.currentTask = null;
    state.plannedLines = [];
    state.commandSteps = [];
    state.listening = false;
    state.live = { ...initialLiveStatus(), speak: state.live.speak };
    state.lastError = null;

    const resolvedCfg = settingsStore
      ? settingsStore.getResolvedBrainConfig()
      : {
          demoMode: state.demoMode,
          provider: state.demoMode ? 'fake:demo' : 'gemini:gemini-3.8-flash',
          decider: 'local',
          stt: undefined,
          sttLanguage: undefined,
          liveProvider: 'interactions:gemini-live-duplex-1' as const,
          captureScope: 'screen' as const,
          captureQuality: 'balanced' as const,
          actionSpeed: 'balanced' as const,
          showOverlay: true,
          customInstructions: '',
          binOverride: undefined,
          extraEnv: {}
        };
    const activeProvider = options?.providerOverride ?? sessionFallbackProvider ?? resolvedCfg.provider;
    capture.configure({
      scope: resolvedCfg.captureScope,
      quality: resolvedCfg.captureQuality
    });
    overlay.setEnabled(resolvedCfg.showOverlay);
    syncLogSecrets();
    state.demoMode = resolvedCfg.demoMode;
    if (state.demoMode && state.mode === 'drive') {
      state.mode = 'dry-run';
    }
    windowsRunner.resetAbort();
    setConnection(
      'starting-brain',
      resolvedCfg.demoMode
        ? 'Starting Freefall brain (fake:demo mode)...'
        : `Starting Freefall brain (${activeProvider})...`
    );
    pushSnapshot();

    try {
      const started = await brain.start({
        host: HOST,
        port: DEFAULT_PORT,
        demoMode: resolvedCfg.demoMode,
        provider: activeProvider,
        decider: resolvedCfg.decider,
        stt: resolvedCfg.stt,
        sttLanguage: resolvedCfg.sttLanguage,
        binOverride: resolvedCfg.binOverride,
        extraEnv: resolvedCfg.extraEnv,
        onLog: (line) => {
          surfaceBrainLog(line);
        },
        onExit: (code) => {
          if (isQuitting || gen !== startGeneration) return;
          clearReconnectTimer();
          capture.stop();
          clearTranscribing();
          clearRendererAudio();
          wsClient.close();
          setConnection('error', `Brain exited unexpectedly (code=${code ?? 'unknown'})`);
          pushSnapshot();
        }
      });

      if (gen !== startGeneration || isQuitting) {
        await brain.stop();
        return { ok: false, error: 'Superseded by a newer connection request.' };
      }

      activePort = started.port;
      syncLogSecrets();
      setConnection('connecting', 'Verifying brain session...');
      pushSnapshot();

      await wsClient.connect({
        url: getWsUrl(),
        ownerToken: started.ownerToken,
        mode: state.mode,
        allowDrive: !state.demoMode,
        displays: getDisplays()
      });

      if (gen !== startGeneration || isQuitting) {
        wsClient.close();
        await brain.stop();
        return { ok: false, error: 'Superseded by a newer connection request.' };
      }

      return { ok: true };
    } catch (err) {
      if (gen !== startGeneration || isQuitting) {
        return { ok: false, error: 'Superseded by a newer connection request.' };
      }
      clearReconnectTimer();
      capture.stop();
      clearTranscribing();
      clearRendererAudio();
      wsClient.close();
      const rawMessage = err instanceof Error ? err.message : String(err);
      const sanitized = sanitizeText(rawMessage);
      fallbackInFlight = false;
      pendingReplayAfterFallback = null;
      appendLog(`[startup:error] ${sanitized}`);
      setConnection('error', sanitized);
      setLastError('startup', sanitized);
      pushSnapshot();
      return { ok: false, error: sanitized };
    }
  })();

  activeStartPromise = run;
  try {
    return await run;
  } finally {
    if (activeStartPromise === run) {
      activeStartPromise = null;
    }
  }
}

function stopActiveTask(reason = 'Stopped by user — you have control.'): void {
  clearReconnectTimer();
  reconnectAttempt = 0;
  windowsRunner.abort();
  clearTranscribing();
  clearTaskConfirmApproval();
  overlay.clearAndHide();
  capture.stop();
  clearRendererAudio();
  clearPendingConfirm(true);
  wsClient.clearPendingTexts();
  state.listening = false;
  state.pausedByUser = true;
  state.pauseReason = reason;
  if (wsClient.isOpen()) {
    wsClient.sendInputNack('escape');
    if (state.live.on) {
      wsClient.sendLiveStop();
    }
  } else if (state.connection === 'reconnecting') {
    setConnection('stopped', 'Connection stopped by user.');
  }
  state.live = {
    ...state.live,
    on: false,
    userSpeaking: false,
    agentSpeaking: false
  };
  pushSnapshot();
}

function getAppIconPath(): string | undefined {
  const candidates = [
    path.join(process.resourcesPath ?? '', 'icon.ico'),
    path.join(__dirname, '../../build/icon.ico'),
    path.join(__dirname, '../../build/icon.png')
  ];
  for (const candidate of candidates) {
    try {
      const img = nativeImage.createFromPath(candidate);
      if (!img.isEmpty()) return candidate;
    } catch {
      // continue to next candidate
    }
  }
  return undefined;
}

function createTrayIcon(): Electron.NativeImage {
  const iconPath = getAppIconPath();
  if (iconPath) {
    const img = nativeImage.createFromPath(iconPath);
    if (!img.isEmpty()) {
      return img.resize({ width: 16, height: 16 });
    }
  }
  // Fallback: authentic Freefall DropMark in Canopy coral-orange (#FF7246)
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 28 28">
      <path d="M3 3 L18.43 7.34 A9 9 0 1 1 7.34 18.43 Z" fill="#FF7246" stroke="#FFFFFF" stroke-width="1.3"/>
    </svg>
  `.trim();
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  return nativeImage.createFromDataURL(dataUrl).resize({ width: 16, height: 16 });
}

function updateTrayTooltip(): void {
  if (!tray) return;
  const parts = [`Freefall — ${state.connection}`];
  if (state.listening) parts.push('Listening');
  if (state.capturing) parts.push('Capturing');
  if (state.live.on) parts.push('Live');
  tray.setToolTip(parts.join(' · '));
}

function createTray(): void {
  tray = new Tray(createTrayIcon());
  const menu = Menu.buildFromTemplate([
    { label: 'Show Freefall', click: () => showWindow() },
    {
      label: state.pillMode ? 'Expand Command Box' : 'Compact Pill Mode',
      click: () => {
        showWindow();
        applyPillMode(!state.pillMode);
      }
    },
    { label: 'Settings...', click: () => openSettingsWindow() },
    { label: 'Stop Task / Live (Ctrl+Alt+X)', click: () => stopActiveTask() },
    { type: 'separator' },
    {
      label: 'Quit Freefall',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => {
    if (mainWindow?.isVisible()) {
      mainWindow.hide();
    } else {
      showWindow();
    }
  });
  updateTrayTooltip();
}

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.show();
  mainWindow.focus();
}

function hardenWebContents(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    appendLog(`[renderer:gone] reason=${details.reason} exitCode=${details.exitCode}`);
    setLastError('renderer', `Renderer process exited unexpectedly (${details.reason}).`);
    pushSnapshot();
  });
}

function registerMediaPermissionHandlers(): void {
  const expectedRendererPath = path.resolve(path.join(__dirname, '../renderer/index.html'));
  const expectedRendererFileUrl = pathToFileURL(expectedRendererPath).href.toLowerCase();

  const isAllowedRendererOrigin = (rawUrl: string | undefined | null): boolean => {
    if (!rawUrl) return false;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'file:') {
        const resolved = path.resolve(fileURLToPath(parsed)).toLowerCase();
        return (
          resolved === expectedRendererPath.toLowerCase() ||
          parsed.href.split(/[?#]/)[0].toLowerCase() === expectedRendererFileUrl
        );
      }
      if (
        !app.isPackaged &&
        parsed.protocol === 'http:' &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
        parsed.port === '5173'
      ) {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  };

  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      if (permission !== 'media') {
        callback(false);
        return;
      }
      const candidateUrl = details?.requestingUrl || webContents?.getURL();
      callback(isAllowedRendererOrigin(candidateUrl));
    }
  );

  session.defaultSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) => {
      if (permission !== 'media') return false;
      const wcUrl = webContents?.getURL();
      if (wcUrl && isAllowedRendererOrigin(wcUrl)) return true;
      if (details?.embeddingOrigin && isAllowedRendererOrigin(details.embeddingOrigin)) {
        return true;
      }
      if (!app.isPackaged && isAllowedRendererOrigin(requestingOrigin)) return true;
      return false;
    }
  );

  mediaPermissionHandlersRegistered = true;
}

const SAFE_OPEN_APPS = new Map<string, { exe: string; args: string[] }>([
  ['notepad', { exe: 'notepad.exe', args: [] }],
  ['calc', { exe: 'calc.exe', args: [] }],
  ['calculator', { exe: 'calc.exe', args: [] }],
  ['paint', { exe: 'mspaint.exe', args: [] }],
  ['mspaint', { exe: 'mspaint.exe', args: [] }],
  ['explorer', { exe: 'explorer.exe', args: [] }],
  ['chrome', { exe: 'chrome.exe', args: [] }],
  ['edge', { exe: 'msedge.exe', args: [] }],
  ['msedge', { exe: 'msedge.exe', args: [] }],
  ['code', { exe: 'cmd.exe', args: ['/d', '/s', '/c', 'code'] }],
  ['vscode', { exe: 'cmd.exe', args: ['/d', '/s', '/c', 'code'] }],
  ['cmd', { exe: 'cmd.exe', args: [] }],
  ['powershell', { exe: 'powershell.exe', args: [] }],
  ['terminal', { exe: 'wt.exe', args: [] }],
  ['wt', { exe: 'wt.exe', args: [] }],
  ['taskmgr', { exe: 'taskmgr.exe', args: [] }]
]);

function tryHandleOpenCommand(line: string): { ok: boolean; error?: string; observed?: Record<string, unknown> } | null {
  const match = /^open\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/i.exec(line.trim());
  if (!match) return null;
  const target = (match[1] ?? match[2] ?? match[3] ?? '').trim().toLowerCase();
  const entry = SAFE_OPEN_APPS.get(target);
  if (!entry) {
    return {
      ok: false,
      error: `open "${target}" is not in the safe Windows app allowlist (${[...SAFE_OPEN_APPS.keys()].join(', ')}).`,
      observed: { via: 'hid-events', line }
    };
  }
  try {
    const child = spawn(entry.exe, entry.args, { detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true, observed: { via: 'hid-events', line, app: entry.exe } };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to launch ${entry.exe}: ${err instanceof Error ? err.message : String(err)}`,
      observed: { via: 'hid-events', line }
    };
  }
}

function createWindow(): void {
  const { workArea } = screen.getPrimaryDisplay();
  const pos = clampToWorkArea(
    workArea.x + workArea.width - POPOVER_WIDTH - EDGE_MARGIN,
    workArea.y + workArea.height - POPOVER_HEIGHT - EDGE_MARGIN,
    POPOVER_WIDTH,
    POPOVER_HEIGHT
  );

  mainWindow = new BrowserWindow({
    width: POPOVER_WIDTH,
    height: POPOVER_HEIGHT,
    x: pos.x,
    y: pos.y,
    title: 'Freefall',
    icon: getAppIconPath(),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    ...(process.platform === 'win32' ? { backgroundMaterial: 'acrylic' as const } : {}),
    hasShadow: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    alwaysOnTop: state.alwaysOnTop,
    show: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  hardenWebContents(mainWindow);

  mainWindow.on('moved', () => {
    if (!mainWindow || mainWindow.isDestroyed() || state.pillMode) return;
    const b = mainWindow.getBounds();
    lastExpandedBounds = { x: b.x, y: b.y };
  });

  mainWindow.on('close', (event) => {
    clearPendingConfirm(true);
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  const rendererHtml = path.join(__dirname, '../renderer/index.html');
  void mainWindow.loadFile(rendererHtml);
}

function openSettingsWindow(pane?: string): void {
  const normalizedPane = typeof pane === 'string' && pane.trim() ? pane.trim() : undefined;
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    if (normalizedPane) {
      settingsWindow.webContents.send('freefall:open-settings-pane', normalizedPane);
    }
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 720,
    height: 520,
    title: 'Freefall Settings',
    icon: getAppIconPath(),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    ...(process.platform === 'win32' ? { backgroundMaterial: 'acrylic' as const } : {}),
    hasShadow: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    center: true,
    show: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  hardenWebContents(settingsWindow);

  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });

  const rendererHtml = path.join(__dirname, '../renderer/index.html');
  void settingsWindow.loadFile(rendererHtml, {
    query: {
      view: 'settings',
      ...(normalizedPane ? { pane: normalizedPane } : {})
    }
  });
}

function registerShortcuts(): void {
  // Never register bare Escape or Alt+Space.
  const stopOk = globalShortcut.register(STOP_SHORTCUT, () => {
    stopActiveTask();
  });
  if (!stopOk) {
    appendLog(`[shortcut] Could not register ${STOP_SHORTCUT}`);
    pushSnapshot();
  }

  const pttOk = globalShortcut.register(PTT_SHORTCUT, () => {
    if (state.pillMode) {
      applyPillMode(false);
    }
    showWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('freefall:toggle-ptt');
    }
  });
  if (!pttOk) {
    appendLog(`[shortcut] Could not register ${PTT_SHORTCUT}`);
    pushSnapshot();
  }
}

async function runSelfTest(): Promise<SelfTestResult> {
  const checks: SelfTestCheck[] = [];

  // 1. Brain handshake
  {
    const t0 = Date.now();
    const brainUp = brain.isRunning();
    const wsOpen = wsClient.isOpen();
    const ok = brainUp && wsOpen;
    checks.push({
      id: 'brain_handshake',
      label: 'Brain & WebSocket Handshake',
      ok,
      detail: ok
        ? `Connected on ${HOST}:${activePort} (${state.brainInfo?.provider ?? 'unknown'})`
        : `Brain ${brainUp ? 'running' : 'stopped'}, WS ${wsClient.getConnectionPhase()}`,
      durationMs: Date.now() - t0
    });
  }

  // 2. Screen capture probe
  {
    const t0 = Date.now();
    try {
      const frame = await capture.captureProbeFrame();
      checks.push({
        id: 'screen_capture',
        label: 'Screen Capture',
        ok: true,
        detail: `Captured ${frame.width}x${frame.height} JPEG (${frame.jpeg.length} bytes) on display ${frame.electronDisplayId}`,
        durationMs: Date.now() - t0
      });
    } catch (err) {
      const msg = sanitizeText(err instanceof Error ? err.message : String(err));
      checks.push({
        id: 'screen_capture',
        label: 'Screen Capture',
        ok: false,
        detail: msg,
        durationMs: Date.now() - t0
      });
    }
  }

  // 3. Mic permission (main-side)
  {
    const t0 = Date.now();
    let mediaStatus = 'granted';
    if (process.platform === 'win32' || process.platform === 'darwin') {
      try {
        mediaStatus = systemPreferences.getMediaAccessStatus('microphone');
      } catch {
        mediaStatus = 'unknown';
      }
    }
    const ok =
      mediaPermissionHandlersRegistered &&
      mediaStatus !== 'denied' &&
      mediaStatus !== 'restricted';
    checks.push({
      id: 'mic_permission',
      label: 'Microphone Permission',
      ok,
      detail: `OS status: ${mediaStatus}; Electron media handlers: ${
        mediaPermissionHandlersRegistered ? 'registered' : 'missing'
      }`,
      durationMs: Date.now() - t0
    });
  }

  // 4. WindowsRunner probe (`wait 50`)
  {
    const t0 = Date.now();
    if (!state.currentTask) {
      windowsRunner.resetAbort();
    }
    const binOverride = settingsStore?.getPublicSettings().freefallBin || undefined;
    const res = await windowsRunner.probe(binOverride);
    checks.push({
      id: 'windows_runner',
      label: 'Windows Input Worker',
      ok: res.ok,
      detail: res.ok
        ? `wait 50 ok (events=${String(res.observed?.events ?? 1)})`
        : sanitizeText(res.error || 'WindowsRunner probe failed'),
      durationMs: Date.now() - t0
    });
  }

  return {
    ok: checks.every((c) => c.ok),
    ranAt: Date.now(),
    checks
  };
}

function registerIpc(): void {
  ipcMain.handle('freefall:get-snapshot', () => {
    syncDiagnostics();
    state.logsTail = logBuffer.tail(50);
    return { ...state };
  });

  ipcMain.handle(
    'freefall:send-text',
    async (_event, text: unknown, options: unknown): Promise<boolean> => {
      if (typeof text !== 'string' || !text.trim()) {
        setLastError('input', 'Enter a command or question before sending.');
        pushSnapshot();
        return false;
      }
      if (text.length > 8000) {
        setLastError('input', 'Message is too long (max 8000 characters).');
        pushSnapshot();
        return false;
      }

      const trimmed = text.trim();
      const replay =
        typeof options === 'object' &&
        options !== null &&
        (options as { replay?: unknown }).replay === true;

      const customInst = settingsStore?.getPublicSettings().customInstructions?.trim() ?? '';
      const outgoingText =
        customInst && !replay
          ? `${trimmed}\n\n[User preferences: ${customInst}]`
          : trimmed;

      if (wsClient.isOpen()) {
        windowsRunner.resetAbort();
        state.plannedLines = [];
        state.commandSteps = [];
        state.lastError = null;
        state.pausedByUser = false;
        state.pauseReason = null;
        state.fallbackNotice = null;
        attemptedProviders.clear();
        const currentProv = (
          state.brainInfo?.provider ??
          sessionFallbackProvider ??
          settingsStore?.getResolvedBrainConfig().provider ??
          ''
        )
          .trim()
          .toLowerCase();
        if (currentProv) attemptedProviders.add(currentProv);
        lastSubmittedText = outgoingText;
        lastSubmittedReplay = replay;
        fallbackInFlight = false;
        pendingReplayAfterFallback = null;
        capture.start();
        const sent = wsClient.sendText(outgoingText, replay ? { replay: true } : undefined);
        pushSnapshot();
        return sent;
      }

      if (
        state.connection === 'starting-brain' ||
        state.connection === 'connecting' ||
        state.connection === 'reconnecting'
      ) {
        windowsRunner.resetAbort();
        state.plannedLines = [];
        state.commandSteps = [];
        state.lastError = null;
        state.pausedByUser = false;
        state.pauseReason = null;
        const queued = wsClient.sendText(outgoingText, replay ? { replay: true } : undefined);
        pushSnapshot();
        return queued;
      }

      setLastError('offline', 'Not connected to the Freefall brain yet.');
      pushSnapshot();
      return false;
    }
  );

  ipcMain.handle('freefall:stop-task', () => {
    stopActiveTask();
  });

  ipcMain.handle('freefall:set-mode', async (_event, mode: unknown) => {
    if (mode !== 'dry-run' && mode !== 'guide' && mode !== 'drive') return;
    if (mode === 'drive' && state.demoMode) return;
    const nextMode: SessionMode = mode;
    if (nextMode === state.mode) return;
    clearReconnectTimer();
    state.mode = nextMode;
    await startAndConnect();
  });

  ipcMain.handle(
    'freefall:reply-confirm',
    (_event, confirmId: unknown, approved: unknown, scope: unknown) => {
      if (typeof confirmId !== 'string' || typeof approved !== 'boolean') return;
      const validScope: ConfirmScope = scope === 'task' ? 'task' : 'once';
      resolveConfirm(confirmId, approved, validScope);
    }
  );

  ipcMain.handle('freefall:dismiss-answer', () => {
    state.answer = null;
    state.answerAt = null;
    pushSnapshot();
  });

  ipcMain.handle('freefall:dismiss-error', () => {
    state.lastError = null;
    pushSnapshot();
  });

  ipcMain.handle('freefall:dismiss-paused-banner', () => {
    state.pausedByUser = false;
    state.pauseReason = null;
    pushSnapshot();
  });

  ipcMain.handle('freefall:copy-text', (_event, text: unknown) => {
    if (typeof text === 'string' && text.length <= 65_536) {
      clipboard.writeText(text);
    }
  });

  ipcMain.handle('freefall:toggle-always-on-top', () => {
    state.alwaysOnTop = !state.alwaysOnTop;
    if (!state.pillMode) {
      mainWindow?.setAlwaysOnTop(state.alwaysOnTop, 'floating');
    }
    pushSnapshot();
    return state.alwaysOnTop;
  });

  ipcMain.handle('freefall:set-pill-mode', (_event, pill: unknown) => {
    if (typeof pill !== 'boolean') return;
    applyPillMode(pill);
  });

  ipcMain.handle('freefall:reconnect', async () => {
    await startAndConnect();
  });

  ipcMain.handle('freefall:set-demo-mode', async (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean' || enabled === state.demoMode) return;
    clearReconnectTimer();
    if (settingsStore) {
      const current = settingsStore.getPublicSettings();
      const updated = settingsStore.saveSettings({
        providerPreset: enabled ? 'fake:demo' : 'gemini',
        providerModel: enabled ? '' : current.providerModel,
        stt: current.stt,
        freefallBin: current.freefallBin,
        ollamaBaseUrl: current.ollamaBaseUrl
      });
      emitSettingsUpdated(updated);
    }
    state.demoMode = enabled;
    await startAndConnect();
  });

  ipcMain.handle('freefall:get-settings', () => {
    if (!settingsStore) {
      settingsStore = new SettingsStore();
    }
    return settingsStore.getPublicSettings();
  });

  ipcMain.handle(
    'freefall:save-settings',
    async (_event, input: unknown): Promise<SaveSettingsResult> => {
      if (!settingsStore) {
        settingsStore = new SettingsStore();
      }
      clearReconnectTimer();
      const updated = settingsStore.saveSettings(input as SaveSettingsInput);
      syncLogSecrets();
      emitSettingsUpdated(updated);
      const res = await startAndConnect();
      return {
        ...updated,
        restartError: res.ok ? null : sanitizeText(res.error ?? 'Failed to restart brain.')
      };
    }
  );

  ipcMain.handle('freefall:clear-api-key', (_event, name: unknown) => {
    if (!settingsStore) {
      settingsStore = new SettingsStore();
    }
    if (name !== 'gemini' && name !== 'openrouter' && name !== 'openai') {
      return settingsStore.getPublicSettings();
    }
    const updated = settingsStore.clearApiKey(name as ApiKeyName);
    syncLogSecrets();
    emitSettingsUpdated(updated);
    return updated;
  });

  ipcMain.handle('freefall:open-settings-window', (_event, pane: unknown) => {
    const requestedPane = typeof pane === 'string' && pane.trim() ? pane.trim() : undefined;
    openSettingsWindow(requestedPane);
  });

  ipcMain.handle('freefall:close-settings-window', () => {
    settingsWindow?.close();
  });

  ipcMain.handle('freefall:minimize-to-tray', () => {
    mainWindow?.hide();
  });

  ipcMain.handle('freefall:quit', () => {
    isQuitting = true;
    app.quit();
  });

  // Push-to-Talk & Live audio IPC
  ipcMain.handle('freefall:set-listening', (_event, listening: unknown) => {
    if (typeof listening !== 'boolean') return;
    state.listening = listening;
    pushSnapshot();
  });

  ipcMain.on('freefall:audio-chunk', (_event, chunk: unknown) => {
    if (!wsClient.isOpen()) return;
    if (chunk instanceof ArrayBuffer) {
      if (chunk.byteLength === 0 || chunk.byteLength > 262_144) return;
      wsClient.sendAudioIn(Buffer.from(chunk));
    } else if (ArrayBuffer.isView(chunk)) {
      if (chunk.byteLength === 0 || chunk.byteLength > 262_144) return;
      wsClient.sendAudioIn(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    }
  });

  ipcMain.handle('freefall:end-audio', () => {
    state.listening = false;
    state.lastError = null;
    if (wsClient.isOpen()) {
      windowsRunner.resetAbort();
      state.commandSteps = [];
      clearTranscribing();
      state.transcribing = true;
      state.transcribingStartedAt = Date.now();
      // Pre-warm screen capture so a fresh frame is ready when local STT finishes.
      capture.start();
      transcribingTimer = setTimeout(() => {
        if (state.transcribing) {
          clearTranscribing();
          if (!state.currentTask && !state.live.on) {
            capture.stop();
          }
          setLastError(
            'audio_timeout',
            'Speech transcription timed out. Try typing or switching to a faster STT model.'
          );
          pushSnapshot();
        }
      }, TRANSCRIBING_TIMEOUT_MS);
      wsClient.sendAudioEnd();
    }
    pushSnapshot();
  });

  ipcMain.handle('freefall:report-audio-error', (_event, message: unknown) => {
    if (typeof message !== 'string' || !message.trim()) return;
    const clipped = message.trim().slice(0, 1000);
    state.listening = false;
    appendLog(`[audio] ${clipped}`);
    setLastError('mic', clipped);
    pushSnapshot();
  });

  ipcMain.handle('freefall:report-renderer-error', (_event, message: unknown) => {
    if (typeof message !== 'string' || !message.trim()) return;
    const clipped = sanitizeText(message.trim().slice(0, 1000));
    appendLog(`[renderer] ${clipped}`);
    setLastError('renderer', clipped);
    pushSnapshot();
  });

  ipcMain.handle('freefall:live-start', (_event, speak: unknown) => {
    if (!wsClient.isOpen()) {
      setLastError('offline', 'Connect to the brain before starting Live mode.');
      pushSnapshot();
      return;
    }
    windowsRunner.resetAbort();
    const wantSpeak = speak === true;
    state.live = {
      ...state.live,
      error: null,
      speak: wantSpeak,
      transcript: []
    };
    const liveProvider = settingsStore?.getPublicSettings().liveProvider;
    wsClient.sendLiveStart({ provider: liveProvider, speak: wantSpeak });
    pushSnapshot();
  });

  ipcMain.handle('freefall:live-stop', () => {
    clearRendererAudio();
    if (wsClient.isOpen()) {
      wsClient.sendLiveStop();
    }
    state.live = {
      ...state.live,
      on: false,
      userSpeaking: false,
      agentSpeaking: false
    };
    if (!state.currentTask) {
      capture.stop();
    }
    pushSnapshot();
  });

  ipcMain.handle('freefall:live-speak', (_event, speak: unknown) => {
    if (typeof speak !== 'boolean') return;
    state.live = { ...state.live, speak };
    pushSnapshot();
  });

  // Diagnostics & self-test
  ipcMain.handle('freefall:run-self-test', async () => runSelfTest());

  // Local speech model management IPC
  ipcMain.handle('freefall:speech-models-status', async () => {
    const binOverride = settingsStore?.getPublicSettings().freefallBin || undefined;
    const status = await speechModels.status(binOverride);
    cachedSpeechStatus = status;
    pushSnapshot();
    return status;
  });

  ipcMain.handle('freefall:speech-model-install', async (_event, model: unknown) => {
    if (!isAllowedLocalModel(model)) {
      return {
        model: 'parakeet:v3' as LocalSpeechModelId,
        state: 'error' as const,
        progress: 0,
        message: 'Unsupported speech model.'
      };
    }
    const binOverride = settingsStore?.getPublicSettings().freefallBin || undefined;
    const result = await speechModels.install(model, binOverride, (ev) => {
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.webContents.send('freefall:speech-model-progress', ev);
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('freefall:speech-model-progress', ev);
      }
    });
    if (result.state === 'ready') {
      cachedSpeechStatus = await speechModels.status(binOverride).catch(() => cachedSpeechStatus);
      const current = settingsStore?.getPublicSettings();
      if (current && current.stt === model) {
        await startAndConnect();
      } else {
        pushSnapshot();
      }
    }
    return result;
  });

  ipcMain.handle('freefall:speech-model-remove', async (_event, model: unknown) => {
    if (!isAllowedLocalModel(model)) {
      return { ok: false, error: 'Unsupported speech model.' };
    }
    const binOverride = settingsStore?.getPublicSettings().freefallBin || undefined;
    const res = await speechModels.remove(model, binOverride);
    cachedSpeechStatus = await speechModels.status(binOverride).catch(() => cachedSpeechStatus);
    pushSnapshot();
    return res;
  });

  ipcMain.handle('freefall:speech-model-cancel', () => {
    speechModels.cancel();
  });
}

async function maybeAutoSwitchSttOnStartup(): Promise<void> {
  if (!settingsStore) return;
  try {
    const current = settingsStore.getPublicSettings();
    const status = await speechModels.status(current.freefallBin || undefined);
    cachedSpeechStatus = status;
    // Do NOT auto-switch the user's selected STT model; only probe and cache status.
  } catch (err) {
    const msg = sanitizeText(err instanceof Error ? err.message : String(err));
    appendLog(`[startup] Speech model status probe failed: ${msg}`);
  }
}

function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    isQuitting = true;
    clearReconnectTimer();
    clearConfirmTimer();
    clearTranscribing();
    speechModels.cancel();
    capture.stop();
    overlay.destroy();
    clearRendererAudio();
    clearPendingConfirm(true);
    globalShortcut.unregisterAll();
    wsClient.close();
    settingsWindow?.destroy();
    await Promise.all([windowsRunner.stop(), brain.stop()]);
  })();
  return shutdownPromise;
}

process.on('uncaughtException', (err) => {
  const detail = sanitizeText(err instanceof Error ? err.stack || err.message : String(err));
  appendLog(`[main:uncaughtException] ${detail}`);
  setLastError('main', err instanceof Error ? err.message : String(err));
  pushSnapshot();
});

process.on('unhandledRejection', (reason) => {
  const detail = sanitizeText(reason instanceof Error ? reason.stack || reason.message : String(reason));
  appendLog(`[main:unhandledRejection] ${detail}`);
  setLastError('main', reason instanceof Error ? reason.message : String(reason));
  pushSnapshot();
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showWindow();
  });

  app.whenReady().then(async () => {
    settingsStore = new SettingsStore();
    syncLogSecrets();
    registerMediaPermissionHandlers();
    registerIpc();
    createTray();
    createWindow();
    registerShortcuts();
    await maybeAutoSwitchSttOnStartup();
    void startAndConnect();
  });

  app.on('before-quit', (event) => {
    if (isQuitting && !brain.isRunning() && !windowsRunner.isRunning()) {
      clearReconnectTimer();
      globalShortcut.unregisterAll();
      capture.stop();
      wsClient.close();
      return;
    }
    isQuitting = true;
    event.preventDefault();
    void shutdown().finally(() => {
      app.exit(0);
    });
  });

  app.on('window-all-closed', () => {
    // Keep alive in system tray on Windows until explicitly quit.
  });
}
