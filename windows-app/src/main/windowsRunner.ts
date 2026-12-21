import { ChildProcess, spawn } from 'node:child_process';
import { resolvePythonExecutable } from './brainManager';

export interface WindowsExecResult {
  ok: boolean;
  error?: string;
  observed: Record<string, unknown>;
}

/**
 * Persistent lightweight Python worker bridging Drive mode commands directly
 * to Freefall's existing `src/freefall/act/windows.py` + `Executor` without
 * modifying any upstream Python or Rust files.
 *
 * Uses strict JSON-lines stdin/stdout framing and never spawns with shell: true.
 */
const WORKER_SCRIPT = [
  'import asyncio, json, sys',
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
  'async def handle(req):',
  '    op = req.get("op")',
  '    if op == "release_all":',
  '        executor.release_all()',
  '        return {"ok": True, "observed": {"via": "hid-events", "released": True}}',
  '    line = req.get("line", "")',
  '    w = int(req.get("width", 1920))',
  '    h = int(req.get("height", 1080))',
  '    ox = float(req.get("origin_x", 0))',
  '    oy = float(req.get("origin_y", 0))',
  '    scale = float(req.get("scale", 1.0))',
  '    display = DisplayGeometry(int(req.get("display", 1)), ox, oy, float(w) / max(scale, 0.1), float(h) / max(scale, 0.1), scale)',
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

export class WindowsRunner {
  private child: ChildProcess | null = null;
  private buffer = '';
  private pending: Array<{
    resolve: (res: WindowsExecResult) => void;
    reject: (err: Error) => void;
  }> = [];
  private aborted = false;

  private ensureWorker(binOverride?: string): ChildProcess {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    this.buffer = '';
    const python = resolvePythonExecutable(binOverride);
    const child = spawn(python, ['-B', '-u', '-c', WORKER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.child = child;

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk;
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const next = this.pending.shift();
        if (!next) continue;
        try {
          const parsed = JSON.parse(line) as WindowsExecResult;
          next.resolve(parsed);
        } catch (err) {
          next.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });

    child.on('exit', () => {
      if (this.child === child) {
        this.child = null;
      }
      while (this.pending.length > 0) {
        const next = this.pending.shift();
        next?.resolve({
          ok: false,
          error: 'Windows input worker exited or was aborted.',
          observed: { via: 'hid-events' }
        });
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

  async execute(
    line: string,
    geometry: { width: number; height: number; originX: number; originY: number; scale: number; display: number },
    binOverride?: string
  ): Promise<WindowsExecResult> {
    if (this.aborted) {
      return {
        ok: false,
        error: 'Aborted by user stop shortcut.',
        observed: { via: 'hid-events' }
      };
    }
    const child = this.ensureWorker(binOverride);
    const payload = JSON.stringify({
      op: 'exec',
      line,
      width: geometry.width,
      height: geometry.height,
      origin_x: geometry.originX,
      origin_y: geometry.originY,
      scale: geometry.scale,
      display: geometry.display
    });

    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      child.stdin?.write(payload + '\n', (err) => {
        if (err) {
          const idx = this.pending.findIndex((p) => p.resolve === resolve);
          if (idx >= 0) this.pending.splice(idx, 1);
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
    if (child && child.exitCode === null) {
      try {
        child.stdin?.write(JSON.stringify({ op: 'release_all' }) + '\n');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 150);
    }
    while (this.pending.length > 0) {
      const next = this.pending.shift();
      next?.resolve({
        ok: false,
        error: 'Aborted by user stop shortcut.',
        observed: { via: 'hid-events' }
      });
    }
  }

  stop(): void {
    this.abort();
  }
}
