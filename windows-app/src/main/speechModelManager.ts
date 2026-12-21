import { ChildProcess, execFile, spawn } from 'node:child_process';
import type {
  LocalSpeechModelId,
  SpeechModelInstallState,
  SpeechModelProgressEvent,
  SpeechModelsStatus
} from '../shared/ipcTypes';
import { resolveFreefallExecutable, resolvePythonExecutable } from './brainManager';

export const ALLOWED_LOCAL_MODELS: readonly LocalSpeechModelId[] = [
  'parakeet:v3',
  'canary:180m-flash',
  'whisper:small',
  'whisper:turbo'
] as const;

const MODEL_URLS_SCRIPT = [
  'import json, sys',
  'from freefall.audio import local_speech',
  'm = local_speech.MODELS.get(sys.argv[1])',
  'if m:',
  '    urls = [f"https://huggingface.co/{m.repo}/resolve/{m.revision}/{remote}" for _, (remote, _, _) in m.files.items()]',
  '    print(json.dumps(urls))',
  'else:',
  '    print("[]")'
].join('\n');

export function isAllowedLocalModel(value: unknown): value is LocalSpeechModelId {
  return (
    typeof value === 'string' &&
    (ALLOWED_LOCAL_MODELS as readonly string[]).includes(value)
  );
}

function emptyModelsMap(): Record<LocalSpeechModelId, SpeechModelInstallState> {
  return {
    'parakeet:v3': 'unknown',
    'canary:180m-flash': 'unknown',
    'whisper:small': 'unknown',
    'whisper:turbo': 'unknown'
  };
}

function queryModelUrls(model: LocalSpeechModelId, binOverride?: string): Promise<string[]> {
  return new Promise((resolve) => {
    let pythonExe: string;
    try {
      pythonExe = resolvePythonExecutable(binOverride);
    } catch {
      resolve([]);
      return;
    }

    execFile(
      pythonExe,
      ['-B', '-c', MODEL_URLS_SCRIPT, model],
      { windowsHide: true, timeout: 5000 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as unknown;
          if (Array.isArray(parsed)) {
            resolve(
              parsed.filter(
                (item): item is string => typeof item === 'string' && item.startsWith('https://')
              )
            );
            return;
          }
        } catch {
          // ignore malformed JSON
        }
        resolve([]);
      }
    );
  });
}

async function probeModelDownloadFailure(
  model: LocalSpeechModelId,
  binOverride: string | undefined,
  rawMessage: string
): Promise<string> {
  const urls = await queryModelUrls(model, binOverride);
  for (const url of urls) {
    try {
      const resp = await fetch(url, {
        method: 'HEAD',
        redirect: 'follow',
        signal: AbortSignal.timeout(5000)
      });
      if (!resp.ok) {
        const statusText = resp.statusText ? ` ${resp.statusText}` : '';
        return `Download failed for ${model} (HTTP ${resp.status}${statusText}). Use whisper:small or whisper:turbo instead.`;
      }
    } catch {
      // ignore individual probe network error and try next URL
    }
  }
  return `${rawMessage} Try whisper:small or whisper:turbo instead.`;
}

export class SpeechModelManager {
  private installChild: ChildProcess | null = null;
  private cancelled = false;

  async status(binOverride?: string): Promise<SpeechModelsStatus> {
    const models = emptyModelsMap();
    let exe;
    try {
      exe = resolveFreefallExecutable(binOverride);
    } catch (err) {
      return {
        available: false,
        needsRuntime: false,
        models,
        error: err instanceof Error ? err.message : String(err)
      };
    }

    return new Promise((resolve) => {
      let available = true;
      let needsRuntime = false;
      let stderrBuf = '';
      let buffer = '';

      const child = spawn(exe.command, [...exe.baseArgs, 'speech-model', 'status'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (trimmed === 'unavailable') {
          available = false;
          return;
        }
        if (trimmed === 'needs-runtime') {
          needsRuntime = true;
          return;
        }
        const match =
          /^(parakeet:v3|canary:180m-flash|whisper:small|whisper:turbo)\s+(ready|missing)$/.exec(
            trimmed
          );
        if (match) {
          models[match[1] as LocalSpeechModelId] = match[2] as SpeechModelInstallState;
        }
      };

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderrBuf += chunk;
      });
      child.on('error', (err) => {
        resolve({
          available: false,
          needsRuntime: false,
          models,
          error: err.message
        });
      });
      child.on('close', (code) => {
        if (buffer.trim()) handleLine(buffer);
        resolve({
          available,
          needsRuntime,
          models,
          error: code === 0 ? null : stderrBuf.trim() || `status exited with code ${code}`
        });
      });
    });
  }

  install(
    model: LocalSpeechModelId,
    binOverride: string | undefined,
    onProgress: (ev: SpeechModelProgressEvent) => void
  ): Promise<SpeechModelProgressEvent> {
    if (!isAllowedLocalModel(model)) {
      return Promise.resolve({
        model,
        state: 'error',
        progress: 0,
        message: `Unsupported speech model: ${String(model)}`
      });
    }
    this.cancel();
    this.cancelled = false;

    let exe;
    try {
      exe = resolveFreefallExecutable(binOverride);
    } catch (err) {
      const ev: SpeechModelProgressEvent = {
        model,
        state: 'error',
        progress: 0,
        message: err instanceof Error ? err.message : String(err)
      };
      onProgress(ev);
      return Promise.resolve(ev);
    }

    return new Promise((resolve) => {
      let settled = false;
      let probingError = false;
      let lastProgress = 0;
      let buffer = '';
      let stderrBuf = '';

      const finish = (ev: SpeechModelProgressEvent) => {
        if (settled) return;
        settled = true;
        if (this.installChild === child) {
          this.installChild = null;
        }
        onProgress(ev);
        resolve(ev);
      };

      const child = spawn(exe.command, [...exe.baseArgs, 'speech-model', 'install', model], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      this.installChild = child;

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (trimmed.startsWith('progress ')) {
          const val = Number.parseFloat(trimmed.slice('progress '.length));
          if (Number.isFinite(val)) {
            lastProgress = Math.max(0, Math.min(1, val));
            onProgress({ model, state: 'progress', progress: lastProgress });
          }
          return;
        }
        if (trimmed === 'ready') {
          finish({ model, state: 'ready', progress: 1 });
          return;
        }
        if (trimmed.startsWith('error ')) {
          const rawMessage = trimmed.slice('error '.length).trim();
          if (rawMessage.includes('HTTPStatusError')) {
            probingError = true;
            void probeModelDownloadFailure(model, binOverride, rawMessage).then((detailedMessage) => {
              if (this.cancelled) {
                finish({
                  model,
                  state: 'cancelled',
                  progress: lastProgress,
                  message: 'Cancelled'
                });
                return;
              }
              finish({
                model,
                state: 'error',
                progress: lastProgress,
                message: detailedMessage
              });
            });
          } else {
            finish({
              model,
              state: 'error',
              progress: lastProgress,
              message: rawMessage
            });
          }
        }
      };

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderrBuf += chunk;
      });
      child.on('error', (err) => {
        if (probingError) return;
        finish({ model, state: 'error', progress: lastProgress, message: err.message });
      });
      child.on('close', (code) => {
        if (buffer.trim()) handleLine(buffer);
        if (settled || probingError) return;
        if (this.cancelled) {
          finish({ model, state: 'cancelled', progress: lastProgress, message: 'Cancelled' });
          return;
        }
        if (code === 0) {
          finish({ model, state: 'ready', progress: 1 });
        } else {
          finish({
            model,
            state: 'error',
            progress: lastProgress,
            message: stderrBuf.trim() || `install exited with code ${code}`
          });
        }
      });
    });
  }

  async remove(
    model: LocalSpeechModelId,
    binOverride?: string
  ): Promise<{ ok: boolean; error?: string }> {
    if (!isAllowedLocalModel(model)) {
      return { ok: false, error: `Unsupported speech model: ${String(model)}` };
    }
    let exe;
    try {
      exe = resolveFreefallExecutable(binOverride);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    return new Promise((resolve) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      const child = spawn(exe.command, [...exe.baseArgs, 'speech-model', 'remove', model], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (c: string) => {
        stdoutBuf += c;
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (c: string) => {
        stderrBuf += c;
      });
      child.on('error', (err) => resolve({ ok: false, error: err.message }));
      child.on('close', (code) => {
        if (code === 0 && !stdoutBuf.trim().startsWith('error ')) {
          resolve({ ok: true });
        } else {
          resolve({
            ok: false,
            error: stdoutBuf.trim() || stderrBuf.trim() || `remove exited with code ${code}`
          });
        }
      });
    });
  }

  cancel(): void {
    this.cancelled = true;
    const child = this.installChild;
    this.installChild = null;
    if (child && child.exitCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      if (process.platform === 'win32' && child.pid) {
        execFile(
          'taskkill',
          ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 5000 },
          () => {
            // ignore
          }
        );
      }
    }
  }
}
