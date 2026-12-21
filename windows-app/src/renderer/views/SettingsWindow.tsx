import { FormEvent, useCallback, useEffect, useState } from 'react';
import type {
  ApiKeyName,
  AppSnapshot,
  LocalSpeechModelId,
  ProviderPreset,
  PublicSettings,
  SpeechModelProgressEvent,
  SpeechModelsStatus
} from '../../shared/ipcTypes';
import { DropMark } from '../components/DropMark';

const LOCAL_STT_MODELS: LocalSpeechModelId[] = [
  'whisper:small',
  'whisper:turbo',
  'parakeet:v3',
  'canary:180m-flash'
];

function isLocalModelId(value: string): value is LocalSpeechModelId {
  return (LOCAL_STT_MODELS as string[]).includes(value);
}

type PaneId = 'general' | 'models' | 'voice' | 'safety' | 'shortcuts' | 'about';

const PANES: Array<{ id: PaneId; label: string; bg: string; glyph: string }> = [
  { id: 'general', label: 'General', bg: '#6d7380', glyph: '⚙' },
  { id: 'models', label: 'Models & Keys', bg: '#5E9BFF', glyph: '◆' },
  { id: 'voice', label: 'Voice & Live', bg: '#FF7246', glyph: '●' },
  { id: 'safety', label: 'Safety', bg: '#F2A600', glyph: '!' },
  { id: 'shortcuts', label: 'Shortcuts', bg: '#71717a', glyph: '⌘' },
  { id: 'about', label: 'About', bg: '#38C98B', glyph: 'i' }
];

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

interface SettingsWindowProps {
  onClose: () => void;
}

export function SettingsWindow({ onClose }: SettingsWindowProps) {
  const [pane, setPane] = useState<PaneId>('general');
  const [snap, setSnap] = useState<AppSnapshot | null>(null);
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
  const [notice, setNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [speechStatus, setSpeechStatus] = useState<SpeechModelsStatus | null>(null);
  const [installProgress, setInstallProgress] = useState<SpeechModelProgressEvent | null>(null);
  const [modelBusy, setModelBusy] = useState(false);

  const refreshSpeechStatus = useCallback(async () => {
    const status = await window.freefall.getSpeechModelsStatus();
    setSpeechStatus(status);
  }, []);

  useEffect(() => {
    void window.freefall.getSnapshot().then(setSnap);
    const unsub = window.freefall.onSnapshot(setSnap);
    const unsubProg = window.freefall.onSpeechModelProgress((ev) => {
      setInstallProgress(ev);
      if (ev.state === 'ready' || ev.state === 'error' || ev.state === 'cancelled') {
        setModelBusy(false);
        void refreshSpeechStatus();
        if (ev.state === 'ready') {
          setNotice({ text: `Speech model ${ev.model} is ready.` });
        } else if (ev.state === 'error') {
          setNotice({ text: ev.message || `Failed to install ${ev.model}.`, isError: true });
        }
      }
    });
    void window.freefall.getSettings().then((loaded) => {
      setSettings(loaded);
      setProviderPreset(loaded.providerPreset);
      setProviderModel(loaded.providerModel);
      setStt(loaded.stt);
      setFreefallBin(loaded.freefallBin);
      setOllamaBaseUrl(loaded.ollamaBaseUrl);
    });
    void refreshSpeechStatus();
    return () => {
      unsub();
      unsubProg();
    };
  }, [refreshSpeechStatus]);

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
      setNotice({ text: 'Settings saved and brain restarted.' });
    } catch (err) {
      setNotice({
        text: err instanceof Error ? err.message : String(err),
        isError: true
      });
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async (name: ApiKeyName) => {
    const updated = await window.freefall.clearApiKey(name);
    setSettings(updated);
    setNotice({ text: `Cleared stored ${name} key.` });
  };

  const activeTitle = PANES.find((p) => p.id === pane)?.label ?? 'Settings';

  return (
    <form className="settings-shell" onSubmit={(e) => void handleSave(e)}>
      <div className="settings-titlebar drag-region">
        <div className="brand-group">
          <DropMark size={16} />
          <span className="brand-name">Freefall Settings</span>
        </div>
        <button
          type="button"
          className="icon-btn close no-drag"
          onClick={onClose}
          title="Close settings"
          aria-label="Close settings"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div className="settings-layout">
        <aside className="settings-sidebar" aria-label="Settings sections">
          {PANES.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-item${pane === item.id ? ' active' : ''}`}
              onClick={() => setPane(item.id)}
            >
              <span className="nav-badge" style={{ background: item.bg }} aria-hidden="true">
                {item.glyph}
              </span>
              <span>{item.label}</span>
            </button>
          ))}
        </aside>

        <main className="settings-content">
          <h1 className="settings-heading">{activeTitle}</h1>

          {notice && (
            <div className={`banner${notice.isError ? ' error' : ''}`}>
              <span>{notice.text}</span>
              <button type="button" className="link-btn" onClick={() => setNotice(null)}>
                Dismiss
              </button>
            </div>
          )}

          {!settings ? (
            <div className="group-card">
              <span className="field-help">Loading settings…</span>
            </div>
          ) : (
            <>
              {pane === 'general' && (
                <>
                  <div className="group-card">
                    <span className="group-title">Window & session</span>
                    <div className="settings-row">
                      <div>
                        <div className="field-label">Always on top</div>
                        <div className="field-help">Keep the floating companion visible above other windows.</div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={Boolean(snap?.alwaysOnTop)}
                        className={`canopy-switch${snap?.alwaysOnTop ? ' on' : ''}`}
                        onClick={() => void window.freefall.toggleAlwaysOnTop()}
                      >
                        <span className="canopy-thumb" />
                      </button>
                    </div>
                    <div className="settings-row">
                      <div>
                        <div className="field-label">Connection</div>
                        <div className="field-help">
                          {snap?.connection === 'connected'
                            ? `Connected to ${snap.brainInfo?.brain ?? 'local brain'}`
                            : snap?.connectionNote || 'Offline'}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => void window.freefall.reconnect()}
                      >
                        Reconnect
                      </button>
                    </div>
                  </div>

                  <div className="group-card">
                    <span className="group-title">Brain binary</span>
                    <label className="field">
                      <span className="field-label">Custom FREEFALL_BIN path</span>
                      <input
                        className="field-input mono"
                        type="text"
                        value={freefallBin}
                        onChange={(e) => setFreefallBin(e.target.value)}
                        placeholder="Auto-detect from PATH or %APPDATA%\Python"
                      />
                      <span className="field-help">
                        Leave blank to automatically discover freefall.exe on PATH or user site-packages.
                      </span>
                    </label>
                  </div>
                </>
              )}

              {pane === 'models' && (
                <>
                  <div className="group-card">
                    <span className="group-title">Planner model</span>
                    <label className="field">
                      <span className="field-label">Provider</span>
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
                        <span className="field-label">Model override</span>
                        <input
                          className="field-input mono"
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
                          className="field-input mono"
                          type="text"
                          value={ollamaBaseUrl}
                          onChange={(e) => setOllamaBaseUrl(e.target.value)}
                          placeholder="http://127.0.0.1:11434/v1"
                        />
                      </label>
                    )}
                  </div>

                  <div className="group-card">
                    <span className="group-title">
                      API keys ({settings.encryptionAvailable ? 'encrypted with OS safeStorage' : 'encryption unavailable'})
                    </span>
                    <KeyRow
                      label="Gemini API key"
                      configured={settings.configuredKeys.gemini}
                      value={geminiKey}
                      disabled={!settings.encryptionAvailable}
                      onChange={setGeminiKey}
                      onClear={() => void handleClearKey('gemini')}
                    />
                    <KeyRow
                      label="OpenRouter API key"
                      configured={settings.configuredKeys.openrouter}
                      value={openrouterKey}
                      disabled={!settings.encryptionAvailable}
                      onChange={setOpenrouterKey}
                      onClear={() => void handleClearKey('openrouter')}
                    />
                    <KeyRow
                      label="OpenAI API key (hosted speech-to-text)"
                      configured={settings.configuredKeys.openai}
                      value={openaiKey}
                      disabled={!settings.encryptionAvailable}
                      onChange={setOpenaiKey}
                      onClear={() => void handleClearKey('openai')}
                    />
                  </div>
                </>
              )}

              {pane === 'voice' && (
                <>
                  <div className="group-card">
                    <span className="group-title">Speech-to-text</span>
                    <label className="field">
                      <span className="field-label">Transcription engine</span>
                      <select className="field-input" value={stt} onChange={(e) => setStt(e.target.value)}>
                        <option value="whisper:small">whisper:small (local, lightweight)</option>
                        <option value="whisper:turbo">whisper:turbo (local, fast)</option>
                        <option value="parakeet:v3">parakeet:v3 (local, default)</option>
                        <option value="canary:180m-flash">canary:180m-flash (local)</option>
                        <option value="hosted">hosted (cloud STT)</option>
                        <option value="off">off</option>
                      </select>
                      <span className="field-help">
                        Audio is captured in 24 kHz mono PCM16 only while Push-to-Talk or Live mode is active.
                      </span>
                    </label>

                    {isLocalModelId(stt) && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div className="settings-row">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span className="field-label">Model status</span>
                            {speechStatus?.needsRuntime ? (
                              <span className="badge">needs-runtime</span>
                            ) : !speechStatus ? (
                              <span className="badge">Checking…</span>
                            ) : speechStatus.models[stt] === 'ready' ? (
                              <span className="badge done">Installed</span>
                            ) : (
                              <span className="badge">Missing</span>
                            )}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            {modelBusy && installProgress?.model === stt ? (
                              <button
                                type="button"
                                className="btn-secondary"
                                onClick={() => void window.freefall.cancelSpeechModelInstall()}
                              >
                                Cancel
                              </button>
                            ) : speechStatus?.models[stt] === 'ready' ? (
                              <button
                                type="button"
                                className="btn-secondary"
                                disabled={modelBusy}
                                onClick={() => {
                                  setModelBusy(true);
                                  void window.freefall.removeSpeechModel(stt).then((res) => {
                                    setModelBusy(false);
                                    if (!res.ok) {
                                      setNotice({
                                        text: res.error || `Failed to remove ${stt}.`,
                                        isError: true
                                      });
                                    } else {
                                      setNotice({ text: `Removed ${stt}.` });
                                    }
                                    void refreshSpeechStatus();
                                  });
                                }}
                              >
                                Remove
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="btn-primary"
                                disabled={modelBusy || Boolean(speechStatus?.needsRuntime)}
                                onClick={() => {
                                  setModelBusy(true);
                                  setInstallProgress({ model: stt, state: 'progress', progress: 0 });
                                  void window.freefall.installSpeechModel(stt);
                                }}
                              >
                                Download
                              </button>
                            )}
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => void refreshSpeechStatus()}
                            >
                              Refresh
                            </button>
                          </div>
                        </div>

                        {speechStatus?.needsRuntime && (
                          <div className="live-error">
                            Local STT runtime is missing in the active Python environment. Auto-detect prefers repo-local <span className="mono">.venv</span> (Python 3.13 + <span className="mono">local-stt</span>).
                          </div>
                        )}

                        {installProgress && installProgress.model === stt && installProgress.state === 'progress' && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                            <div className="progress-track">
                              <div
                                className="progress-fill"
                                style={{ width: `${Math.round(installProgress.progress * 100)}%` }}
                              />
                            </div>
                            <span className="field-help mono">
                              Downloading {stt}… {Math.round(installProgress.progress * 100)}%
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="group-card">
                    <span className="group-title">Live voice</span>
                    <div className="settings-row">
                      <div>
                        <div className="field-label">Spoken Live replies</div>
                        <div className="field-help">Play incoming agent voice audio during Live sessions.</div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={Boolean(snap?.live.speak)}
                        className={`canopy-switch${snap?.live.speak ? ' on' : ''}`}
                        onClick={() => void window.freefall.setLiveSpeak(!snap?.live.speak)}
                      >
                        <span className="canopy-thumb" />
                      </button>
                    </div>
                  </div>
                </>
              )}

              {pane === 'safety' && (
                <div className="group-card">
                  <span className="group-title">Fail-closed defaults</span>
                  <div className="settings-row">
                    <div>
                      <div className="field-label">Screen capture</div>
                      <div className="field-help">Strictly off while idle or on startup. Runs only during active tasks or Live sessions.</div>
                    </div>
                    <span className="badge done">Active-only</span>
                  </div>
                  <div className="settings-row">
                    <div>
                      <div className="field-label">Confirmation prompts</div>
                      <div className="field-help">Auto-deny on countdown expiry, Escape, or window close.</div>
                    </div>
                    <span className="badge done">Fail-closed</span>
                  </div>
                  <div className="settings-row">
                    <div>
                      <div className="field-label">Drive mode</div>
                      <div className="field-help">
                        {providerPreset === 'fake:demo'
                          ? 'Disabled while Demo model is selected. Switch to Gemini, OpenRouter, or Ollama to unlock.'
                          : 'Unlocked via SendInput worker. Press Ctrl+Alt+X to abort any active batch immediately.'}
                      </div>
                    </div>
                    <span className={`badge${providerPreset === 'fake:demo' ? '' : ' done'}`}>
                      {providerPreset === 'fake:demo' ? 'Locked (Demo)' : 'Unlocked'}
                    </span>
                  </div>
                </div>
              )}

              {pane === 'shortcuts' && (
                <div className="group-card">
                  <span className="group-title">Global shortcuts</span>
                  <div className="settings-row">
                    <div>
                      <div className="field-label">Stop task & Live mode</div>
                      <div className="field-help">Halts active tasks, clears audio playback, and stops capture immediately.</div>
                    </div>
                    <span className="keycap">Ctrl+Alt+X</span>
                  </div>
                  <div className="settings-row">
                    <div>
                      <div className="field-label">Toggle Push-to-Talk</div>
                      <div className="field-help">Expands from pill mode and starts or stops microphone capture.</div>
                    </div>
                    <span className="keycap">Ctrl+Shift+Space</span>
                  </div>
                </div>
              )}

              {pane === 'about' && (
                <div className="group-card">
                  <span className="group-title">Freefall for Windows</span>
                  <div className="field-help">
                    Standalone Electron + React desktop companion communicating with the local Python brain over loopback WebSocket (<span className="mono">ws://127.0.0.1:8765/v1/session</span>).
                  </div>
                  <div className="settings-row">
                    <span className="field-label">Security boundary</span>
                    <span className="badge done">Isolated + Sandboxed</span>
                  </div>
                  <div className="settings-row">
                    <span className="field-label">Secret storage</span>
                    <span className="badge done">OS safeStorage</span>
                  </div>
                </div>
              )}
            </>
          )}
        </main>
      </div>

      <footer className="settings-footer">
        <button type="button" className="btn-secondary" onClick={onClose}>
          Close
        </button>
        <button type="submit" className="btn-primary" disabled={saving || !settings}>
          {saving ? 'Restarting…' : 'Save & Restart Brain'}
        </button>
      </footer>
    </form>
  );
}

interface KeyRowProps {
  label: string;
  configured: boolean;
  value: string;
  disabled: boolean;
  onChange: (val: string) => void;
  onClear: () => void;
}

function KeyRow({ label, configured, value, disabled, onChange, onClear }: KeyRowProps) {
  return (
    <div className="field">
      <div className="settings-row">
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
