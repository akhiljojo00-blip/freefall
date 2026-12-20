import { contextBridge, ipcRenderer } from 'electron';
import type { AppSnapshot, FreefallAPI, SessionMode } from '../shared/ipcTypes';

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
  sendText: (text: string) => ipcRenderer.invoke('freefall:send-text', text),
  stopTask: () => ipcRenderer.invoke('freefall:stop-task'),
  setMode: (mode: SessionMode) => ipcRenderer.invoke('freefall:set-mode', mode),
  replyConfirm: (confirmId: string, approved: boolean) =>
    ipcRenderer.invoke('freefall:reply-confirm', confirmId, approved),
  dismissAnswer: () => ipcRenderer.invoke('freefall:dismiss-answer'),
  dismissError: () => ipcRenderer.invoke('freefall:dismiss-error'),
  copyText: (text: string) => ipcRenderer.invoke('freefall:copy-text', text),
  toggleAlwaysOnTop: () => ipcRenderer.invoke('freefall:toggle-always-on-top'),
  reconnect: () => ipcRenderer.invoke('freefall:reconnect'),
  setDemoMode: (enabled: boolean) => ipcRenderer.invoke('freefall:set-demo-mode', enabled),
  minimizeToTray: () => ipcRenderer.invoke('freefall:minimize-to-tray'),
  quit: () => ipcRenderer.invoke('freefall:quit')
};

contextBridge.exposeInMainWorld('freefall', api);
