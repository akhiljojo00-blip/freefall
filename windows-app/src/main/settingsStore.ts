import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {
  ActionSpeed,
  ApiKeyName,
  CaptureQuality,
  CaptureScope,
  LiveProviderId,
  ProviderPreset,
  PublicSettings,
  SaveSettingsInput
} from '../shared/ipcTypes';

interface StoredConfig {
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
}

interface StoredSecrets {
  [key: string]: string; // base64 encrypted via Electron safeStorage
}

const DEFAULT_CONFIG: StoredConfig = {
  providerPreset: process.env.FREEFALL_DEMO === '0' ? 'gemini' : 'fake:demo',
  providerModel: '',
  stt: 'whisper:small',
  sttLanguage: '',
  liveProvider: 'interactions:gemini-live-duplex-1',
  captureScope: 'screen',
  captureQuality: 'balanced',
  actionSpeed: 'balanced',
  showOverlay: true,
  customInstructions: '',
  autoFallback: true,
  freefallBin: '',
  ollamaBaseUrl: 'http://127.0.0.1:11434/v1',
  autoApproveSafeKeys: false
};

const ALLOWED_CAPTURE_SCOPES: readonly CaptureScope[] = ['screen', 'window'];
const ALLOWED_CAPTURE_QUALITIES: readonly CaptureQuality[] = ['fast', 'balanced', 'sharp'];
const ALLOWED_ACTION_SPEEDS: readonly ActionSpeed[] = ['watch', 'balanced', 'fast'];
const ALLOWED_LIVE_PROVIDERS: readonly LiveProviderId[] = [
  'interactions:gemini-live-duplex-1',
  'gemini-live:gemini-live-1'
];
const STT_LANGUAGE_PATTERN = /^(|[a-z]{2,3}(-[A-Za-z]{2})?)$/;

const KEY_ENV_MAP: Record<ApiKeyName, string> = {
  gemini: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  openai: 'OPENAI_API_KEY'
};

const API_KEY_NAMES: readonly ApiKeyName[] = ['gemini', 'openrouter', 'openai'];

export const DEFAULT_MODELS: Record<ProviderPreset, string> = {
  'fake:demo': 'fake:demo',
  gemini: 'gemini:gemini-3.8-flash',
  openrouter: 'openrouter:openrouter/free',
  ollama: 'ollama:llama3.2-vision'
};

function isLoopbackHost(hostname: string): boolean {
  const name = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!name) return false;
  if (name === 'localhost' || name.endsWith('.localhost')) {
    return true;
  }
  if (name === '::1' || name === '::ffff:127.0.0.1' || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(name)) {
    return true;
  }
  if (net.isIPv4(name)) {
    return name.startsWith('127.');
  }
  return false;
}

function validateOllamaBaseUrl(rawUrl: string): string {
  if (rawUrl.length > 512) {
    throw new Error('Ollama base URL is too long (max 512 characters).');
  }
  if (/[\0\r\n]/.test(rawUrl)) {
    throw new Error('Ollama base URL must not contain control characters.');
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@/.test(rawUrl)) {
    throw new Error('Ollama base URL must not contain credentials.');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error('Invalid Ollama base URL.');
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    throw new Error('Ollama base URL must not contain credentials.');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Ollama base URL must use http:// or https://.');
  }
  if (!parsedUrl.hostname) {
    throw new Error('Invalid Ollama base URL.');
  }
  if (parsedUrl.protocol === 'http:' && !isLoopbackHost(parsedUrl.hostname)) {
    throw new Error(
      'Ollama base URL using http:// must target a loopback host (127.0.0.1, localhost, or ::1). Use https:// for remote hosts.'
    );
  }
  return rawUrl;
}

const KNOWN_PROVIDER_VENDORS = new Set([
  'fake',
  'gemini',
  'google',
  'openrouter',
  'openai',
  'openai-responses',
  'openai-compatible',
  'anthropic',
  'claude',
  'deepseek',
  'vercel',
  'ollama',
  'lmstudio',
  'vllm',
  'chatgpt',
  'codex',
  'structured',
  'jev',
  'typesafe',
  'qwen',
  'qwen-omni'
]);

function normalizeProviderModel(preset: ProviderPreset, rawModel: string): string {
  if (preset === 'fake:demo') {
    return '';
  }
  const trimmed = rawModel.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.length > 256) {
    throw new Error('Model override is too long (max 256 characters).');
  }
  if (/[\0\r\n]/.test(trimmed)) {
    throw new Error('Settings fields must not contain control characters.');
  }
  if (trimmed.startsWith('-')) {
    throw new Error('Provider and STT values must not start with "-".');
  }

  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) {
    return `${preset}:${trimmed}`;
  }
  const vendor = trimmed.slice(0, colonIdx).trim().toLowerCase();
  const modelPart = trimmed.slice(colonIdx + 1).trim();
  if (!vendor || !modelPart) {
    throw new Error('Invalid model identifier format.');
  }
  if (vendor === preset) {
    return `${vendor}:${modelPart}`;
  }
  if (KNOWN_PROVIDER_VENDORS.has(vendor)) {
    throw new Error(`Model "${trimmed}" does not match selected provider "${preset}".`);
  }
  return `${preset}:${trimmed}`;
}

export class SettingsStore {
  private configPath: string;
  private secretsPath: string;
  private config: StoredConfig;
  private secrets: StoredSecrets;

  constructor() {
    const dir = app.getPath('userData');
    this.configPath = path.join(dir, 'settings.json');
    this.secretsPath = path.join(dir, 'secrets.json');
    this.config = this.readJson<StoredConfig>(this.configPath, DEFAULT_CONFIG);
    this.secrets = this.readJson<StoredSecrets>(this.secretsPath, {});
  }

  private readJson<T extends object>(filePath: string, fallback: T): T {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<T>;
      if (parsed && typeof parsed === 'object') {
        return { ...fallback, ...parsed };
      }
    } catch {
      // missing or unreadable -> fallback
    }
    return { ...fallback };
  }

  private writeJson(filePath: string, value: object): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
  }

  private canEncrypt(): boolean {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private decryptStoredKey(name: ApiKeyName): string | null {
    const envVar = KEY_ENV_MAP[name];
    const encoded = this.secrets[envVar];
    if (encoded && this.canEncrypt()) {
      try {
        const decrypted = safeStorage.decryptString(Buffer.from(encoded, 'base64')).trim();
        return decrypted || null;
      } catch {
        return null;
      }
    }
    return null;
  }

  private isKeyConfigured(name: ApiKeyName): boolean {
    const envVar = KEY_ENV_MAP[name];
    return Boolean(this.secrets[envVar]) || Boolean(process.env[envVar]?.trim());
  }

  private decryptKey(name: ApiKeyName): string | null {
    const stored = this.decryptStoredKey(name);
    if (stored) return stored;
    const envVar = KEY_ENV_MAP[name];
    return process.env[envVar]?.trim() || null;
  }

  getAppKeyEnvNames(): string[] {
    const names: string[] = [];
    for (const name of API_KEY_NAMES) {
      if (this.decryptStoredKey(name)) {
        names.push(KEY_ENV_MAP[name]);
      }
    }
    return names;
  }

  getConfiguredSecretValues(): string[] {
    const values: string[] = [];
    for (const name of API_KEY_NAMES) {
      const value = this.decryptKey(name);
      if (value) {
        values.push(value);
      }
    }
    return values;
  }

  getPublicSettings(): PublicSettings {
    return {
      providerPreset: this.config.providerPreset,
      providerModel: this.config.providerModel,
      stt: this.config.stt,
      sttLanguage: this.config.sttLanguage || '',
      liveProvider: ALLOWED_LIVE_PROVIDERS.includes(this.config.liveProvider)
        ? this.config.liveProvider
        : DEFAULT_CONFIG.liveProvider,
      captureScope: ALLOWED_CAPTURE_SCOPES.includes(this.config.captureScope)
        ? this.config.captureScope
        : DEFAULT_CONFIG.captureScope,
      captureQuality: ALLOWED_CAPTURE_QUALITIES.includes(this.config.captureQuality)
        ? this.config.captureQuality
        : DEFAULT_CONFIG.captureQuality,
      actionSpeed: ALLOWED_ACTION_SPEEDS.includes(this.config.actionSpeed)
        ? this.config.actionSpeed
        : DEFAULT_CONFIG.actionSpeed,
      showOverlay: this.config.showOverlay !== false,
      customInstructions: typeof this.config.customInstructions === 'string' ? this.config.customInstructions : '',
      autoFallback: this.config.autoFallback !== false,
      freefallBin: this.config.freefallBin,
      ollamaBaseUrl: this.config.ollamaBaseUrl,
      autoApproveSafeKeys: this.config.autoApproveSafeKeys === true,
      encryptionAvailable: this.canEncrypt(),
      configuredKeys: {
        gemini: this.isKeyConfigured('gemini'),
        openrouter: this.isKeyConfigured('openrouter'),
        openai: this.isKeyConfigured('openai')
      }
    };
  }

  setStt(stt: string): PublicSettings {
    if (typeof stt !== 'string') {
      throw new Error('STT value must be a string.');
    }
    const trimmed = stt.trim();
    if (!trimmed) {
      throw new Error('STT value must not be empty.');
    }
    if (trimmed.length > 128) {
      throw new Error('STT value is too long (max 128 characters).');
    }
    if (trimmed.startsWith('-')) {
      throw new Error('Provider and STT values must not start with "-".');
    }
    if (/[\0\r\n]/.test(trimmed)) {
      throw new Error('Settings fields must not contain control characters.');
    }
    this.config = {
      ...this.config,
      stt: trimmed
    };
    this.writeJson(this.configPath, this.config);
    return this.getPublicSettings();
  }

  saveSettings(input: SaveSettingsInput): PublicSettings {
    if (!input || typeof input !== 'object') {
      throw new Error('Invalid settings payload.');
    }
    const allowedPresets: ProviderPreset[] = ['fake:demo', 'gemini', 'openrouter', 'ollama'];
    if (!allowedPresets.includes(input.providerPreset)) {
      throw new Error(`Unsupported provider preset: ${String(input.providerPreset)}`);
    }
    if (
      typeof input.providerModel !== 'string' ||
      typeof input.stt !== 'string' ||
      typeof input.freefallBin !== 'string' ||
      typeof input.ollamaBaseUrl !== 'string'
    ) {
      throw new Error('Settings fields must be strings.');
    }

    const stt = input.stt.trim() || 'off';
    const freefallBin = input.freefallBin.trim();
    const rawOllamaBaseUrl = input.ollamaBaseUrl.trim() || DEFAULT_CONFIG.ollamaBaseUrl;

    if (stt.length > 128) {
      throw new Error('STT value is too long (max 128 characters).');
    }
    if (freefallBin.length > 1024) {
      throw new Error('FREEFALL_BIN path is too long (max 1024 characters).');
    }
    if (stt.startsWith('-') || freefallBin.startsWith('-')) {
      throw new Error('Settings values must not start with "-".');
    }
    if (/[\0\r\n]/.test(freefallBin) || /[\0\r\n]/.test(stt)) {
      throw new Error('Settings fields must not contain control characters.');
    }

    const providerModel = normalizeProviderModel(input.providerPreset, input.providerModel);
    const ollamaBaseUrl = validateOllamaBaseUrl(rawOllamaBaseUrl);

    const apiKeysToStore: Array<[ApiKeyName, string]> = [];
    if (input.apiKeys && typeof input.apiKeys === 'object') {
      for (const name of API_KEY_NAMES) {
        const val = input.apiKeys[name];
        if (val !== undefined && typeof val !== 'string') {
          throw new Error(`API key for ${name} must be a string.`);
        }
        if (typeof val === 'string') {
          if (/[\0\r\n]/.test(val)) {
            throw new Error(`API key for ${name} must not contain control characters.`);
          }
          const trimmedKey = val.trim();
          if (trimmedKey.length > 1024) {
            throw new Error(`API key for ${name} is too long (max 1024 characters).`);
          }
          if (trimmedKey.length > 0) {
            apiKeysToStore.push([name, trimmedKey]);
          }
        }
      }
    }
    if (apiKeysToStore.length > 0 && !this.canEncrypt()) {
      throw new Error(
        'OS encryption (safeStorage) is unavailable; refusing to store API keys in plaintext.'
      );
    }

    if (
      input.autoApproveSafeKeys !== undefined &&
      typeof input.autoApproveSafeKeys !== 'boolean'
    ) {
      throw new Error('autoApproveSafeKeys must be a boolean.');
    }

    if (input.autoFallback !== undefined && typeof input.autoFallback !== 'boolean') {
      throw new Error('autoFallback must be a boolean.');
    }

    if (input.showOverlay !== undefined && typeof input.showOverlay !== 'boolean') {
      throw new Error('showOverlay must be a boolean.');
    }

    const customInstructions =
      input.customInstructions !== undefined
        ? input.customInstructions
        : this.config.customInstructions || '';
    if (typeof customInstructions !== 'string') {
      throw new Error('customInstructions must be a string.');
    }
    if (customInstructions.includes('\0')) {
      throw new Error('Custom instructions must not contain null characters.');
    }
    if (customInstructions.length > 2000) {
      throw new Error('Custom instructions are too long (max 2000 characters).');
    }

    const sttLanguage =
      input.sttLanguage !== undefined
        ? input.sttLanguage.trim()
        : this.config.sttLanguage || '';
    if (typeof sttLanguage !== 'string' || !STT_LANGUAGE_PATTERN.test(sttLanguage)) {
      throw new Error(`Invalid STT language code: ${String(input.sttLanguage)}`);
    }

    const liveProvider =
      input.liveProvider !== undefined ? input.liveProvider : this.config.liveProvider;
    if (!ALLOWED_LIVE_PROVIDERS.includes(liveProvider)) {
      throw new Error(`Unsupported Live provider: ${String(liveProvider)}`);
    }

    const captureScope =
      input.captureScope !== undefined ? input.captureScope : this.config.captureScope;
    if (!ALLOWED_CAPTURE_SCOPES.includes(captureScope)) {
      throw new Error(`Unsupported capture scope: ${String(captureScope)}`);
    }

    const captureQuality =
      input.captureQuality !== undefined ? input.captureQuality : this.config.captureQuality;
    if (!ALLOWED_CAPTURE_QUALITIES.includes(captureQuality)) {
      throw new Error(`Unsupported capture quality: ${String(captureQuality)}`);
    }

    const actionSpeed =
      input.actionSpeed !== undefined ? input.actionSpeed : this.config.actionSpeed;
    if (!ALLOWED_ACTION_SPEEDS.includes(actionSpeed)) {
      throw new Error(`Unsupported action speed: ${String(actionSpeed)}`);
    }

    const nextConfig: StoredConfig = {
      providerPreset: input.providerPreset,
      providerModel,
      stt,
      sttLanguage,
      liveProvider,
      captureScope,
      captureQuality,
      actionSpeed,
      showOverlay:
        input.showOverlay !== undefined ? input.showOverlay : this.config.showOverlay !== false,
      customInstructions: customInstructions.trim(),
      autoFallback:
        input.autoFallback !== undefined ? input.autoFallback : this.config.autoFallback !== false,
      freefallBin,
      ollamaBaseUrl,
      autoApproveSafeKeys:
        input.autoApproveSafeKeys !== undefined
          ? input.autoApproveSafeKeys
          : this.config.autoApproveSafeKeys === true
    };
    this.config = nextConfig;
    this.writeJson(this.configPath, this.config);

    if (apiKeysToStore.length > 0) {
      for (const [name, keyValue] of apiKeysToStore) {
        const encrypted = safeStorage.encryptString(keyValue).toString('base64');
        this.secrets[KEY_ENV_MAP[name]] = encrypted;
      }
      this.writeJson(this.secretsPath, this.secrets);
    }

    return this.getPublicSettings();
  }

  clearApiKey(name: ApiKeyName): PublicSettings {
    const envVar = KEY_ENV_MAP[name];
    if (envVar in this.secrets) {
      delete this.secrets[envVar];
      this.writeJson(this.secretsPath, this.secrets);
    }
    return this.getPublicSettings();
  }

  getResolvedBrainConfig(): {
    demoMode: boolean;
    provider: string;
    decider: string;
    stt?: string;
    sttLanguage?: string;
    liveProvider: LiveProviderId;
    captureScope: CaptureScope;
    captureQuality: CaptureQuality;
    actionSpeed: ActionSpeed;
    showOverlay: boolean;
    customInstructions: string;
    autoFallback: boolean;
    binOverride?: string;
    extraEnv: Record<string, string>;
  } {
    const preset = this.config.providerPreset;
    const demoMode = preset === 'fake:demo';
    let provider = DEFAULT_MODELS[preset];
    if (!demoMode) {
      try {
        const normalized = normalizeProviderModel(preset, this.config.providerModel);
        if (normalized) {
          provider = normalized;
        }
      } catch {
        provider = DEFAULT_MODELS[preset];
      }
    }
    const decider = 'local';
    const sttRaw = this.config.stt.trim();
    const stt =
      !sttRaw || sttRaw === 'off'
        ? undefined
        : sttRaw === 'hosted'
          ? 'openai:gpt-4o-mini-transcribe'
          : sttRaw;

    const extraEnv: Record<string, string> = {};
    for (const name of API_KEY_NAMES) {
      const value = this.decryptKey(name);
      if (value) {
        extraEnv[KEY_ENV_MAP[name]] = value;
      }
    }
    extraEnv.FREEFALL_APP_KEYS = this.getAppKeyEnvNames().join(',');

    if (preset === 'ollama' && this.config.ollamaBaseUrl.trim()) {
      extraEnv.FREEFALL_OLLAMA_BASE_URL = this.config.ollamaBaseUrl.trim();
    }

    const pub = this.getPublicSettings();
    return {
      demoMode,
      provider,
      decider,
      stt,
      sttLanguage: pub.sttLanguage || undefined,
      liveProvider: pub.liveProvider,
      captureScope: pub.captureScope,
      captureQuality: pub.captureQuality,
      actionSpeed: pub.actionSpeed,
      showOverlay: pub.showOverlay,
      customInstructions: pub.customInstructions,
      autoFallback: pub.autoFallback,
      binOverride: this.config.freefallBin.trim() || undefined,
      extraEnv
    };
  }
}
