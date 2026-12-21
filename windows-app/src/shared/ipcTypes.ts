export type SessionMode = 'dry-run' | 'guide' | 'background' | 'drive';

export type ProviderPreset = 'fake:demo' | 'gemini' | 'openrouter' | 'ollama';

export type ApiKeyName = 'gemini' | 'openrouter' | 'openai';

export type LocalSpeechModelId =
  | 'parakeet:v3'
  | 'canary:180m-flash'
  | 'whisper:small'
  | 'whisper:turbo';

export type SpeechModelInstallState = 'ready' | 'missing' | 'unknown';

export interface SpeechModelsStatus {
  available: boolean;
  needsRuntime: boolean;
  models: Record<LocalSpeechModelId, SpeechModelInstallState>;
  error: string | null;
}

export interface SpeechModelProgressEvent {
  model: LocalSpeechModelId;
  state: 'progress' | 'ready' | 'error' | 'cancelled';
  progress: number;
  message?: string;
}

export interface PublicSettings {
  providerPreset: ProviderPreset;
  providerModel: string;
  stt: string;
  freefallBin: string;
  ollamaBaseUrl: string;
  encryptionAvailable: boolean;
  configuredKeys: Record<ApiKeyName, boolean>;
}

export interface SaveSettingsInput {
  providerPreset: ProviderPreset;
  providerModel: string;
  stt: string;
  freefallBin: string;
  ollamaBaseUrl: string;
  apiKeys?: Partial<Record<ApiKeyName, string>>;
}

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

export interface LiveTranscriptEntry {
  id: number;
  role: 'user' | 'agent';
  text: string;
  final: boolean;
}

export interface LiveStatus {
  on: boolean;
  provider: string | null;
  fps: number | null;
  audioRate: number;
  error: string | null;
  speak: boolean;
  userSpeaking: boolean;
  agentSpeaking: boolean;
  transcript: LiveTranscriptEntry[];
}

export interface AppSnapshot {
  connection: ConnectionState;
  connectionNote: string | null;
  label: string;
  mode: SessionMode;
  capturing: boolean;
  listening: boolean;
  transcribing: boolean;
  pillMode: boolean;
  alwaysOnTop: boolean;
  demoMode: boolean;
  brainInfo: BrainInfo | null;
  answer: string | null;
  answerAt: number | null;
  currentTask: ActiveTask | null;
  recentTasks: ActiveTask[];
  plannedLines: string[];
  pendingConfirm: PendingConfirm | null;
  live: LiveStatus;
  lastError: AppErrorBanner | null;
  pttNotice: string | null;
  logsTail: string[];
}

export interface FreefallAPI {
  getSnapshot(): Promise<AppSnapshot>;
  onSnapshot(listener: (snapshot: AppSnapshot) => void): () => void;
  sendText(text: string, options?: { replay?: boolean }): Promise<void>;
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
  // Push-to-Talk & Live audio
  setListening(listening: boolean): Promise<void>;
  sendAudioChunk(chunk: ArrayBuffer): void;
  endAudio(): Promise<void>;
  reportAudioError(message: string): Promise<void>;
  onTogglePtt(listener: () => void): () => void;
  onVoiceOut(listener: (pcm16: ArrayBuffer) => void): () => void;
  onClearAudio(listener: () => void): () => void;
  startLive(speak: boolean): Promise<void>;
  stopLive(): Promise<void>;
  setLiveSpeak(speak: boolean): Promise<void>;
  // Settings & navigation
  getSettings(): Promise<PublicSettings>;
  saveSettings(input: SaveSettingsInput): Promise<PublicSettings>;
  clearApiKey(name: ApiKeyName): Promise<PublicSettings>;
  openSettingsWindow(): Promise<void>;
  closeSettingsWindow(): Promise<void>;
  setPillMode(pill: boolean): Promise<void>;
  onOpenSettings(listener: () => void): () => void;
  // Local speech model management
  getSpeechModelsStatus(): Promise<SpeechModelsStatus>;
  installSpeechModel(model: LocalSpeechModelId): Promise<SpeechModelProgressEvent>;
  removeSpeechModel(model: LocalSpeechModelId): Promise<{ ok: boolean; error?: string }>;
  cancelSpeechModelInstall(): Promise<void>;
  onSpeechModelProgress(listener: (ev: SpeechModelProgressEvent) => void): () => void;
}

declare global {
  interface Window {
    freefall: FreefallAPI;
  }
}
