import { ChildProcess, execFile, spawn } from 'node:child_process';
import type { ActionSpeed, FocusContext } from '../shared/ipcTypes';
import { resolvePythonExecutable } from './brainManager';

export const ACTION_SPEED_DELAY_MS: Record<ActionSpeed, number> = {
  watch: 450,
  balanced: 120,
  fast: 0
};

export interface WindowsExecResult {
  ok: boolean;
  error?: string;
  observed: Record<string, unknown>;
}

export interface WindowsGeometry {
  width: number;
  height: number;
  physWidth?: number;
  physHeight?: number;
  originX: number;
  originY: number;
  scale: number;
  display: number;
}

const COMMAND_TIMEOUT_MS = 25_000;
const FOCUS_TIMEOUT_MS = 1_500;

/**
 * Persistent lightweight Python worker bridging Drive mode commands directly
 * to Freefall's existing `src/freefall/act/windows.py` + `Executor` without
 * modifying any upstream Python or Rust files.
 *
 * Uses strict JSON-lines stdin/stdout framing and never spawns with shell: true.
 */
const WORKER_SCRIPT = [
  'import asyncio, ctypes, json, sys',
  'from freefall.commands import parse_line',
  'from freefall.clock import SessionClock',
  'from freefall.safety.killswitch import KillSwitch',
  'from freefall.types import DisplayGeometry, Frame',
  'from freefall.act.executor import Executor',
  'from freefall.act.windows import WindowsBackend',
  'clock = SessionClock()',
  'ks = KillSwitch()',
  'backend = WindowsBackend()',
  'executor = Executor(backend, clock, killswitch=ks, live=True)',
  'def read_win_focus():',
  '    try:',
  '        user32 = ctypes.windll.user32',
  '        hwnd = user32.GetForegroundWindow()',
  '        win_title = None',
  '        if hwnd:',
  '            length = user32.GetWindowTextLengthW(hwnd)',
  '            if length > 0:',
  '                buf = ctypes.create_unicode_buffer(min(length + 1, 512))',
  '                user32.GetWindowTextW(hwnd, buf, len(buf))',
  '                win_title = buf.value or None',
  '        ctrl_name = None',
  '        ctrl_type = None',
  '        try:',
  '            import uiautomation as auto',
  '            el = auto.GetFocusedControl()',
  '            if el is not None:',
  '                ctrl_name = (el.Name or "").strip() or None',
  '                ctrl_type = (el.ControlTypeName or "").strip() or None',
  '        except Exception:',
  '            pass',
  '        if not win_title and not ctrl_name and not ctrl_type:',
  '            return None',
  '        return {"windowTitle": win_title, "controlName": ctrl_name, "controlType": ctrl_type}',
  '    except Exception:',
  '        return None',
  'async def handle(req):',
  '    op = req.get("op")',
  '    if op == "release_all":',
  '        executor.release_all()',
  '        return {"ok": True, "observed": {"via": "hid-events", "released": True}}',
  '    if op == "get_focus":',
  '        focus = read_win_focus()',
  '        return {"ok": True, "observed": {"via": "uia", "focus": focus}}',
  '    line = req.get("line", "")',
  '    w = int(req.get("width", 1920))',
  '    h = int(req.get("height", 1080))',
  '    phys_w = float(req.get("phys_width", w))',
  '    phys_h = float(req.get("phys_height", h))',
  '    ox = float(req.get("origin_x", 0))',
  '    oy = float(req.get("origin_y", 0))',
  '    display = DisplayGeometry(int(req.get("display", 1)), ox, oy, float(phys_w), float(phys_h), 1.0)',
  '    frame = Frame(b"", w, h, clock.now(), changed=True, display=display)',
  '    cmd = parse_line(line)',
  '    res = await executor.execute(cmd, frame)',
  '    if res.error:',
  '        return {"ok": False, "error": res.error, "observed": {"via": "hid-events", "line": line}}',
  '    return {"ok": True, "observed": {"via": "hid-events", "line": line, "events": len(res.events)}}',
  'async def main():',
  '    for raw in sys.stdin:',
  '        raw = raw.strip()',
  '        if not raw:',
  '            continue',
  '        try:',
  '            req = json.loads(raw)',
  '            out = await handle(req)',
  '        except Exception as exc:',
  '            out = {"ok": False, "error": str(exc), "observed": {"via": "hid-events"}}',
  '        sys.stdout.write(json.dumps(out) + "\\n")',
  '        sys.stdout.flush()',
  'asyncio.run(main())'
].join('\n');

function killProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    execFile(
      'taskkill',
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 5000 },
      () => {
        resolve();
      }
    );
  });
}

interface PendingCommand {
  resolve: (res: WindowsExecResult) => void;
  timer: NodeJS.Timeout;
}

export class WindowsRunner {
  private child: ChildProcess | null = null;
  private buffer = '';
  private stderrBuffer = '';
  private stderrTail: string[] = [];
  private pending: PendingCommand[] = [];
  private aborted = false;
  private onLog?: (line: string) => void;

  constructor(onLog?: (line: string) => void) {
    this.onLog = onLog;
  }

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  private log(line: string): void {
    const trimmed = line.trimEnd();
    if (!trimmed) return;
    this.onLog?.(trimmed);
  }

  private flushPendingWithError(message: string): void {
    while (this.pending.length > 0) {
      const next = this.pending.shift();
      if (!next) continue;
      clearTimeout(next.timer);
      next.resolve({
        ok: false,
        error: message,
        observed: { via: 'hid-events' }
      });
    }
  }

  private async terminateChild(child: ChildProcess | null): Promise<void> {
    if (!child) return;

    if (child.exitCode === null) {
      try {
        child.stdin?.write(JSON.stringify({ op: 'release_all' }) + '\n');
        child.stdin?.end();
      } catch {
        // ignore
      }

      const exitedGracefully = await new Promise<boolean>((resolve) => {
        if (child.exitCode !== null) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => resolve(false), 200);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });

      if (!exitedGracefully && child.exitCode === null) {
        if (process.platform === 'win32' && child.pid) {
          await killProcessTree(child.pid);
        }
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          await new Promise<void>((resolve) => {
            if (child.exitCode !== null) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 1000);
            child.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
      }
    }
  }

  private ensureWorker(binOverride?: string): ChildProcess {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    this.buffer = '';
    this.stderrBuffer = '';
    this.stderrTail = [];
    const python = resolvePythonExecutable(binOverride);
    const child = spawn(python, ['-B', '-u', '-c', WORKER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.child = child;

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (this.child !== child) return;
      this.buffer += chunk;
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const next = this.pending.shift();
        if (!next) continue;
        clearTimeout(next.timer);
        try {
          const parsed = JSON.parse(line) as WindowsExecResult;
          next.resolve(parsed);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          next.resolve({
            ok: false,
            error: `Invalid response from Windows input worker: ${msg}`,
            observed: { via: 'hid-events' }
          });
        }
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (this.child !== child) return;
      this.stderrBuffer += chunk;
      const lines = this.stderrBuffer.split(/\r?\n/);
      this.stderrBuffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.stderrTail.push(trimmed);
        if (this.stderrTail.length > 10) {
          this.stderrTail.shift();
        }
        this.log(`[runner:stderr] ${trimmed}`);
      }
    });

    child.on('error', (err) => {
      const isCurrent = this.child === child;
      if (isCurrent) {
        this.child = null;
      }
      this.log(`[runner] Worker process error: ${err.message}`);
      if (isCurrent) {
        this.flushPendingWithError(`Windows input worker error: ${err.message}`);
      }
    });

    child.on('exit', (code, signal) => {
      const isCurrent = this.child === child;
      if (isCurrent && this.stderrBuffer.trim()) {
        const trailing = this.stderrBuffer.trim();
        this.stderrTail.push(trailing);
        if (this.stderrTail.length > 10) {
          this.stderrTail.shift();
        }
        this.log(`[runner:stderr] ${trailing}`);
        this.stderrBuffer = '';
      }
      if (isCurrent) {
        this.child = null;
      }
      if (isCurrent && this.pending.length > 0) {
        const stderrDetail =
          this.stderrTail.length > 0 ? ` (${this.stderrTail.slice(-2).join(' | ')})` : '';
        this.log(`[runner] Worker exited unexpectedly (code=${code}, signal=${signal})${stderrDetail}`);
        this.flushPendingWithError(
          `Windows input worker exited or was aborted (code=${code ?? 'null'})${stderrDetail}.`
        );
      }
    });

    return child;
  }

  resetAbort(): void {
    this.aborted = false;
  }

  isAborted(): boolean {
    return this.aborted;
  }

  async probe(binOverride?: string): Promise<WindowsExecResult> {
    return this.execute(
      'wait 50',
      {
        width: 1920,
        height: 1080,
        physWidth: 1920,
        physHeight: 1080,
        originX: 0,
        originY: 0,
        scale: 1,
        display: 1
      },
      binOverride
    );
  }

  /**
   * Timeout-guarded Windows foreground/UIA focus probe.
   * Returns null gracefully when UIA or worker is unavailable.
   */
  async getFocus(binOverride?: string): Promise<FocusContext | null> {
    if (process.platform !== 'win32') return null;
    let child: ChildProcess;
    try {
      child = this.ensureWorker(binOverride);
    } catch {
      return null;
    }

    const res = await new Promise<WindowsExecResult>((resolve) => {
      const entry: PendingCommand = {
        resolve,
        timer: setTimeout(() => {
          const idx = this.pending.indexOf(entry);
          if (idx >= 0) this.pending.splice(idx, 1);
          resolve({ ok: false, error: 'Focus probe timed out.', observed: { via: 'uia', focus: null } });
        }, FOCUS_TIMEOUT_MS)
      };

      this.pending.push(entry);
      child.stdin?.write(JSON.stringify({ op: 'get_focus' }) + '\n', (err) => {
        if (err) {
          clearTimeout(entry.timer);
          const idx = this.pending.indexOf(entry);
          if (idx >= 0) this.pending.splice(idx, 1);
          resolve({ ok: false, error: err.message, observed: { via: 'uia', focus: null } });
        }
      });
    });

    if (!res.ok) return null;
    const rawFocus = res.observed?.focus;
    if (!rawFocus || typeof rawFocus !== 'object') return null;
    const f = rawFocus as { windowTitle?: unknown; controlName?: unknown; controlType?: unknown };
    return {
      windowTitle: typeof f.windowTitle === 'string' && f.windowTitle.trim() ? f.windowTitle.trim() : null,
      controlName: typeof f.controlName === 'string' && f.controlName.trim() ? f.controlName.trim() : null,
      controlType: typeof f.controlType === 'string' && f.controlType.trim() ? f.controlType.trim() : null,
      at: Date.now()
    };
  }

  async execute(
    line: string,
    geometry: WindowsGeometry,
    binOverride?: string,
    actionSpeed: ActionSpeed = 'balanced'
  ): Promise<WindowsExecResult> {
    if (this.aborted) {
      return {
        ok: false,
        error: 'Aborted by user stop shortcut.',
        observed: { via: 'hid-events' }
      };
    }
    const paceMs = ACTION_SPEED_DELAY_MS[actionSpeed] ?? ACTION_SPEED_DELAY_MS.balanced;
    if (paceMs > 0 && !/^\s*wait\b/i.test(line)) {
      await new Promise((r) => setTimeout(r, paceMs));
      if (this.aborted) {
        return {
          ok: false,
          error: 'Aborted by user stop shortcut.',
          observed: { via: 'hid-events' }
        };
      }
    }

    let child: ChildProcess;
    try {
      child = this.ensureWorker(binOverride);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`[runner] Failed to start worker: ${msg}`);
      return {
        ok: false,
        error: `Failed to start Windows input worker: ${msg}`,
        observed: { via: 'hid-events' }
      };
    }

    const physWidth =
      typeof geometry.physWidth === 'number' && Number.isFinite(geometry.physWidth) && geometry.physWidth > 0
        ? geometry.physWidth
        : geometry.width;
    const physHeight =
      typeof geometry.physHeight === 'number' && Number.isFinite(geometry.physHeight) && geometry.physHeight > 0
        ? geometry.physHeight
        : geometry.height;

    const payload = JSON.stringify({
      op: 'exec',
      line,
      width: geometry.width,
      height: geometry.height,
      phys_width: physWidth,
      phys_height: physHeight,
      origin_x: geometry.originX,
      origin_y: geometry.originY,
      scale: 1.0,
      display: geometry.display
    });

    return new Promise((resolve) => {
      const entry: PendingCommand = {
        resolve,
        timer: setTimeout(() => {
          const idx = this.pending.indexOf(entry);
          if (idx >= 0) {
            this.pending.splice(idx, 1);
          }
          this.log(`[runner] Command timed out after ${COMMAND_TIMEOUT_MS}ms; restarting worker.`);
          if (this.child === child) {
            this.child = null;
          }
          this.flushPendingWithError('Windows input worker restarted after command timeout.');
          void this.terminateChild(child);
          resolve({
            ok: false,
            error: 'Windows input command timed out after 25 s; worker restarted.',
            observed: { via: 'hid-events' }
          });
        }, COMMAND_TIMEOUT_MS)
      };

      this.pending.push(entry);
      child.stdin?.write(payload + '\n', (err) => {
        if (err) {
          clearTimeout(entry.timer);
          const idx = this.pending.indexOf(entry);
          if (idx >= 0) this.pending.splice(idx, 1);
          if (this.child === child) {
            this.child = null;
          }
          void this.terminateChild(child);
          resolve({
            ok: false,
            error: `Failed to send command to Windows worker: ${err.message}`,
            observed: { via: 'hid-events' }
          });
        }
      });
    });
  }

  abort(): void {
    this.aborted = true;
    const child = this.child;
    this.child = null;
    this.flushPendingWithError('Aborted by user stop shortcut.');
    void this.terminateChild(child);
  }

  async stop(): Promise<void> {
    this.aborted = true;
    const child = this.child;
    this.child = null;
    this.flushPendingWithError('Aborted by user stop shortcut.');
    await this.terminateChild(child);
  }
}
