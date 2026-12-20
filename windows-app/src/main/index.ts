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
import type { ActiveTask, AppSnapshot, SessionMode } from '../shared/ipcTypes';
import { BrainManager } from './brainManager';
import type { DisplayInfo } from './protocol';
import { ScreenCaptureService } from './screenCapture';
import { FreefallWsClient } from './wsClient';

const HOST = '127.0.0.1';
const PORT = 8765;
const WS_URL = `ws://${HOST}:${PORT}/v1/session`;

const STOP_SHORTCUT = 'CommandOrControl+Alt+X';
const PTT_SHORTCUT = 'CommandOrControl+Shift+Space';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let confirmTimer: NodeJS.Timeout | null = null;

const brain = new BrainManager();

const state: AppSnapshot = {
  connection: 'off',
  connectionNote: null,
  label: 'Idle',
  mode: 'dry-run',
  capturing: false,
  alwaysOnTop: true,
  // Zero-cost test mode defaults ON for Milestone 1 unless FREEFALL_DEMO=0 is set.
  demoMode: process.env.FREEFALL_DEMO !== '0',
  brainInfo: null,
  answer: null,
  answerAt: null,
  currentTask: null,
  recentTasks: [],
  plannedLines: [],
  pendingConfirm: null,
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
    pushSnapshot();
  },
  onLabel: (data) => {
    state.label = data.label;
    if (data.label === 'Listening' || data.label === 'Paused' || data.label === 'Idle') {
      if (!state.currentTask || state.currentTask.state !== 'active') {
        capture.stop();
      }
    }
    pushSnapshot();
  },
  onSay: (data) => {
    state.answer = data.text;
    state.answerAt = Date.now();
    pushSnapshot();
  },
  onTaskUpdated: (data) => {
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
      // Privacy-first: capture only while a task is actively running.
      capture.start();
    } else {
      if (state.currentTask && state.currentTask.taskId === data.task_id) {
        state.currentTask = null;
      }
      state.recentTasks = [
        updated,
        ...state.recentTasks.filter((t) => t.taskId !== data.task_id)
      ].slice(0, 8);
      capture.stop();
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
    showWindow();
    // Auto-deny on timeout to keep safety fail-closed.
    confirmTimer = setTimeout(() => {
      if (state.pendingConfirm?.confirmId === data.confirm_id) {
        resolveConfirm(data.confirm_id, false);
      }
    }, Math.ceil(countdownS * 1000));
    pushSnapshot();
  },
  onError: (data) => {
    state.lastError = {
      code: data.code,
      message: data.message,
      at: Date.now()
    };
    pushSnapshot();
  },
  onClose: (code, reason) => {
    capture.stop();
    clearPendingConfirm(true);
    state.currentTask = null;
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
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('freefall:snapshot', { ...state });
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

async function startAndConnect(): Promise<void> {
  capture.stop();
  clearPendingConfirm(false);
  wsClient.close();
  state.currentTask = null;
  state.plannedLines = [];
  state.lastError = null;
  state.connection = 'starting-brain';
  state.connectionNote = state.demoMode
    ? 'Starting Freefall brain (fake:demo mode)...'
    : 'Starting Freefall brain...';
  pushSnapshot();

  try {
    const started = await brain.start({
      host: HOST,
      port: PORT,
      demoMode: state.demoMode,
      onLog: (line) => {
        state.logsTail = [...state.logsTail, line].slice(-50);
      },
      onExit: (code) => {
        if (isQuitting) return;
        capture.stop();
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
      displays: getDisplays()
    });
  } catch (err) {
    capture.stop();
    wsClient.close();
    state.connection = 'error';
    state.connectionNote = err instanceof Error ? err.message : String(err);
    pushSnapshot();
  }
}

function stopActiveTask(): void {
  capture.stop();
  clearPendingConfirm(true);
  if (wsClient.isOpen()) {
    wsClient.sendInputNack('escape');
  }
  pushSnapshot();
}

function createTrayIcon(): Electron.NativeImage {
  // Simple 16x16 indigo drop icon encoded as inline SVG data URL.
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
      <rect width="32" height="32" rx="8" fill="#18181b"/>
      <path d="M16 6 C16 6 8 15 8 20 a8 8 0 0 0 16 0 C24 15 16 6 16 6 Z" fill="#6366f1"/>
    </svg>
  `.trim();
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  return nativeImage.createFromDataURL(dataUrl).resize({ width: 16, height: 16 });
}

function updateTrayTooltip(): void {
  if (!tray) return;
  const suffix = state.capturing ? ' (Capturing)' : '';
  tray.setToolTip(`Freefall — ${state.connection}${suffix}`);
}

function createTray(): void {
  tray = new Tray(createTrayIcon());
  const menu = Menu.buildFromTemplate([
    { label: 'Show Freefall', click: () => showWindow() },
    { label: 'Stop Task (Ctrl+Alt+X)', click: () => stopActiveTask() },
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

function createWindow(): void {
  const { workArea } = screen.getPrimaryDisplay();
  const width = 376;
  const height = 560;
  const x = Math.max(workArea.x, workArea.x + workArea.width - width - 20);
  const y = Math.max(workArea.y, workArea.y + workArea.height - height - 20);

  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: 340,
    minHeight: 400,
    x,
    y,
    title: 'Freefall',
    backgroundColor: '#111114',
    alwaysOnTop: state.alwaysOnTop,
    resizable: true,
    show: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  const rendererHtml = path.join(__dirname, '../renderer/index.html');
  void mainWindow.loadFile(rendererHtml);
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
    showWindow();
    state.pttNotice = 'Push-to-talk audio pipeline lands in Milestone 2 (Ctrl+Shift+Space).';
    pushSnapshot();
    setTimeout(() => {
      if (state.pttNotice) {
        state.pttNotice = null;
        pushSnapshot();
      }
    }, 3500);
  });
  if (!pttOk) {
    state.logsTail = [...state.logsTail, `Could not register ${PTT_SHORTCUT}`].slice(-50);
  }
}

function registerIpc(): void {
  ipcMain.handle('freefall:get-snapshot', () => ({ ...state }));

  ipcMain.handle('freefall:send-text', async (_event, text: unknown) => {
    if (typeof text !== 'string' || !text.trim()) return;
    if (!wsClient.isOpen()) {
      state.lastError = {
        code: 'offline',
        message: 'Not connected to the Freefall brain yet.',
        at: Date.now()
      };
      pushSnapshot();
      return;
    }
    state.plannedLines = [];
    state.lastError = null;
    // Start capture immediately when dispatching a task so the brain gets a fresh frame.
    capture.start();
    wsClient.sendText(text.trim());
    pushSnapshot();
  });

  ipcMain.handle('freefall:stop-task', () => {
    stopActiveTask();
  });

  ipcMain.handle('freefall:set-mode', async (_event, mode: unknown) => {
    // Milestone 1 allows dry-run and guide only; drive/background remain locked.
    if (mode !== 'dry-run' && mode !== 'guide') return;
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
    mainWindow?.setAlwaysOnTop(state.alwaysOnTop);
    pushSnapshot();
    return state.alwaysOnTop;
  });

  ipcMain.handle('freefall:reconnect', async () => {
    await startAndConnect();
  });

  ipcMain.handle('freefall:set-demo-mode', async (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean' || enabled === state.demoMode) return;
    state.demoMode = enabled;
    await startAndConnect();
  });

  ipcMain.handle('freefall:minimize-to-tray', () => {
    mainWindow?.hide();
  });

  ipcMain.handle('freefall:quit', () => {
    isQuitting = true;
    app.quit();
  });
}

async function shutdown(): Promise<void> {
  capture.stop();
  clearConfirmTimer();
  globalShortcut.unregisterAll();
  wsClient.close();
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
