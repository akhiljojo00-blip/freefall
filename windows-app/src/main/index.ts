import {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  Tray
} from 'electron';
import path from 'node:path';
import {
  ActiveTask,
  ApiKeyName,
  AppSnapshot,
  LocalSpeechModelId,
  SaveSettingsInput,
  SessionMode
} from '../shared/ipcTypes';
import { BrainManager } from './brainManager';
import type { DisplayInfo } from './protocol';
import { ScreenCaptureService } from './screenCapture';
import { SettingsStore } from './settingsStore';
import { isAllowedLocalModel, SpeechModelManager } from './speechModelManager';
import { WindowsRunner } from './windowsRunner';
import { FreefallWsClient } from './wsClient';

const HOST = '127.0.0.1';
const PORT = 8765;
const WS_URL = `ws://${HOST}:${PORT}/v1/session`;

const STOP_SHORTCUT = 'CommandOrControl+Alt+X';
const PTT_SHORTCUT = 'CommandOrControl+Shift+Space';

const POPOVER_WIDTH = 380;
const POPOVER_HEIGHT = 600;
const PILL_WIDTH = 176;
const PILL_HEIGHT = 50;
const EDGE_MARGIN = 18;

let mainWindow: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let confirmTimer: NodeJS.Timeout | null = null;
let transcribingTimer: NodeJS.Timeout | null = null;
let transcriptSeq = 0;

// Remember the user's dragged bottom-right anchor offset if moved.
let lastExpandedBounds: { x: number; y: number } | null = null;

const brain = new BrainManager();
const speechModels = new SpeechModelManager();
const windowsRunner = new WindowsRunner();
let settingsStore: SettingsStore | null = null;
let lastFrameSize = { width: 1920, height: 1080 };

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

const state: AppSnapshot = {
  connection: 'off',
  connectionNote: null,
  label: 'Idle',
  mode: 'dry-run',
  capturing: false,
  listening: false,
  transcribing: false,
  pillMode: false,
  alwaysOnTop: true,
  demoMode: process.env.FREEFALL_DEMO !== '0',
  brainInfo: null,
  answer: null,
  answerAt: null,
  currentTask: null,
  recentTasks: [],
  plannedLines: [],
  pendingConfirm: null,
  live: initialLiveStatus(),
  lastError: null,
  pttNotice: null,
  logsTail: []
};

const wsClient = new FreefallWsClient({
  onVerified: (created) => {
    state.connection = 'connected';
    state.connectionNote = null;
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
    pushSnapshot();
  },
  onLabel: (data) => {
    state.label = data.label;
    if (data.label !== 'Listening' && state.transcribing) {
      clearTranscribing();
    }
    if (data.label === 'Listening' || data.label === 'Paused' || data.label === 'Idle') {
      if (!state.live.on && !state.transcribing && (!state.currentTask || state.currentTask.state !== 'active')) {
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
      ? data.notes.map(String)
      : typeof data.notes === 'string' && data.notes.trim()
        ? [data.notes]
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
      state.currentTask = updated;
      capture.start();
    } else {
      if (state.currentTask && state.currentTask.taskId === data.task_id) {
        state.currentTask = null;
      }
      state.recentTasks = [
        updated,
        ...state.recentTasks.filter((t) => t.taskId !== data.task_id)
      ].slice(0, 20);
      if (!state.live.on) {
        capture.stop();
      }
    }
    pushSnapshot();
  },
  onCommands: (data) => {
    const lines = (data.cmds || []).map((c) => c.line);
    if (lines.length > 0) {
      state.plannedLines = [...state.plannedLines, ...lines].slice(-10);
      pushSnapshot();
    }
  },
  onConfirmRequest: (data) => {
    clearConfirmTimer();
    const countdownS = Number.isFinite(data.countdown_s) && data.countdown_s > 0 ? data.countdown_s : 60;
    state.pendingConfirm = {
      confirmId: data.confirm_id,
      cmdId: data.cmd_id ?? null,
      summary: data.summary,
      countdownS,
      receivedAt: Date.now()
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
      error: data.error ?? null,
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
    state.lastError = {
      code: data.code,
      message: data.message,
      at: Date.now()
    };
    pushSnapshot();
  },
  onExecuteCommand: async (cmd, mode) => {
    if (mode !== 'drive' || state.demoMode) {
      return { ok: true, observed: { via: mode === 'guide' ? 'noop' : 'dry-run', planned: [cmd.line] } };
    }
    const primary = screen.getPrimaryDisplay();
    const binOverride = settingsStore?.getPublicSettings().freefallBin || undefined;
    const res = await windowsRunner.execute(
      cmd.line,
      {
        width: lastFrameSize.width,
        height: lastFrameSize.height,
        originX: primary.bounds.x,
        originY: primary.bounds.y,
        scale: primary.scaleFactor,
        display: 1
      },
      binOverride
    );
    if (!res.ok && res.error) {
      state.lastError = { code: 'drive', message: res.error, at: Date.now() };
      pushSnapshot();
    }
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
    if (!isQuitting) {
      state.connection = 'error';
      state.connectionNote = `Disconnected from brain (code=${code}${reason ? `: ${reason}` : ''})`;
      pushSnapshot();
    }
  },
  onLog: (line) => {
    state.logsTail = [...state.logsTail, line].slice(-50);
  }
});

const capture = new ScreenCaptureService({
  getClock: () => wsClient.now(),
  onFrame: (frame) => {
    lastFrameSize = { width: frame.width, height: frame.height };
    wsClient.sendScreenFrame(frame);
  },
  onStateChange: (capturing) => {
    state.capturing = capturing;
    pushSnapshot();
  },
  onError: (message) => {
    state.lastError = { code: 'capture', message, at: Date.now() };
    pushSnapshot();
  }
});

function clearTranscribing(): void {
  if (transcribingTimer) {
    clearTimeout(transcribingTimer);
    transcribingTimer = null;
  }
  state.transcribing = false;
}

function surfaceBrainLog(line: string): void {
  state.logsTail = [...state.logsTail, line].slice(-50);
  const lower = line.toLowerCase();
  const isFailure =
    line.startsWith('[stderr]') &&
    (lower.includes('error') ||
      lower.includes('failed') ||
      lower.includes('push to talk:') ||
      lower.includes('http 4') ||
      lower.includes('http 5') ||
      lower.includes('missingkey'));
  if (isFailure) {
    const cleaned = line.replace(/^\[stderr\]\s*/, '').slice(0, 240);
    // Avoid overwriting a richer protocol error that just arrived.
    if (!state.lastError || Date.now() - state.lastError.at > 500) {
      state.lastError = { code: 'brain', message: cleaned, at: Date.now() };
      pushSnapshot();
    }
  }
}

function clearRendererAudio(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('freefall:clear-audio');
  }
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

function resolveConfirm(confirmId: string, approved: boolean): void {
  if (!state.pendingConfirm || state.pendingConfirm.confirmId !== confirmId) {
    return;
  }
  clearConfirmTimer();
  state.pendingConfirm = null;
  wsClient.sendConfirmReply(confirmId, approved);
  pushSnapshot();
}

function pushSnapshot(): void {
  state.logsTail = brain.getLogsTail(40);
  const payload = { ...state };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('freefall:snapshot', payload);
  }
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send('freefall:snapshot', payload);
  }
  updateTrayTooltip();
}

function getDisplays(): DisplayInfo[] {
  const primary = screen.getPrimaryDisplay();
  return [
    {
      id: 1,
      width_pt: primary.size.width,
      height_pt: primary.size.height,
      scale: primary.scaleFactor,
      origin: [primary.bounds.x, primary.bounds.y]
    }
  ];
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

async function startAndConnect(): Promise<void> {
  capture.stop();
  clearRendererAudio();
  clearPendingConfirm(false);
  wsClient.close();
  state.currentTask = null;
  state.plannedLines = [];
  state.listening = false;
  state.live = { ...initialLiveStatus(), speak: state.live.speak };
  state.lastError = null;

  const resolvedCfg = settingsStore
    ? settingsStore.getResolvedBrainConfig()
    : {
        demoMode: state.demoMode,
        provider: state.demoMode ? 'fake:demo' : 'gemini:gemini-2.5-flash',
        decider: 'local',
        stt: undefined,
        binOverride: undefined,
        extraEnv: {}
      };
  state.demoMode = resolvedCfg.demoMode;
  if (state.demoMode && state.mode === 'drive') {
    state.mode = 'dry-run';
  }
  windowsRunner.resetAbort();
  state.connection = 'starting-brain';
  state.connectionNote = resolvedCfg.demoMode
    ? 'Starting Freefall brain (fake:demo mode)...'
    : `Starting Freefall brain (${resolvedCfg.provider})...`;
  pushSnapshot();

  try {
    const started = await brain.start({
      host: HOST,
      port: PORT,
      demoMode: resolvedCfg.demoMode,
      provider: resolvedCfg.provider,
      decider: resolvedCfg.decider,
      stt: resolvedCfg.stt,
      binOverride: resolvedCfg.binOverride,
      extraEnv: resolvedCfg.extraEnv,
      onLog: (line) => {
        surfaceBrainLog(line);
      },
      onExit: (code) => {
        if (isQuitting) return;
        capture.stop();
        clearRendererAudio();
        wsClient.close();
        state.connection = 'error';
        state.connectionNote = `Brain exited unexpectedly (code=${code ?? 'unknown'})`;
        pushSnapshot();
      }
    });

    state.connection = 'connecting';
    state.connectionNote = 'Verifying brain session...';
    pushSnapshot();

    await wsClient.connect({
      url: WS_URL,
      ownerToken: started.ownerToken,
      mode: state.mode,
      allowDrive: !state.demoMode,
      displays: getDisplays()
    });
  } catch (err) {
    capture.stop();
    clearRendererAudio();
    wsClient.close();
    state.connection = 'error';
    state.connectionNote = err instanceof Error ? err.message : String(err);
    pushSnapshot();
  }
}

function stopActiveTask(): void {
  windowsRunner.abort();
  clearTranscribing();
  capture.stop();
  clearRendererAudio();
  clearPendingConfirm(true);
  state.listening = false;
  if (wsClient.isOpen()) {
    wsClient.sendInputNack('escape');
    if (state.live.on) {
      wsClient.sendLiveStop();
    }
  }
  state.live = {
    ...state.live,
    on: false,
    userSpeaking: false,
    agentSpeaking: false
  };
  pushSnapshot();
}

function createTrayIcon(): Electron.NativeImage {
  // Authentic Freefall DropMark in Canopy coral-orange (#FF7246)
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

function openSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 720,
    height: 520,
    title: 'Freefall Settings',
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
  void settingsWindow.loadFile(rendererHtml, { query: { view: 'settings' } });
}

function registerShortcuts(): void {
  // Never register bare Escape or Alt+Space.
  const stopOk = globalShortcut.register(STOP_SHORTCUT, () => {
    stopActiveTask();
  });
  if (!stopOk) {
    state.logsTail = [...state.logsTail, `Could not register ${STOP_SHORTCUT}`].slice(-50);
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
    state.logsTail = [...state.logsTail, `Could not register ${PTT_SHORTCUT}`].slice(-50);
  }
}

function registerIpc(): void {
  ipcMain.handle('freefall:get-snapshot', () => ({ ...state }));

  ipcMain.handle('freefall:send-text', async (_event, text: unknown, options: unknown) => {
    if (typeof text !== 'string' || !text.trim() || text.length > 8000) return;
    if (!wsClient.isOpen()) {
      state.lastError = {
        code: 'offline',
        message: 'Not connected to the Freefall brain yet.',
        at: Date.now()
      };
      pushSnapshot();
      return;
    }
    const replay =
      typeof options === 'object' &&
      options !== null &&
      (options as { replay?: unknown }).replay === true;
    state.plannedLines = [];
    state.lastError = null;
    capture.start();
    wsClient.sendText(text.trim(), replay ? { replay: true } : undefined);
    pushSnapshot();
  });

  ipcMain.handle('freefall:stop-task', () => {
    stopActiveTask();
  });

  ipcMain.handle('freefall:set-mode', async (_event, mode: unknown) => {
    if (mode !== 'dry-run' && mode !== 'guide' && mode !== 'drive') return;
    if (mode === 'drive' && state.demoMode) return;
    const nextMode: SessionMode = mode;
    if (nextMode === state.mode) return;
    state.mode = nextMode;
    await startAndConnect();
  });

  ipcMain.handle('freefall:reply-confirm', (_event, confirmId: unknown, approved: unknown) => {
    if (typeof confirmId !== 'string' || typeof approved !== 'boolean') return;
    resolveConfirm(confirmId, approved);
  });

  ipcMain.handle('freefall:dismiss-answer', () => {
    state.answer = null;
    state.answerAt = null;
    pushSnapshot();
  });

  ipcMain.handle('freefall:dismiss-error', () => {
    state.lastError = null;
    pushSnapshot();
  });

  ipcMain.handle('freefall:copy-text', (_event, text: unknown) => {
    if (typeof text === 'string') {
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
    if (settingsStore) {
      const current = settingsStore.getPublicSettings();
      settingsStore.saveSettings({
        providerPreset: enabled ? 'fake:demo' : 'gemini',
        providerModel: enabled ? '' : current.providerModel,
        stt: current.stt,
        freefallBin: current.freefallBin,
        ollamaBaseUrl: current.ollamaBaseUrl
      });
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

  ipcMain.handle('freefall:save-settings', async (_event, input: unknown) => {
    if (!settingsStore) {
      settingsStore = new SettingsStore();
    }
    const updated = settingsStore.saveSettings(input as SaveSettingsInput);
    await startAndConnect();
    return updated;
  });

  ipcMain.handle('freefall:clear-api-key', (_event, name: unknown) => {
    if (!settingsStore) {
      settingsStore = new SettingsStore();
    }
    if (name !== 'gemini' && name !== 'openrouter' && name !== 'openai') {
      return settingsStore.getPublicSettings();
    }
    return settingsStore.clearApiKey(name as ApiKeyName);
  });

  ipcMain.handle('freefall:open-settings-window', () => {
    openSettingsWindow();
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
      clearTranscribing();
      state.transcribing = true;
      // Pre-warm screen capture so a fresh frame is ready when local STT finishes.
      capture.start();
      transcribingTimer = setTimeout(() => {
        if (state.transcribing) {
          clearTranscribing();
          if (!state.currentTask && !state.live.on) {
            capture.stop();
          }
          state.lastError = {
            code: 'audio_timeout',
            message: 'Speech transcription timed out. Try typing or switching to a faster STT model.',
            at: Date.now()
          };
          pushSnapshot();
        }
      }, 45_000);
      wsClient.sendAudioEnd();
    }
    pushSnapshot();
  });

  ipcMain.handle('freefall:report-audio-error', (_event, message: unknown) => {
    if (typeof message !== 'string' || !message.trim()) return;
    state.listening = false;
    state.lastError = {
      code: 'mic',
      message: message.trim(),
      at: Date.now()
    };
    pushSnapshot();
  });

  ipcMain.handle('freefall:live-start', (_event, speak: unknown) => {
    if (!wsClient.isOpen()) {
      state.lastError = {
        code: 'offline',
        message: 'Connect to the brain before starting Live mode.',
        at: Date.now()
      };
      pushSnapshot();
      return;
    }
    const wantSpeak = speak === true;
    state.live = {
      ...state.live,
      error: null,
      speak: wantSpeak,
      transcript: []
    };
    wsClient.sendLiveStart({ speak: wantSpeak });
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

  // Local speech model management IPC
  ipcMain.handle('freefall:speech-models-status', async () => {
    const binOverride = settingsStore?.getPublicSettings().freefallBin || undefined;
    return speechModels.status(binOverride);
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
      const current = settingsStore?.getPublicSettings();
      if (current && current.stt === model) {
        await startAndConnect();
      }
    }
    return result;
  });

  ipcMain.handle('freefall:speech-model-remove', async (_event, model: unknown) => {
    if (!isAllowedLocalModel(model)) {
      return { ok: false, error: 'Unsupported speech model.' };
    }
    const binOverride = settingsStore?.getPublicSettings().freefallBin || undefined;
    return speechModels.remove(model, binOverride);
  });

  ipcMain.handle('freefall:speech-model-cancel', () => {
    speechModels.cancel();
  });
}

async function shutdown(): Promise<void> {
  speechModels.cancel();
  windowsRunner.stop();
  capture.stop();
  clearRendererAudio();
  clearPendingConfirm(true);
  globalShortcut.unregisterAll();
  wsClient.close();
  settingsWindow?.destroy();
  await brain.stop();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showWindow();
  });

  app.whenReady().then(() => {
    settingsStore = new SettingsStore();
    registerIpc();
    createTray();
    createWindow();
    registerShortcuts();
    void startAndConnect();
  });

  app.on('before-quit', (event) => {
    if (isQuitting && !brain.isRunning()) {
      globalShortcut.unregisterAll();
      capture.stop();
      wsClient.close();
      return;
    }
    if (!isQuitting) {
      isQuitting = true;
    }
    event.preventDefault();
    void shutdown().finally(() => {
      app.exit(0);
    });
  });

  app.on('window-all-closed', () => {
    // Keep alive in system tray on Windows until explicitly quit.
  });
}
