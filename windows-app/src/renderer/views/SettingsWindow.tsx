import { FormEvent, useEffect, useState } from 'react';
import type { ApiKeyName, ProviderPreset, PublicSettings } from '../../shared/ipcTypes';

interface SettingsWindowProps {
  onClose: () => void;
}

const PRESET_LABELS: Record<ProviderPreset, string> = {
  'fake:demo': 'Demo (fake:demo — offline, free)',
  gemini: 'Google Gemini',
  openrouter: 'OpenRouter',
  ollama: 'Local Ollama'
};

const MODEL_PLACEHOLDERS: Record<ProviderPreset, string> = {
  'fake:demo': 'fake:demo',
  gemini: 'gemini:gemini-2.5-flash',
  openrouter: 'openrouter:openai/gpt-4o-mini',
  ollama: 'ollama:llama3.2-vision'
};

export function SettingsWindow({ onClose }: SettingsWindowProps) {
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [providerPreset, setProviderPreset] = useState<ProviderPreset>('fake:demo');
  const [providerModel, setProviderModel] = useState('');
  const [stt, setStt] = useState('parakeet:v3');
  const [freefallBin, setFreefallBin] = useState('');
  const [ollamaBaseUrl, setOllamaBaseUrl] = useState('http://127.0.0.1:11434/v1');
  const [geminiKey, setGeminiKey] = useState('');
  const [openrouterKey, setOpenrouterKey] = useState('');
  const [openaiKey, setOpenaiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void window.freefall.getSettings().then((loaded) => {
      setSettings(loaded);
      setProviderPreset(loaded.providerPreset);
      setProviderModel(loaded.providerModel);
      setStt(loaded.stt);
      setFreefallBin(loaded.freefallBin);
      setOllamaBaseUrl(loaded.ollamaBaseUrl);
    });
  }, []);

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setNotice(null);
    try {
      const updated = await window.freefall.saveSettings({
        providerPreset,
        providerModel,
        stt,
        freefallBin,
        ollamaBaseUrl,
        apiKeys: {
          ...(geminiKey.trim() ? { gemini: geminiKey.trim() } : {}),
          ...(openrouterKey.trim() ? { openrouter: openrouterKey.trim() } : {}),
          ...(openaiKey.trim() ? { openai: openaiKey.trim() } : {})
        }
      });
      setSettings(updated);
      setGeminiKey('');
      setOpenrouterKey('');
      setOpenaiKey('');
      setNotice('Saved and restarting brain...');
      onClose();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async (name: ApiKeyName) => {
    const updated = await window.freefall.clearApiKey(name);
    setSettings(updated);
  };

  if (!settings) {
    return (
      <div className="card">
        <div className="card-text">Loading settings...</div>
      </div>
    );
  }

  return (
    <form className="settings-panel" onSubmit={(e) => void handleSave(e)}>
      <div className="card-header">
        <span className="card-label">Settings</span>
        <button type="button" className="link-btn" onClick={onClose}>
          Back
        </button>
      </div>

      {notice && <div className="banner info">{notice}</div>}

      <label className="field">
        <span className="field-label">Brain provider</span>
        <select
          className="field-input"
          value={providerPreset}
          onChange={(e) => setProviderPreset(e.target.value as ProviderPreset)}
        >
          {(['fake:demo', 'gemini', 'openrouter', 'ollama'] as ProviderPreset[]).map((preset) => (
            <option key={preset} value={preset}>
              {PRESET_LABELS[preset]}
            </option>
          ))}
        </select>
      </label>

      {providerPreset !== 'fake:demo' && (
        <label className="field">
          <span className="field-label">Model override (optional)</span>
          <input
            className="field-input"
            type="text"
            value={providerModel}
            onChange={(e) => setProviderModel(e.target.value)}
            placeholder={MODEL_PLACEHOLDERS[providerPreset]}
          />
        </label>
      )}

      {providerPreset === 'ollama' && (
        <label className="field">
          <span className="field-label">Ollama base URL</span>
          <input
            className="field-input"
            type="text"
            value={ollamaBaseUrl}
            onChange={(e) => setOllamaBaseUrl(e.target.value)}
            placeholder="http://127.0.0.1:11434/v1"
          />
        </label>
      )}

      <label className="field">
        <span className="field-label">Speech-to-text (STT)</span>
        <select className="field-input" value={stt} onChange={(e) => setStt(e.target.value)}>
          <option value="parakeet:v3">parakeet:v3 (on-device)</option>
          <option value="whisper-local">whisper-local (on-device)</option>
          <option value="openai:gpt-4o-mini-transcribe">openai:gpt-4o-mini-transcribe (hosted)</option>
          <option value="off">Off</option>
        </select>
      </label>

      <label className="field">
        <span className="field-label">Custom FREEFALL_BIN path (optional)</span>
        <input
          className="field-input"
          type="text"
          value={freefallBin}
          onChange={(e) => setFreefallBin(e.target.value)}
          placeholder="Auto-detect from PATH / %APPDATA%\Python"
        />
      </label>

      <div className="settings-divider" />

      <div className="field-label">
        API Keys ({settings.encryptionAvailable ? 'encrypted via OS safeStorage' : 'OS encryption unavailable'})
      </div>

      <KeyInputRow
        label="Gemini API Key"
        configured={settings.configuredKeys.gemini}
        value={geminiKey}
        onChange={setGeminiKey}
        onClear={() => void handleClearKey('gemini')}
        disabled={!settings.encryptionAvailable}
      />
      <KeyInputRow
        label="OpenRouter API Key"
        configured={settings.configuredKeys.openrouter}
        value={openrouterKey}
        onChange={setOpenrouterKey}
        onClear={() => void handleClearKey('openrouter')}
        disabled={!settings.encryptionAvailable}
      />
      <KeyInputRow
        label="OpenAI API Key (for hosted STT)"
        configured={settings.configuredKeys.openai}
        value={openaiKey}
        onChange={setOpenaiKey}
        onClear={() => void handleClearKey('openai')}
        disabled={!settings.encryptionAvailable}
      />

      <div className="card-actions" style={{ justifyContent: 'flex-end', marginTop: 6 }}>
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="btn primary" disabled={saving}>
          {saving ? 'Restarting...' : 'Save & Restart Brain'}
        </button>
      </div>
    </form>
  );
}

interface KeyInputRowProps {
  label: string;
  configured: boolean;
  value: string;
  disabled: boolean;
  onChange: (val: string) => void;
  onClear: () => void;
}

function KeyInputRow({ label, configured, value, disabled, onChange, onClear }: KeyInputRowProps) {
  return (
    <div className="field">
      <div className="card-header">
        <span className="field-label">{label}</span>
        {configured && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="badge done">Configured</span>
            <button type="button" className="link-btn" onClick={onClear}>
              Clear
            </button>
          </div>
        )}
      </div>
      <input
        className="field-input"
        type="password"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={configured ? 'Stored securely (enter new key to replace)' : 'Not configured'}
        autoComplete="off"
      />
    </div>
  );
}
