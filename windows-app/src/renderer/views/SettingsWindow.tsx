import { FormEvent, useCallback, useEffect, useState } from 'react';
import type {
  ActionSpeed,
  ApiKeyName,
  AppSnapshot,
  CaptureQuality,
  CaptureScope,
  LiveProviderId,
  LocalSpeechModelId,
  ProviderPreset,
  PublicSettings,
  SelfTestCheck,
  SelfTestResult,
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

function parsePaneParam(raw: string | null | undefined): PaneId | null {
  if (!raw) return null;
  return PANES.some((item) => item.id === raw) ? (raw as PaneId) : null;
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

async function probeRendererMic(): Promise<{ ok: boolean; detail: string; durationMs: number }> {
  const started = performance.now();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return {
      ok: false,
      detail: 'navigator.mediaDevices.getUserMedia is unavailable.',
      durationMs: Math.round(performance.now() - started)
    };
  }

  let stream: MediaStream | null = null;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const audioInputs = devices.filter((device) => device.kind === 'audioinput');
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const tracks = stream.getAudioTracks();
    const trackLabel = tracks[0]?.label?.trim();
    const durationMs = Math.round(performance.now() - started);

    if (tracks.length === 0) {
      return {
        ok: false,
        detail: 'getUserMedia returned zero audio tracks.',
        durationMs
      };
    }

    return {
      ok: true,
      detail: `Mic capture verified (${audioInputs.length} input${audioInputs.length === 1 ? '' : 's'}${trackLabel ? `: ${trackLabel}` : ''}).`,
      durationMs
    };
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      detail: name ? `${name}: ${msg}` : msg,
      durationMs: Math.round(performance.now() - started)
    };
  } finally {
    if (stream) {
      stream.getTracks().forEach((track) => track.stop());
    }
  }
}

interface SettingsWindowProps {
  onClose: () => void;
}

export function SettingsWindow({ onClose }: SettingsWindowProps) {
  const [pane, setPane] = useState<PaneId>(
    () => parsePaneParam(new URLSearchParams(window.location.search).get('pane')) ?? 'general'
  );
  const [snap, setSnap] = useState<AppSnapshot | null>(null);
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [providerPreset, setProviderPreset] = useState<ProviderPreset>('fake:demo');
  const [providerModel, setProviderModel] = useState('');
  const [stt, setStt] = useState('whisper:small');
  const [sttLanguage, setSttLanguage] = useState('');
  const [liveProvider, setLiveProvider] = useState<LiveProviderId>('interactions:gemini-live-duplex-1');
  const [captureScope, setCaptureScope] = useState<CaptureScope>('screen');
  const [captureQuality, setCaptureQuality] = useState<CaptureQuality>('balanced');
  const [actionSpeed, setActionSpeed] = useState<ActionSpeed>('balanced');
  const [showOverlay, setShowOverlay] = useState(true);
  const [customInstructions, setCustomInstructions] = useState('');
  const [autoFallback, setAutoFallback] = useState(true);
  const [freefallBin, setFreefallBin] = useState('');
  const [ollamaBaseUrl, setOllamaBaseUrl] = useState('http://127.0.0.1:11434/v1');
  const [autoApproveSafeKeys, setAutoApproveSafeKeys] = useState(false);
  const [geminiKey, setGeminiKey] = useState('');
  const [openrouterKey, setOpenrouterKey] = useState('');
  const [openaiKey, setOpenaiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [speechStatus, setSpeechStatus] = useState<SpeechModelsStatus | null>(null);
  const [installProgress, setInstallProgress] = useState<SpeechModelProgressEvent | null>(null);
  const [modelBusy, setModelBusy] = useState(false);
  const [selfTestRunning, setSelfTestRunning] = useState(false);
  const [selfTestResult, setSelfTestResult] = useState<SelfTestResult | null>(null);
  const [copiedLogs, setCopiedLogs] = useState(false);

  const applyPublicSettings = useCallback((loaded: PublicSettings) => {
    setSettings(loaded);
    setProviderPreset(loaded.providerPreset);
    setProviderModel(loaded.providerModel);
    setStt(loaded.stt);
    setSttLanguage(loaded.sttLanguage || '');
    setLiveProvider(loaded.liveProvider || 'interactions:gemini-live-duplex-1');
    setCaptureScope(loaded.captureScope || 'screen');
    setCaptureQuality(loaded.captureQuality || 'balanced');
    setActionSpeed(loaded.actionSpeed || 'balanced');
    setShowOverlay(loaded.showOverlay !== false);
    setCustomInstructions(loaded.customInstructions || '');
    setAutoFallback(loaded.autoFallback !== false);
    setFreefallBin(loaded.freefallBin);
    setOllamaBaseUrl(loaded.ollamaBaseUrl);
    setAutoApproveSafeKeys(loaded.autoApproveSafeKeys === true);
  }, []);

  const refreshSpeechStatus = useCallback(async () => {
    const status = await window.freefall.getSpeechModelsStatus();
    setSpeechStatus(status);
  }, []);

  useEffect(() => {
    void window.freefall.getSnapshot().then(setSnap);
    const unsub = window.freefall.onSnapshot(setSnap);
    const unsubOpenPane = window.freefall.onOpenSettingsPane((nextPane) => {
      const valid = parsePaneParam(nextPane);
      if (valid) {
        setPane(valid);
      }
    });
    const unsubSettingsUpdated = window.freefall.onSettingsUpdated((updated) => {
      applyPublicSettings(updated);
    });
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
    void window.freefall.getSettings().then(applyPublicSettings);
    void refreshSpeechStatus();
    return () => {
      unsub();
      unsubOpenPane();
      unsubSettingsUpdated();
      unsubProg();
    };
  }, [applyPublicSettings, refreshSpeechStatus]);

  const handlePresetChange = (nextPreset: ProviderPreset) => {
    if (nextPreset !== providerPreset) {
      setProviderModel('');
    }
    setProviderPreset(nextPreset);
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setNotice(null);
    try {
      const updated = await window.freefall.saveSettings({
        providerPreset,
        providerModel,
        stt,
        sttLanguage,
        liveProvider,
        captureScope,
        captureQuality,
        actionSpeed,
        showOverlay,
        customInstructions,
        autoFallback,
        freefallBin,
        ollamaBaseUrl,
        autoApproveSafeKeys,
        apiKeys: {
          ...(geminiKey.trim() ? { gemini: geminiKey.trim() } : {}),
          ...(openrouterKey.trim() ? { openrouter: openrouterKey.trim() } : {}),
          ...(openaiKey.trim() ? { openai: openaiKey.trim() } : {})
        }
      });
      applyPublicSettings(updated);
      setGeminiKey('');
      setOpenrouterKey('');
      setOpenaiKey('');
      if (updated.restartError) {
        setNotice({
          text: `Settings saved, but brain restart failed: ${updated.restartError}`,
          isError: true
        });
      } else {
        setNotice({ text: 'Settings saved and brain restarted.' });
      }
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
    applyPublicSettings(updated);
    setNotice({ text: `Cleared stored ${name} key.` });
  };

  const handleRunSelfTest = async () => {
    if (selfTestRunning) return;
    setSelfTestRunning(true);
    try {
      const [mainResult, rendererMic] = await Promise.all([
        window.freefall.runSelfTest(),
        probeRendererMic()
      ]);

      let foundMic = false;
      const mergedChecks: SelfTestCheck[] = mainResult.checks.map((check) => {
        if (check.id !== 'mic_permission') {
          return check;
        }
        foundMic = true;
        const ok = check.ok && rendererMic.ok;
        const detail =
          check.ok && rendererMic.ok
            ? `${rendererMic.detail} (${check.detail})`
            : !check.ok && !rendererMic.ok
              ? `${check.detail} | Renderer: ${rendererMic.detail}`
              : !check.ok
                ? `${check.detail} | Renderer: ${rendererMic.detail}`
                : `${rendererMic.detail} (Main: ${check.detail})`;
        return {
          ...check,
          ok,
          detail,
          durationMs: Math.max(check.durationMs, rendererMic.durationMs)
        };
      });

      if (!foundMic) {
        mergedChecks.push({
          id: 'mic_permission',
          label: 'Microphone permission',
          ok: rendererMic.ok,
          detail: rendererMic.detail,
          durationMs: rendererMic.durationMs
        });
      }

      setSelfTestResult({
        ok: mergedChecks.every((check) => check.ok),
        ranAt: Date.now(),
        checks: mergedChecks
      });
    } catch (err) {
      setNotice({
        text: `Self-test failed: ${err instanceof Error ? err.message : String(err)}`,
        isError: true
      });
    } finally {
      setSelfTestRunning(false);
    }
  };

  const handleCopyLogs = async () => {
    const lines = snap?.logsTail ?? [];
    if (lines.length === 0) return;
    await window.freefall.copyText(lines.join('\n'));
    setCopiedLogs(true);
    setTimeout(() => setCopiedLogs(false), 1500);
  };

  const activeTitle = PANES.find((p) => p.id === pane)?.label ?? 'Settings';
  const diag = snap?.diagnostics;
  const activeWsUrl = diag
    ? `ws://${diag.activeHost}:${diag.activePort}/v1/session`
    : 'ws://127.0.0.1:8765/v1/session';
  const logsTail = snap?.logsTail ?? [];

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
              <span className="banner-msg">{notice.text}</span>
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
                    <span className="group-title">Speed engine & capture</span>
                    <label className="field">
                      <span className="field-label">Capture scope</span>
                      <select
                        className="field-input"
                        value={captureScope}
                        onChange={(e) => setCaptureScope(e.target.value as CaptureScope)}
                      >
                        <option value="screen">Full primary screen</option>
                        <option value="window">Active window only (lower tokens)</option>
                      </select>
                      <span className="field-help">
                        Only changed frames are sent during active tasks; 0 frames are sent while idle.
                      </span>
                    </label>
                    <label className="field">
                      <span className="field-label">Capture quality</span>
                      <select
                        className="field-input"
                        value={captureQuality}
                        onChange={(e) => setCaptureQuality(e.target.value as CaptureQuality)}
                      >
                        <option value="fast">Fast / Low Cost (960px, JPEG Q60)</option>
                        <option value="balanced">Balanced (1280px, JPEG Q70)</option>
                        <option value="sharp">Sharp (1920px, JPEG Q80)</option>
                      </select>
                    </label>
                    <label className="field">
                      <span className="field-label">Action speed</span>
                      <select
                        className="field-input"
                        value={actionSpeed}
                        onChange={(e) => setActionSpeed(e.target.value as ActionSpeed)}
                      >
                        <option value="watch">Watch &amp; Learn (deliberate pace)</option>
                        <option value="balanced">Balanced (default)</option>
                        <option value="fast">Fast (minimal delay)</option>
                      </select>
                    </label>
                    <div className="settings-row">
                      <div>
                        <div className="field-label">Show on-screen overlay</div>
                        <div className="field-help">
                          Display click-through Canopy coral-orange target rings and step captions in Guide and Drive modes.
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={showOverlay}
                        aria-label="Show on-screen overlay"
                        className={`canopy-switch${showOverlay ? ' on' : ''}`}
                        onClick={() => setShowOverlay((prev) => !prev)}
                      >
                        <span className="canopy-thumb" />
                      </button>
                    </div>
                  </div>

                  <div className="group-card">
                    <span className="group-title">Custom instructions</span>
                    <label className="field">
                      <span className="field-label">Preferences appended to prompts</span>
                      <textarea
                        className="field-input"
                        rows={3}
                        maxLength={2000}
                        value={customInstructions}
                        onChange={(e) => setCustomInstructions(e.target.value)}
                        placeholder="e.g., Prefer VS Code and Chrome. Keep replies concise."
                        style={{ resize: 'vertical', minHeight: 68, fontFamily: 'inherit' }}
                      />
                      <span className="field-help">
                        Saved locally in settings.json and appended as context to typed prompts.
                      </span>
                    </label>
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
                        onChange={(e) => handlePresetChange(e.target.value as ProviderPreset)}
                      >
                        {(['fake:demo', 'gemini', 'openrouter', 'ollama'] as ProviderPreset[]).map((preset) => (
                          <option key={preset} value={preset}>
                            {PRESET_LABELS[preset]}
                          </option>
                        ))}
                      </select>
                    </label>
                    {providerPreset !== 'fake:demo' && (
                      <>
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
                        {providerPreset === 'gemini' && (
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="btn-secondary"
                              onClick={() => setProviderModel('gemini:gemini-3.8-flash')}
                            >
                              gemini-3.8-flash (Free Tier)
                            </button>
                            <button
                              type="button"
                              className="btn-secondary"
                              onClick={() => setProviderModel('gemini:gemini-3.5-flash-lite')}
                            >
                              gemini-3.5-flash-lite (Fastest)
                            </button>
                          </div>
                        )}
                        {providerPreset === 'openrouter' && (
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="btn-secondary"
                              onClick={() => setProviderModel('openrouter:openrouter/free')}
                            >
                              openrouter/free ($0 rotating)
                            </button>
                            <button
                              type="button"
                              className="btn-secondary"
                              onClick={() => setProviderModel('openrouter:openai/gpt-4o-mini')}
                            >
                              openai/gpt-4o-mini (paid)
                            </button>
                          </div>
                        )}
                        {(providerPreset === 'gemini' || providerPreset === 'openrouter') && (
                          <span className="field-help">
                            Free-tier note: avoid sharing password fields or banking screens with hosted free tiers.
                          </span>
                        )}
                      </>
                    )}
                    <div className="settings-row">
                      <div>
                        <div className="field-label">Auto-fallback on 503 / 429</div>
                        <div className="field-help">
                          Automatically retry once on a free-tier fallback model for this session when overloaded or rate-limited (never switches to paid models or overwrites your default).
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={autoFallback}
                        aria-label="Auto-fallback on 503 / 429"
                        className={`canopy-switch${autoFallback ? ' on' : ''}`}
                        onClick={() => setAutoFallback((prev) => !prev)}
                      >
                        <span className="canopy-thumb" />
                      </button>
                    </div>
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
                        <option value="whisper:small">whisper:small (local, ~23s on CPU)</option>
                        <option value="whisper:turbo">whisper:turbo (local, faster)</option>
                        <option value="parakeet:v3">parakeet:v3 (local — check upstream availability)</option>
                        <option value="canary:180m-flash">canary:180m-flash (local — check upstream availability)</option>
                        <option value="hosted">hosted (cloud STT)</option>
                        <option value="off">off</option>
                      </select>
                      <span className="field-help">
                        Audio is captured in 24 kHz mono PCM16 only while Push-to-Talk or Live mode is active.
                      </span>
                    </label>
                    <label className="field">
                      <span className="field-label">Voice language (--stt-language)</span>
                      <select
                        className="field-input"
                        value={sttLanguage}
                        onChange={(e) => setSttLanguage(e.target.value)}
                      >
                        <option value="">Auto-detect</option>
                        <option value="en">English (en)</option>
                        <option value="hi">Hindi (hi)</option>
                        <option value="es">Spanish (es)</option>
                        <option value="fr">French (fr)</option>
                        <option value="de">German (de)</option>
                        <option value="pt-BR">Portuguese - Brazil (pt-BR)</option>
                        <option value="ar">Arabic (ar)</option>
                        <option value="zh">Chinese (zh)</option>
                        <option value="ja">Japanese (ja)</option>
                        <option value="ko">Korean (ko)</option>
                        <option value="ru">Russian (ru)</option>
                      </select>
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
                    <span className="group-title">Live voice (recommended: Fast / Real-time)</span>
                    <label className="field">
                      <span className="field-label">Live provider</span>
                      <select
                        className="field-input"
                        value={liveProvider}
                        onChange={(e) => setLiveProvider(e.target.value as LiveProviderId)}
                      >
                        <option value="interactions:gemini-live-duplex-1">
                          Gemini Live Duplex (interactions:gemini-live-duplex-1 — Fast / Real-time, barge-in)
                        </option>
                        <option value="gemini-live:gemini-live-1">
                          Gemini Live (gemini-live:gemini-live-1)
                        </option>
                      </select>
                      <span className="field-help">
                        Full-duplex voice + vision with zero CPU Whisper delay. Uses your Gemini API key.
                      </span>
                    </label>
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
                      <div className="field-label">Auto-approve non-destructive keys in Drive mode</div>
                      <div className="field-help">
                        Automatically allow safe navigation/typing keys (return, tab, space, arrows) when focused element is unknown. High-risk actions (Alt+F4, close, delete, terminal commands, sends, passwords) always ask first.
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={autoApproveSafeKeys}
                      aria-label="Auto-approve non-destructive keys in Drive mode"
                      className={`canopy-switch${autoApproveSafeKeys ? ' on' : ''}`}
                      onClick={() => setAutoApproveSafeKeys((prev) => !prev)}
                    >
                      <span className="canopy-thumb" />
                    </button>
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
                <>
                  <div className="group-card">
                    <span className="group-title">Freefall for Windows</span>
                    <div className="field-help">
                      Standalone Electron + React desktop companion communicating with the local Python brain over loopback WebSocket (<span className="mono">{activeWsUrl}</span>).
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

                  <div className="group-card">
                    <div className="settings-row">
                      <span className="group-title">Diagnostics & Self-Test</span>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={selfTestRunning}
                        onClick={() => void handleRunSelfTest()}
                      >
                        {selfTestRunning ? 'Running Self-Test…' : 'Run Self-Test'}
                      </button>
                    </div>

                    <div className="diag-grid">
                      <div className="diag-row">
                        <span className="diag-key">Brain binary</span>
                        <span className="diag-val mono" title={diag?.brainBinPath ?? 'Not resolved'}>
                          {diag?.brainBinPath ?? 'Not resolved'}
                          {diag?.brainBinSource ? ` (${diag.brainBinSource})` : ''}
                        </span>
                      </div>
                      {(!diag?.brainBinPath || snap?.connection === 'error') &&
                        diag?.brainBinSource === 'python-fallback' && (
                          <div className="live-error" style={{ marginTop: 4 }}>
                            Freefall brain not found. Install Python 3.11+ and run{' '}
                            <span className="mono">pip install freefall</span>, or set a custom{' '}
                            <span className="mono">FREEFALL_BIN</span> path in Settings → General.
                          </div>
                        )}
                      {diag?.pythonPath && (
                        <div className="diag-row">
                          <span className="diag-key">Python runtime</span>
                          <span className="diag-val mono" title={diag.pythonPath}>
                            {diag.pythonPath}
                          </span>
                        </div>
                      )}
                      <div className="diag-row">
                        <span className="diag-key">WebSocket</span>
                        <span className="diag-val mono">
                          {diag ? `${diag.activeHost}:${diag.activePort} · ${diag.wsState}` : '127.0.0.1:8765 · closed'}
                        </span>
                      </div>
                      <div className="diag-row">
                        <span className="diag-key">Provider / Decider</span>
                        <span className="diag-val mono">
                          {diag?.provider ?? 'none'} / {diag?.decider ?? 'local'}
                        </span>
                      </div>
                      <div className="diag-row">
                        <span className="diag-key">Speech-to-text</span>
                        <span className="diag-val" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span className="mono">{diag?.stt ?? 'off'}</span>
                          <span
                            className={`badge ${
                              diag?.sttStatus === 'ready' || diag?.sttStatus === 'cloud'
                                ? 'done'
                                : diag?.sttStatus === 'missing'
                                  ? 'err'
                                  : ''
                            }`}
                          >
                            {diag?.sttStatus ?? 'unknown'}
                          </span>
                        </span>
                      </div>
                      <div className="diag-row">
                        <span className="diag-key">Focus context</span>
                        <span
                          className="diag-val mono"
                          title={
                            diag?.focusContext
                              ? [
                                  diag.focusContext.windowTitle,
                                  diag.focusContext.controlName,
                                  diag.focusContext.controlType
                                ]
                                  .filter(Boolean)
                                  .join(' · ')
                              : 'Unavailable'
                          }
                        >
                          {diag?.focusContext
                            ? [diag.focusContext.windowTitle, diag.focusContext.controlName]
                                .filter(Boolean)
                                .join(' · ') || 'Unavailable'
                            : 'Unavailable'}
                        </span>
                      </div>
                    </div>

                    {selfTestResult && (
                      <div className="selftest-list">
                        <div className="settings-row">
                          <span className="field-label">
                            Self-test result ({new Date(selfTestResult.ranAt).toLocaleTimeString()})
                          </span>
                          <span className={`badge ${selfTestResult.ok ? 'done' : 'err'}`}>
                            {selfTestResult.ok ? 'All checks passed' : 'Issues detected'}
                          </span>
                        </div>
                        {selfTestResult.checks.map((check) => (
                          <div key={check.id} className="selftest-row">
                            <div className="selftest-head">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <span className={`badge ${check.ok ? 'done' : 'err'}`}>
                                  {check.ok ? 'PASS' : 'FAIL'}
                                </span>
                                <span className="field-label">{check.label}</span>
                              </div>
                              <span className="mono field-help">{check.durationMs}ms</span>
                            </div>
                            <div className="selftest-detail">{check.detail}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="group-card">
                    <div className="settings-row">
                      <span className="group-title">Recent logs (last {logsTail.length} sanitized lines)</span>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={logsTail.length === 0}
                        onClick={() => void handleCopyLogs()}
                      >
                        {copiedLogs ? 'Copied' : 'Copy Logs'}
                      </button>
                    </div>
                    <div className="log-viewer" role="log" aria-label="Sanitized application logs">
                      {logsTail.length === 0 ? (
                        <span className="field-help">No log entries recorded yet.</span>
                      ) : (
                        logsTail.map((line, idx) => (
                          <div key={idx} className="log-line">
                            {line}
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </>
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
