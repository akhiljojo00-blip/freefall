import { ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export interface BrainLaunchOptions {
  host: string;
  port: number;
  demoMode: boolean;
  provider?: string;
  decider?: string;
  stt?: string;
  binOverride?: string;
  extraEnv?: Record<string, string>;
  onLog?: (line: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface ResolvedBrainCommand {
  command: string;
  args: string[];
  label: string;
}

export interface ResolvedExecutable {
  command: string;
  baseArgs: string[];
  label: string;
}

const START_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 200;
const MAX_LOG_LINES = 200;

export function isExecutableFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(exeName: string): string | null {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, exeName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function parsePythonDirVersion(dirName: string): number {
  const match = /^Python(\d+)$/i.exec(dirName);
  if (!match) return -1;
  return Number.parseInt(match[1], 10);
}

function findRepoVenvFile(relativeWin: string[]): string | null {
  // Check relative to compiled dist/main (windows-app/dist/main -> repo root)
  // and relative to cwd (windows-app -> repo root).
  const candidateRoots = [
    path.resolve(__dirname, '..', '..', '..'),
    path.resolve(process.cwd(), '..'),
    process.cwd()
  ];
  for (const root of candidateRoots) {
    const candidate = path.join(root, '.venv', ...relativeWin);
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
    .filter((item) => item.version >= 0 && isExecutableFile(item.exe))
    .sort((a, b) => b.version - a.version);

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
  const override = (binOverride || process.env.FREEFALL_BIN || '').trim();
  if (override) {
    if (/[\0\r\n]/.test(override)) {
      throw new Error('Invalid FREEFALL_BIN path: contains control characters.');
    }
    if (!isExecutableFile(override)) {
      throw new Error(`Configured FREEFALL_BIN path does not exist or is not a file: ${override}`);
    }
    if (override.toLowerCase().endsWith('.py')) {
      const py = findRepoVenvFile(['Scripts', 'python.exe']) || findInPath('python.exe') || 'python';
      return {
        command: py,
        baseArgs: ['-B', override],
        label: `${py} -B ${override}`
      };
    }
    return {
      command: override,
      baseArgs: [],
      label: override
    };
  }

  if (process.platform === 'win32') {
    const venvExe = findRepoVenvFile(['Scripts', 'freefall.exe']);
    if (venvExe) {
      return { command: venvExe, baseArgs: [], label: venvExe };
    }
  } else {
    const venvBin = findRepoVenvFile(['bin', 'freefall']);
    if (venvBin) {
      return { command: venvBin, baseArgs: [], label: venvBin };
    }
  }

  const onPath = findInPath(process.platform === 'win32' ? 'freefall.exe' : 'freefall');
  if (onPath) {
    return { command: onPath, baseArgs: [], label: onPath };
  }

  if (process.platform === 'win32') {
    const appDataExe = findAppDataFreefallExe();
    if (appDataExe) {
      return { command: appDataExe, baseArgs: [], label: appDataExe };
    }
  }

  const pythonFallback =
    findRepoVenvFile(['Scripts', 'python.exe']) ||
    findInPath('python.exe') ||
    findInPath('python') ||
    'python';
  return {
    command: pythonFallback,
    baseArgs: ['-B', '-m', 'freefall.cli'],
    label: `${pythonFallback} -B -m freefall.cli`
  };
}

/**
 * Resolve the Python interpreter corresponding to the active Freefall environment
 * (used for the Drive mode Windows input worker).
 */
export function resolvePythonExecutable(binOverride?: string): string {
  const override = (binOverride || process.env.FREEFALL_BIN || '').trim();
  if (override && isExecutableFile(override)) {
    const siblingPy = path.join(path.dirname(override), 'python.exe');
    if (isExecutableFile(siblingPy)) return siblingPy;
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
  binOverride?: string;
}): ResolvedBrainCommand {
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

  const exe = resolveFreefallExecutable(options.binOverride);
  return {
    command: exe.command,
    args: [...exe.baseArgs, ...serveArgs],
    label: exe.label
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class BrainManager {
  private child: ChildProcess | null = null;
  private ownerToken: string | null = null;
  private logs: string[] = [];
  private stopping = false;

  getOwnerToken(): string | null {
    return this.ownerToken;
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
    this.logs.push(trimmed);
    if (this.logs.length > MAX_LOG_LINES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    }
    onLog?.(trimmed);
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

  async start(options: BrainLaunchOptions): Promise<{ ownerToken: string; commandLabel: string }> {
    await this.stop();
    this.logs = [];
    this.stopping = false;

    const alreadyListening = await checkTcpListening(options.host, options.port);
    if (alreadyListening) {
      throw new Error(
        `Port ${options.host}:${options.port} is already in use. Close the existing Freefall brain or pick another port.`
      );
    }

    const resolved = resolveBrainCommand({
      host: options.host,
      port: options.port,
      demoMode: options.demoMode,
      provider: options.provider,
      decider: options.decider,
      stt: options.stt,
      binOverride: options.binOverride
    });
    const token = crypto.randomBytes(32).toString('hex');
    this.ownerToken = token;

    this.pushLog(`Spawning brain: ${resolved.label} ${resolved.args.join(' ')}`, options.onLog);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(options.extraEnv ?? {}),
      FREEFALL_EXIT_WITH_APP: '1',
      FREEFALL_OWNER_TOKEN: token,
      PYTHONUNBUFFERED: '1'
    };

    const child = spawn(resolved.command, resolved.args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.child = child;

    let spawnError: Error | null = null;
    child.on('error', (err) => {
      spawnError = err;
      this.pushLog(`Spawn error: ${err.message}`, options.onLog);
    });

    this.attachLineReader(child.stdout, '', options.onLog);
    this.attachLineReader(child.stderr, '[stderr] ', options.onLog);

    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null;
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
          `Brain exited with code ${child.exitCode} before listening on ${options.host}:${options.port}.\n${tail}`
        );
      }
      if (await checkTcpListening(options.host, options.port)) {
        this.pushLog(`Brain is listening on ${options.host}:${options.port}`, options.onLog);
        return { ownerToken: token, commandLabel: resolved.label };
      }
      await delay(POLL_INTERVAL_MS);
    }

    const tail = this.getLogsTail(10).join('\n');
    await this.stop();
    throw new Error(
      `Brain did not start listening on ${options.host}:${options.port} within 60 s.\n${tail}`
    );
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    this.child = null;
    this.ownerToken = null;
    if (!child) return;

    try {
      child.stdin?.end();
      child.stdin?.destroy();
    } catch {
      // ignore
    }

    if (child.exitCode !== null) return;

    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    if (!exited && child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore if already gone
      }
    }
  }
}
