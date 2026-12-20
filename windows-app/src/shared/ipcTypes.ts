export type SessionMode = 'dry-run' | 'guide' | 'background' | 'drive';

export type ConnectionState =
  | 'off'
  | 'starting-brain'
  | 'connecting'
  | 'connected'
  | 'error'
  | 'stopped';

export interface ActiveTask {
  taskId: number | string;
  title: string;
  state: 'active' | 'queued' | 'done' | 'stopped';
  notes: string[];
  origin?: 'user' | 'model';
  startedAt: number;
}

export interface PendingConfirm {
  confirmId: string;
  cmdId: string | null;
  summary: string;
  countdownS: number;
  receivedAt: number;
}

export interface AppErrorBanner {
  code: string;
  message: string;
  at: number;
}

export interface BrainInfo {
  brain: string;
  provider: string | null;
  decider: string | null;
  stt: string | null;
  voiceLocal: boolean;
  demoMode: boolean;
}

export interface AppSnapshot {
  connection: ConnectionState;
  connectionNote: string | null;
  label: string;
  mode: SessionMode;
  capturing: boolean;
  alwaysOnTop: boolean;
  demoMode: boolean;
  brainInfo: BrainInfo | null;
  answer: string | null;
  answerAt: number | null;
  currentTask: ActiveTask | null;
  recentTasks: ActiveTask[];
  plannedLines: string[];
  pendingConfirm: PendingConfirm | null;
  lastError: AppErrorBanner | null;
  pttNotice: string | null;
  logsTail: string[];
}

export interface FreefallAPI {
  getSnapshot(): Promise<AppSnapshot>;
  onSnapshot(listener: (snapshot: AppSnapshot) => void): () => void;
  sendText(text: string): Promise<void>;
  stopTask(): Promise<void>;
  setMode(mode: SessionMode): Promise<void>;
  replyConfirm(confirmId: string, approved: boolean): Promise<void>;
  dismissAnswer(): Promise<void>;
  dismissError(): Promise<void>;
  copyText(text: string): Promise<void>;
  toggleAlwaysOnTop(): Promise<boolean>;
  reconnect(): Promise<void>;
  setDemoMode(enabled: boolean): Promise<void>;
  minimizeToTray(): Promise<void>;
  quit(): Promise<void>;
}

declare global {
  interface Window {
    freefall: FreefallAPI;
  }
}
