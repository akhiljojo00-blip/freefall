import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ApiKeyName,
  ProviderPreset,
  PublicSettings,
  SaveSettingsInput
} from '../shared/ipcTypes';

interface StoredConfig {
  providerPreset: ProviderPreset;
  providerModel: string;
  stt: string;
  freefallBin: string;
  ollamaBaseUrl: string;
}

interface StoredSecrets {
  [key: string]: string; // base64 encrypted via Electron safeStorage
}

const DEFAULT_CONFIG: StoredConfig = {
  providerPreset: process.env.FREEFALL_DEMO === '0' ? 'gemini' : 'fake:demo',
  providerModel: '',
  stt: 'parakeet:v3',
  freefallBin: '',
  ollamaBaseUrl: 'http://127.0.0.1:11434/v1'
};

const KEY_ENV_MAP: Record<ApiKeyName, string> = {
  gemini: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  openai: 'OPENAI_API_KEY'
};

export const DEFAULT_MODELS: Record<ProviderPreset, string> = {
  'fake:demo': 'fake:demo',
  gemini: 'gemini:gemini-2.5-flash',
  openrouter: 'openrouter:openai/gpt-4o-mini',
  ollama: 'ollama:llama3.2-vision'
};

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

  private isKeyConfigured(name: ApiKeyName): boolean {
    const envVar = KEY_ENV_MAP[name];
    return Boolean(this.secrets[envVar]) || Boolean(process.env[envVar]?.trim());
  }

  private decryptKey(name: ApiKeyName): string | null {
    const envVar = KEY_ENV_MAP[name];
    const encoded = this.secrets[envVar];
    if (encoded && this.canEncrypt()) {
      try {
        return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
      } catch {
        return null;
      }
    }
    return process.env[envVar]?.trim() || null;
  }

  getPublicSettings(): PublicSettings {
    return {
      providerPreset: this.config.providerPreset,
      providerModel: this.config.providerModel,
      stt: this.config.stt,
      freefallBin: this.config.freefallBin,
      ollamaBaseUrl: this.config.ollamaBaseUrl,
      encryptionAvailable: this.canEncrypt(),
      configuredKeys: {
        gemini: this.isKeyConfigured('gemini'),
        openrouter: this.isKeyConfigured('openrouter'),
        openai: this.isKeyConfigured('openai')
      }
    };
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
    const providerModel = input.providerModel.trim();
    const stt = input.stt.trim() || 'off';
    const freefallBin = input.freefallBin.trim();
    const ollamaBaseUrl = input.ollamaBaseUrl.trim() || DEFAULT_CONFIG.ollamaBaseUrl;

    if (providerModel.startsWith('-') || stt.startsWith('-')) {
      throw new Error('Provider and STT values must not start with "-".');
    }
    if (/[\0\r\n]/.test(freefallBin) || /[\0\r\n]/.test(providerModel) || /[\0\r\n]/.test(stt)) {
      throw new Error('Settings fields must not contain control characters.');
    }
    try {
      const parsedUrl = new URL(ollamaBaseUrl);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Ollama base URL must use http:// or https://.');
      }
    } catch {
      throw new Error('Invalid Ollama base URL.');
    }

    const apiKeysToStore: Array<[ApiKeyName, string]> = [];
    if (input.apiKeys && typeof input.apiKeys === 'object') {
      for (const name of ['gemini', 'openrouter', 'openai'] as ApiKeyName[]) {
        const val = input.apiKeys[name];
        if (val !== undefined && typeof val !== 'string') {
          throw new Error(`API key for ${name} must be a string.`);
        }
        if (typeof val === 'string' && val.trim().length > 0) {
          apiKeysToStore.push([name, val.trim()]);
        }
      }
    }
    if (apiKeysToStore.length > 0 && !this.canEncrypt()) {
      throw new Error('OS encryption (safeStorage) is unavailable; refusing to store API keys in plaintext.');
    }

    const nextConfig: StoredConfig = {
      providerPreset: input.providerPreset,
      providerModel,
      stt,
      freefallBin,
      ollamaBaseUrl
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
    binOverride?: string;
    extraEnv: Record<string, string>;
  } {
    const preset = this.config.providerPreset;
    const demoMode = preset === 'fake:demo';
    const provider = this.config.providerModel.trim() || DEFAULT_MODELS[preset];
    const decider = 'local';
    const sttRaw = this.config.stt.trim();
    const stt =
      !sttRaw || sttRaw === 'off'
        ? undefined
        : sttRaw === 'hosted'
          ? 'openai:gpt-4o-mini-transcribe'
          : sttRaw;

    const extraEnv: Record<string, string> = {};
    for (const name of ['gemini', 'openrouter', 'openai'] as ApiKeyName[]) {
      const value = this.decryptKey(name);
      if (value) {
        extraEnv[KEY_ENV_MAP[name]] = value;
      }
    }
    if (preset === 'ollama' && this.config.ollamaBaseUrl.trim()) {
      extraEnv.FREEFALL_OLLAMA_BASE_URL = this.config.ollamaBaseUrl.trim();
    }

    return {
      demoMode,
      provider,
      decider,
      stt,
      binOverride: this.config.freefallBin.trim() || undefined,
      extraEnv
    };
  }
}
