import { ChildProcess, execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { redactSecrets } from './logRedactor';

export interface BrainLaunchOptions {
  host: string;
  port: number;
  demoMode: boolean;
  provider?: string;
  decider?: string;
  stt?: string;
  sttLanguage?: string;
  binOverride?: string;
  extraEnv?: Record<string, string>;
  onLog?: (line: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export type BrainBinSource =
  | 'override'
  | 'env'
  | 'venv'
  | 'path'
  | 'appdata'
  | 'python-fallback';

export interface ResolvedExecutable {
  command: string;
  baseArgs: string[];
  label: string;
  source: BrainBinSource;
}

export interface ResolvedBrainCommand {
  command: string;
  args: string[];
  label: string;
  source: BrainBinSource;
}

export interface BrainStartResult {
  ownerToken: string;
  commandLabel: string;
  port: number;
  binPath: string;
  binSource: BrainBinSource;
  pythonPath: string;
}

const START_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 200;
const MAX_LOG_LINES = 200;
const APP_KEY_ENV_NAME_RE =
  /^(GEMINI|OPENROUTER|OPENAI|ANTHROPIC|DEEPSEEK|AI_GATEWAY)_API_KEY$/;

export function isExecutableFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function validateOverridePath(raw: string, label: string): void {
  if (/[\0\r\n]/.test(raw)) {
    throw new Error(`Invalid ${label} path: contains control characters.`);
  }
  if (raw.startsWith('-')) {
    throw new Error(`Invalid ${label} path: must not start with "-".`);
  }
}

function findInPath(exeName: string): string | null {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, exeName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function parsePythonDirVersion(dirName: string): [number, number] | null {
  const dotted = /^Python(\d+)\.(\d+)/i.exec(dirName);
  if (dotted) {
    return [Number.parseInt(dotted[1], 10), Number.parseInt(dotted[2], 10)];
  }
  const compact = /^Python(\d)(\d+)/i.exec(dirName);
  if (compact) {
    return [Number.parseInt(compact[1], 10), Number.parseInt(compact[2], 10)];
  }
  const single = /^Python(\d+)$/i.exec(dirName);
  if (single) {
    return [Number.parseInt(single[1], 10), 0];
  }
  return null;
}

function isInsideAsar(p: string): boolean {
  const lower = p.toLowerCase();
  return lower.includes(`${path.sep}app.asar${path.sep}`) || lower.endsWith(`${path.sep}app.asar`);
}

function findRepoVenvFile(relativeParts: string[]): string | null {
  // In packaged ASAR builds (e.g. C:\Program Files\Freefall\resources\app.asar),
  // do NOT assume a repo-local .venv sits next to the install directory.
  if (isInsideAsar(__dirname)) {
    return null;
  }
  // Check relative to compiled dist/main (windows-app/dist/main -> repo root)
  // and relative to cwd (windows-app -> repo root).
  const candidateRoots = [
    path.resolve(__dirname, '..', '..', '..'),
    path.resolve(process.cwd(), '..'),
    process.cwd()
  ];
  for (const root of candidateRoots) {
    if (isInsideAsar(root)) continue;
    const candidate = path.join(root, '.venv', ...relativeParts);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findAppDataFreefallExe(): string | null {
  const appData = process.env.APPDATA;
  if (!appData) return null;
  const pythonRoot = path.join(appData, 'Python');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pythonRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      version: parsePythonDirVersion(entry.name),
      exe: path.join(pythonRoot, entry.name, 'Scripts', 'freefall.exe')
    }))
    .filter(
      (item): item is { name: string; version: [number, number]; exe: string } =>
        item.version !== null && isExecutableFile(item.exe)
    )
    .sort((a, b) => {
      if (b.version[0] !== a.version[0]) return b.version[0] - a.version[0];
      return b.version[1] - a.version[1];
    });

  return candidates.length > 0 ? candidates[0].exe : null;
}

/**
 * Dynamically resolve the Freefall CLI executable without hardcoding user paths.
 * Priority:
 *   1. User Settings custom binOverride or FREEFALL_BIN env var
 *   2. Repo-local virtual environment: ..\.venv\Scripts\freefall.exe
 *   3. freefall.exe on system PATH
 *   4. %APPDATA%\Python\Python*\Scripts\freefall.exe (highest version first)
 *   5. Fallback: python -B -m freefall.cli (no -I so user site-packages stay visible)
 */
export function resolveFreefallExecutable(binOverride?: string): ResolvedExecutable {
  const fromSettings = (binOverride || '').trim();
  const fromEnv = (process.env.FREEFALL_BIN || '').trim();
  const override = fromSettings || fromEnv;
  const overrideSource: BrainBinSource = fromSettings ? 'override' : 'env';

  if (override) {
    validateOverridePath(override, 'FREEFALL_BIN');
    if (!isExecutableFile(override)) {
      throw new Error(`Configured FREEFALL_BIN path does not exist or is not a file: ${override}`);
    }
    if (override.toLowerCase().endsWith('.py')) {
      const py =
        (process.platform === 'win32'
          ? findRepoVenvFile(['Scripts', 'python.exe'])
          : findRepoVenvFile(['bin', 'python'])) ||
        findInPath('python.exe') ||
        findInPath('python') ||
        'python';
      return {
        command: py,
        baseArgs: ['-B', override],
        label: `${py} -B ${override}`,
        source: overrideSource
      };
    }
    return {
      command: override,
      baseArgs: [],
      label: override,
      source: overrideSource
    };
  }

  if (process.platform === 'win32') {
    const venvExe = findRepoVenvFile(['Scripts', 'freefall.exe']);
    if (venvExe) {
      return { command: venvExe, baseArgs: [], label: venvExe, source: 'venv' };
    }
  } else {
    const venvBin = findRepoVenvFile(['bin', 'freefall']);
    if (venvBin) {
      return { command: venvBin, baseArgs: [], label: venvBin, source: 'venv' };
    }
  }

  const onPath = findInPath(process.platform === 'win32' ? 'freefall.exe' : 'freefall');
  if (onPath) {
    return { command: onPath, baseArgs: [], label: onPath, source: 'path' };
  }

  if (process.platform === 'win32') {
    const appDataExe = findAppDataFreefallExe();
    if (appDataExe) {
      return { command: appDataExe, baseArgs: [], label: appDataExe, source: 'appdata' };
    }
  }

  const pythonFallback =
    (process.platform === 'win32'
      ? findRepoVenvFile(['Scripts', 'python.exe'])
      : findRepoVenvFile(['bin', 'python'])) ||
    findInPath('python.exe') ||
    findInPath('python') ||
    'python';
  return {
    command: pythonFallback,
    baseArgs: ['-B', '-m', 'freefall.cli'],
    label: `${pythonFallback} -B -m freefall.cli`,
    source: 'python-fallback'
  };
}

/**
 * Resolve the Python interpreter corresponding to the active Freefall environment
 * (used for the Drive mode Windows input worker and speech-model URL probes).
 */
export function resolvePythonExecutable(binOverride?: string): string {
  const override = (binOverride || process.env.FREEFALL_BIN || '').trim();
  if (override) {
    validateOverridePath(override, 'Python/FREEFALL_BIN');
    if (isExecutableFile(override)) {
      if (/^python(\d+(\.\d+)*)?(\.exe)?$/i.test(path.basename(override))) {
        return override;
      }
      const dir = path.dirname(override);
      const siblingWin = path.join(dir, 'python.exe');
      if (isExecutableFile(siblingWin)) return siblingWin;
      const siblingPosix = path.join(dir, 'python');
      if (isExecutableFile(siblingPosix)) return siblingPosix;
    }
  }
  const venvPy =
    process.platform === 'win32'
      ? findRepoVenvFile(['Scripts', 'python.exe'])
      : findRepoVenvFile(['bin', 'python']);
  if (venvPy) return venvPy;
  return findInPath('python.exe') || findInPath('python') || 'python';
}

export function resolveBrainCommand(options: {
  host: string;
  port: number;
  demoMode: boolean;
  provider?: string;
  decider?: string;
  stt?: string;
  sttLanguage?: string;
  binOverride?: string;
}): ResolvedBrainCommand {
  if (/[\0\r\n]/.test(options.host) || options.host.startsWith('-')) {
    throw new Error('Invalid host argument.');
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error('Invalid port argument.');
  }

  const serveArgs = [
    'serve',
    '--host',
    options.host,
    '--port',
    String(options.port),
    '--only-named-hosted'
  ];

  if (options.demoMode) {
    serveArgs.push('--provider', 'fake:demo', '--decider', 'local');
  } else {
    if (options.provider) {
      if (options.provider.startsWith('-') || /[\0\r\n]/.test(options.provider)) {
        throw new Error('Invalid provider argument.');
      }
      serveArgs.push('--provider', options.provider);
    }
    if (options.decider) {
      if (options.decider.startsWith('-') || /[\0\r\n]/.test(options.decider)) {
        throw new Error('Invalid decider argument.');
      }
      serveArgs.push('--decider', options.decider);
    }
  }
  if (options.stt) {
    if (options.stt.startsWith('-') || /[\0\r\n]/.test(options.stt)) {
      throw new Error('Invalid STT argument.');
    }
    serveArgs.push('--stt', options.stt);
  }
  if (options.sttLanguage) {
    if (!/^[a-z]{2,3}(-[A-Za-z]{2})?$/.test(options.sttLanguage)) {
      throw new Error('Invalid STT language code.');
    }
    serveArgs.push('--stt-language', options.sttLanguage);
  }

  const exe = resolveFreefallExecutable(options.binOverride);
  return {
    command: exe.command,
    args: [...exe.baseArgs, ...serveArgs],
    label: exe.label,
    source: exe.source
  };
}

function checkTcpListening(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 300);

    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(false);
    });
  });
}

function tryBindPort(host: string, port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => {
      try {
        server.close();
      } catch {
        // ignore
      }
      resolve(null);
    });
    server.listen({ host, port, exclusive: true }, () => {
      const addr = server.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : null;
      server.close(() => {
        resolve(boundPort);
      });
    });
  });
}

export async function findAvailablePort(host: string, preferredPort = 8765): Promise<number> {
  if (preferredPort > 0) {
    const listening = await checkTcpListening(host, preferredPort);
    if (!listening) {
      const bound = await tryBindPort(host, preferredPort);
      if (bound !== null) {
        return bound;
      }
    }
  }
  const ephemeral = await tryBindPort(host, 0);
  if (ephemeral === null) {
    throw new Error(`Could not allocate an available loopback port on ${host}.`);
  }
  return ephemeral;
}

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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class BrainManager {
  private child: ChildProcess | null = null;
  private ownerToken: string | null = null;
  private logs: string[] = [];
  private stopping = false;
  private activePort: number | null = null;
  private binPath: string | null = null;
  private binSource: BrainBinSource | null = null;
  private pythonPath: string | null = null;
  private secretValues: string[] = [];

  getOwnerToken(): string | null {
    return this.ownerToken;
  }

  getActivePort(): number | null {
    return this.activePort;
  }

  getResolutionInfo(): {
    binPath: string | null;
    binSource: BrainBinSource | null;
    pythonPath: string | null;
    port: number | null;
  } {
    return {
      binPath: this.binPath,
      binSource: this.binSource,
      pythonPath: this.pythonPath,
      port: this.activePort
    };
  }

  getLogsTail(limit = 50): string[] {
    return this.logs.slice(-limit);
  }

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  private pushLog(line: string, onLog?: (line: string) => void): void {
    const trimmed = line.trimEnd();
    if (!trimmed) return;
    const sanitized = redactSecrets(trimmed, this.secretValues);
    this.logs.push(sanitized);
    if (this.logs.length > MAX_LOG_LINES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    }
    onLog?.(sanitized);
  }

  private attachLineReader(
    stream: NodeJS.ReadableStream | null,
    prefix: string,
    onLog?: (line: string) => void
  ): void {
    if (!stream) return;
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        this.pushLog(`${prefix}${line}`, onLog);
      }
    });
    stream.on('end', () => {
      if (buffer.trim()) {
        this.pushLog(`${prefix}${buffer}`, onLog);
      }
    });
  }

  private buildLaunchEnv(token: string, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(extraEnv ?? {}),
      // On Windows, exit_with_app()'s blocking sys.stdin.buffer.read() thread deadlocks
      // Python's import lock when local_speech.preload() imports numpy concurrently with PIL.
      // BrainManager.stop() terminates the entire process tree via taskkill /T /F.
      FREEFALL_EXIT_WITH_APP: process.platform === 'win32' ? '0' : '1',
      FREEFALL_OWNER_TOKEN: token,
      PYTHONUNBUFFERED: '1'
    };

    if (extraEnv) {
      if (extraEnv.FREEFALL_APP_KEYS !== undefined) {
        env.FREEFALL_APP_KEYS = extraEnv.FREEFALL_APP_KEYS;
      } else {
        const suppliedKeys = Object.entries(extraEnv)
          .filter(([k, v]) => APP_KEY_ENV_NAME_RE.test(k) && typeof v === 'string' && v.trim().length > 0)
          .map(([k]) => k);
        if (suppliedKeys.length > 0) {
          env.FREEFALL_APP_KEYS = suppliedKeys.join(',');
        }
      }
    }

    return env;
  }

  private async launchOnPort(
    options: BrainLaunchOptions,
    port: number
  ): Promise<BrainStartResult> {
    this.stopping = false;

    const resolved = resolveBrainCommand({
      host: options.host,
      port,
      demoMode: options.demoMode,
      provider: options.provider,
      decider: options.decider,
      stt: options.stt,
      sttLanguage: options.sttLanguage,
      binOverride: options.binOverride
    });
    const pythonPath = resolvePythonExecutable(options.binOverride);
    const token = crypto.randomBytes(32).toString('hex');
    this.ownerToken = token;
    this.activePort = port;
    this.binPath = resolved.command;
    this.binSource = resolved.source;
    this.pythonPath = pythonPath;
    this.secretValues = [
      token,
      ...Object.entries(options.extraEnv ?? {})
        .filter(([k]) => APP_KEY_ENV_NAME_RE.test(k) || /KEY|TOKEN|SECRET|PASSWORD/i.test(k))
        .map(([, v]) => v)
    ];

    this.pushLog(`Spawning brain: ${resolved.label} ${resolved.args.join(' ')}`, options.onLog);

    const env = this.buildLaunchEnv(token, options.extraEnv);
    const child = spawn(resolved.command, resolved.args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.child = child;

    let spawnError: Error | null = null;
    child.on('error', (err) => {
      const enoent = (err as NodeJS.ErrnoException).code === 'ENOENT';
      const msg = enoent
        ? `Freefall brain executable not found (${resolved.command}). Install Python 3.11+ and run "pip install freefall", or set FREEFALL_BIN in Settings → General.`
        : `Spawn error: ${err.message}`;
      spawnError = new Error(msg);
      this.pushLog(msg, options.onLog);
    });

    this.attachLineReader(child.stdout, '', options.onLog);
    this.attachLineReader(child.stderr, '[stderr] ', options.onLog);

    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.activePort = null;
      }
      if (!this.stopping) {
        this.pushLog(`Brain exited unexpectedly (code=${code}, signal=${signal})`, options.onLog);
        options.onExit?.(code, signal);
      }
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (spawnError) {
        await this.stop();
        const errMsg = (spawnError as Error).message;
        throw new Error(`Could not launch brain (${resolved.label}): ${errMsg}`);
      }
      if (child.exitCode !== null) {
        const tail = this.getLogsTail(10).join('\n');
        await this.stop();
        throw new Error(
          `Brain exited with code ${child.exitCode} before listening on ${options.host}:${port}.\n${tail}`
        );
      }
      if (await checkTcpListening(options.host, port)) {
        this.pushLog(`Brain is listening on ${options.host}:${port}`, options.onLog);
        return {
          ownerToken: token,
          commandLabel: resolved.label,
          port,
          binPath: resolved.command,
          binSource: resolved.source,
          pythonPath
        };
      }
      await delay(POLL_INTERVAL_MS);
    }

    const tail = this.getLogsTail(10).join('\n');
    await this.stop();
    throw new Error(
      `Brain did not start listening on ${options.host}:${port} within 60 s.\n${tail}`
    );
  }

  async start(options: BrainLaunchOptions): Promise<BrainStartResult> {
    await this.stop();
    this.logs = [];

    const initialPort = await findAvailablePort(options.host, options.port);
    try {
      return await this.launchOnPort(options, initialPort);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/already in use|EADDRINUSE|WSAEADDRINUSE/i.test(message)) {
        const retryPort = await findAvailablePort(options.host, 0);
        this.pushLog(
          `Port ${initialPort} became busy before bind; retrying on ephemeral port ${retryPort}`,
          options.onLog
        );
        return await this.launchOnPort(options, retryPort);
      }
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    this.child = null;
    this.ownerToken = null;
    this.activePort = null;
    if (!child) return;

    try {
      child.stdin?.end();
      child.stdin?.destroy();
    } catch {
      // ignore
    }

    if (child.exitCode !== null) return;

    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    if (!exited && child.exitCode === null) {
      if (process.platform === 'win32' && child.pid) {
        await killProcessTree(child.pid);
      }
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore if already gone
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
