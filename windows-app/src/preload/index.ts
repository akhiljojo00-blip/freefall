import { contextBridge, ipcRenderer } from 'electron';
import type {
  ApiKeyName,
  AppSnapshot,
  ConfirmScope,
  FreefallAPI,
  LocalSpeechModelId,
  OverlayActionEvent,
  PublicSettings,
  SaveSettingsInput,
  SessionMode,
  SpeechModelProgressEvent
} from '../shared/ipcTypes';

const api: FreefallAPI = {
  getSnapshot: () => ipcRenderer.invoke('freefall:get-snapshot'),
  onSnapshot: (listener: (snapshot: AppSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: AppSnapshot) => {
      listener(snapshot);
    };
    ipcRenderer.on('freefall:snapshot', handler);
    return () => {
      ipcRenderer.removeListener('freefall:snapshot', handler);
    };
  },
  sendText: (text: string, options?: { replay?: boolean }) =>
    ipcRenderer.invoke('freefall:send-text', text, options),
  stopTask: () => ipcRenderer.invoke('freefall:stop-task'),
  setMode: (mode: SessionMode) => ipcRenderer.invoke('freefall:set-mode', mode),
  replyConfirm: (confirmId: string, approved: boolean, scope?: ConfirmScope) =>
    ipcRenderer.invoke('freefall:reply-confirm', confirmId, approved, scope),
  dismissAnswer: () => ipcRenderer.invoke('freefall:dismiss-answer'),
  dismissError: () => ipcRenderer.invoke('freefall:dismiss-error'),
  dismissPausedBanner: () => ipcRenderer.invoke('freefall:dismiss-paused-banner'),
  copyText: (text: string) => ipcRenderer.invoke('freefall:copy-text', text),
  toggleAlwaysOnTop: () => ipcRenderer.invoke('freefall:toggle-always-on-top'),
  reconnect: () => ipcRenderer.invoke('freefall:reconnect'),
  setDemoMode: (enabled: boolean) => ipcRenderer.invoke('freefall:set-demo-mode', enabled),
  minimizeToTray: () => ipcRenderer.invoke('freefall:minimize-to-tray'),
  quit: () => ipcRenderer.invoke('freefall:quit'),
  setListening: (listening: boolean) => ipcRenderer.invoke('freefall:set-listening', listening),
  sendAudioChunk: (chunk: ArrayBuffer) => ipcRenderer.send('freefall:audio-chunk', chunk),
  endAudio: () => ipcRenderer.invoke('freefall:end-audio'),
  reportAudioError: (message: string) => ipcRenderer.invoke('freefall:report-audio-error', message),
  onTogglePtt: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('freefall:toggle-ptt', handler);
    return () => {
      ipcRenderer.removeListener('freefall:toggle-ptt', handler);
    };
  },
  onVoiceOut: (listener: (pcm16: ArrayBuffer) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, pcm16: ArrayBuffer) => {
      listener(pcm16);
    };
    ipcRenderer.on('freefall:voice-out', handler);
    return () => {
      ipcRenderer.removeListener('freefall:voice-out', handler);
    };
  },
  onClearAudio: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('freefall:clear-audio', handler);
    return () => {
      ipcRenderer.removeListener('freefall:clear-audio', handler);
    };
  },
  startLive: (speak: boolean) => ipcRenderer.invoke('freefall:live-start', speak),
  stopLive: () => ipcRenderer.invoke('freefall:live-stop'),
  setLiveSpeak: (speak: boolean) => ipcRenderer.invoke('freefall:live-speak', speak),
  getSettings: () => ipcRenderer.invoke('freefall:get-settings'),
  saveSettings: (input: SaveSettingsInput) => ipcRenderer.invoke('freefall:save-settings', input),
  clearApiKey: (name: ApiKeyName) => ipcRenderer.invoke('freefall:clear-api-key', name),
  openSettingsWindow: (pane?: string) => ipcRenderer.invoke('freefall:open-settings-window', pane),
  closeSettingsWindow: () => ipcRenderer.invoke('freefall:close-settings-window'),
  setPillMode: (pill: boolean) => ipcRenderer.invoke('freefall:set-pill-mode', pill),
  onOpenSettings: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('freefall:open-settings', handler);
    return () => {
      ipcRenderer.removeListener('freefall:open-settings', handler);
    };
  },
  onOpenSettingsPane: (listener: (pane: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, pane: string) => {
      listener(pane);
    };
    ipcRenderer.on('freefall:open-settings-pane', handler);
    return () => {
      ipcRenderer.removeListener('freefall:open-settings-pane', handler);
    };
  },
  onSettingsUpdated: (listener: (settings: PublicSettings) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, settings: PublicSettings) => {
      listener(settings);
    };
    ipcRenderer.on('freefall:settings-updated', handler);
    return () => {
      ipcRenderer.removeListener('freefall:settings-updated', handler);
    };
  },
  runSelfTest: () => ipcRenderer.invoke('freefall:run-self-test'),
  reportRendererError: (message: string) =>
    ipcRenderer.invoke('freefall:report-renderer-error', message),
  getSpeechModelsStatus: () => ipcRenderer.invoke('freefall:speech-models-status'),
  installSpeechModel: (model: LocalSpeechModelId) =>
    ipcRenderer.invoke('freefall:speech-model-install', model),
  removeSpeechModel: (model: LocalSpeechModelId) =>
    ipcRenderer.invoke('freefall:speech-model-remove', model),
  cancelSpeechModelInstall: () => ipcRenderer.invoke('freefall:speech-model-cancel'),
  onSpeechModelProgress: (listener: (ev: SpeechModelProgressEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, ev: SpeechModelProgressEvent) => {
      listener(ev);
    };
    ipcRenderer.on('freefall:speech-model-progress', handler);
    return () => {
      ipcRenderer.removeListener('freefall:speech-model-progress', handler);
    };
  },
  onOverlayAction: (listener: (action: OverlayActionEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, action: OverlayActionEvent) => {
      listener(action);
    };
    ipcRenderer.on('freefall:overlay-action', handler);
    return () => {
      ipcRenderer.removeListener('freefall:overlay-action', handler);
    };
  }
};

contextBridge.exposeInMainWorld('freefall', api);
