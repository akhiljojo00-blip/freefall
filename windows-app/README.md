# Freefall Windows GUI (`windows-app/`)

Standalone Electron + React + TypeScript desktop client for Freefall on Windows. Connects to the existing Python brain (`ws://127.0.0.1:8765/v1/session`) without modifying any upstream Python or Rust files.

## Features

- **Portable Brain Discovery**: Automatically resolves the brain executable in order:
  1. Custom `FREEFALL_BIN` setting or environment variable
  2. `freefall.exe` on `PATH`
  3. Highest `%APPDATA%\Python\Python*\Scripts\freefall.exe`
  4. Fallback: `python -B -m freefall.cli` (without `-I`, preserving user site-packages)
- **Strict Protocol v1 & Handshake**: Uses the 13-byte big-endian `>BdI` binary media codec (`kind = 1` JPEG, `kind = 2` audio in, `kind = 3` voice out), strips `undefined` envelope keys (`additionalProperties: false`), and verifies the HMAC-SHA256 `owner_nonce` / `owner_proof` handshake before forwarding any brain events.
- **Privacy-First Screen Capture**: Never captures on startup or while idle. Streams throttled JPEG frames (max edge 1920 px) only while a task or Live session is active, with a visible **Capturing** badge in the header.
- **Push-to-Talk & Live Voice**: `AudioWorklet` downsamples mic input to 24 kHz mono PCM16 (little-endian), streams `kind = 2` chunks, and plays incoming `kind = 3` agent audio smoothly via `AudioContext`.
- **Consent & Safety Prompts**: `confirm.request` modal with live countdown, Approve/Deny actions, and fail-closed auto-deny on timeout or dismissal.
- **Encrypted API Keys**: Provider keys (Gemini, OpenRouter, OpenAI) are encrypted in the main process with Electron `safeStorage` and passed only into the spawned brain process environment. Raw keys are never sent back to the renderer.

## Shortcuts

- **`Ctrl+Alt+X`** — Global Stop (halts active tasks, stops Live mode, clears audio queue, sends `computer.input.nack` with `scope: "escape"`).
- **`Ctrl+Shift+Space`** — Push-to-Talk toggle (shows window and toggles microphone capture).

Bare `Escape` and `Alt+Space` are intentionally **not** registered globally.

## Quick Start

```powershell
cd windows-app
npm install
npm run typecheck
npm run build
npm run test:smoke
npm start
```

By default, the app starts in zero-cost **`fake:demo`** test mode (`--provider fake:demo --decider local`). Open **Settings** (gear icon or tray menu) to switch to **Google Gemini**, **OpenRouter**, or **Local Ollama**, configure STT (`parakeet:v3`, `whisper-local`, or hosted), and save API keys securely.
