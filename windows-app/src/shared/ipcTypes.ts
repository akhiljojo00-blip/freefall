export type SessionMode = 'dry-run' | 'guide' | 'background' | 'drive';

export type CaptureScope = 'screen' | 'window';
export type CaptureQuality = 'fast' | 'balanced' | 'sharp';
export type ActionSpeed = 'watch' | 'balanced' | 'fast';
export type LiveProviderId = 'interactions:gemini-live-duplex-1' | 'gemini-live:gemini-live-1';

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

export interface FocusContext {
  windowTitle: string | null;
  controlName: string | null;
  controlType: string | null;
  at: number;
}

export interface OverlayActionEvent {
  kind: 'click' | 'double' | 'right' | 'move' | 'drag' | 'type' | 'key' | 'point' | 'caption' | 'clear';
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  label?: string;
  speed?: ActionSpeed;
}

export interface PublicSettings {
  providerPreset: ProviderPreset;
  providerModel: string;
  stt: string;
  sttLanguage: string;
  liveProvider: LiveProviderId;
  captureScope: CaptureScope;
  captureQuality: CaptureQuality;
  actionSpeed: ActionSpeed;
  showOverlay: boolean;
  customInstructions: string;
  autoFallback: boolean;
  freefallBin: string;
  ollamaBaseUrl: string;
  autoApproveSafeKeys: boolean;
  encryptionAvailable: boolean;
  configuredKeys: Record<ApiKeyName, boolean>;
}

export interface SaveSettingsInput {
  providerPreset: ProviderPreset;
  providerModel: string;
  stt: string;
  sttLanguage?: string;
  liveProvider?: LiveProviderId;
  captureScope?: CaptureScope;
  captureQuality?: CaptureQuality;
  actionSpeed?: ActionSpeed;
  showOverlay?: boolean;
  customInstructions?: string;
  autoFallback?: boolean;
  freefallBin: string;
  ollamaBaseUrl: string;
  autoApproveSafeKeys?: boolean;
  apiKeys?: Partial<Record<ApiKeyName, string>>;
}

export interface SaveSettingsResult extends PublicSettings {
  restartError: string | null;
}

export type ConnectionState =
  | 'off'
  | 'starting-brain'
  | 'connecting'
  | 'reconnecting'
  | 'connected'
  | 'error'
  | 'stopped';

export interface CommandStep {
  cmdId: string;
  line: string;
  status: 'gated' | 'running' | 'ok' | 'error';
  via?: string;
  error?: string;
  at?: number;
}

export interface DiagnosticsInfo {
  brainBinPath: string | null;
  brainBinSource: string | null;
  pythonPath: string | null;
  activeHost: string;
  activePort: number;
  wsState: 'closed' | 'connecting' | 'open' | 'reconnecting';
  provider: string | null;
  decider: string | null;
  stt: string | null;
  sttStatus: SpeechModelInstallState | 'cloud' | 'off';
  platform: string;
  focusContext: FocusContext | null;
}

export interface SelfTestCheck {
  id: 'brain_handshake' | 'screen_capture' | 'mic_permission' | 'windows_runner';
  label: string;
  ok: boolean;
  detail: string;
  durationMs: number;
}

export interface SelfTestResult {
  ok: boolean;
  ranAt: number;
  checks: SelfTestCheck[];
}

export interface ActiveTask {
  taskId: number | string;
  title: string;
  state: 'active' | 'queued' | 'done' | 'stopped';
  notes: string[];
  origin?: 'user' | 'model';
  startedAt: number;
}

export type ConfirmScope = 'once' | 'task';

export interface PendingConfirm {
  confirmId: string;
  cmdId: string | null;
  summary: string;
  countdownS: number;
  receivedAt: number;
  allowForTask?: boolean;
}

export interface AppErrorBanner {
  code: string;
  message: string;
  at: number;
  action?: {
    label: string;
    kind: 'open-models';
  };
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
  transcribingStartedAt: number | null;
  pillMode: boolean;
  alwaysOnTop: boolean;
  demoMode: boolean;
  brainInfo: BrainInfo | null;
  answer: string | null;
  answerAt: number | null;
  currentTask: ActiveTask | null;
  recentTasks: ActiveTask[];
  plannedLines: string[];
  commandSteps: CommandStep[];
  pendingConfirm: PendingConfirm | null;
  live: LiveStatus;
  lastError: AppErrorBanner | null;
  pausedByUser: boolean;
  pauseReason: string | null;
  fallbackNotice: string | null;
  focusContext: FocusContext | null;
  pttNotice: string | null;
  diagnostics: DiagnosticsInfo;
  logsTail: string[];
}

export interface FreefallAPI {
  getSnapshot(): Promise<AppSnapshot>;
  onSnapshot(listener: (snapshot: AppSnapshot) => void): () => void;
  sendText(text: string, options?: { replay?: boolean }): Promise<boolean>;
  stopTask(): Promise<void>;
  setMode(mode: SessionMode): Promise<void>;
  replyConfirm(confirmId: string, approved: boolean, scope?: ConfirmScope): Promise<void>;
  dismissAnswer(): Promise<void>;
  dismissError(): Promise<void>;
  dismissPausedBanner(): Promise<void>;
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
  saveSettings(input: SaveSettingsInput): Promise<SaveSettingsResult>;
  clearApiKey(name: ApiKeyName): Promise<PublicSettings>;
  openSettingsWindow(pane?: string): Promise<void>;
  closeSettingsWindow(): Promise<void>;
  setPillMode(pill: boolean): Promise<void>;
  onOpenSettings(listener: () => void): () => void;
  onOpenSettingsPane(listener: (pane: string) => void): () => void;
  onSettingsUpdated(listener: (settings: PublicSettings) => void): () => void;
  // Diagnostics & self-test
  runSelfTest(): Promise<SelfTestResult>;
  reportRendererError(message: string): Promise<void>;
  // Local speech model management
  getSpeechModelsStatus(): Promise<SpeechModelsStatus>;
  installSpeechModel(model: LocalSpeechModelId): Promise<SpeechModelProgressEvent>;
  removeSpeechModel(model: LocalSpeechModelId): Promise<{ ok: boolean; error?: string }>;
  cancelSpeechModelInstall(): Promise<void>;
  onSpeechModelProgress(listener: (ev: SpeechModelProgressEvent) => void): () => void;
  onOverlayAction(listener: (action: OverlayActionEvent) => void): () => void;
}

declare global {
  interface Window {
    freefall: FreefallAPI;
  }
}
