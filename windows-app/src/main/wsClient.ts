import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import {
  buildEnvelope,
  ClientStatePayload,
  CommandResultPayload,
  CommandsData,
  ConfirmReplyPayload,
  ConfirmRequestData,
  decodeMediaFrame,
  DisplayInfo,
  encodeMediaFrame,
  ErrorData,
  FrameMetaPayload,
  InputNackPayload,
  InputTextAppendPayload,
  LabelUpdatedData,
  LiveActivityData,
  LiveStartPayload,
  LiveStateData,
  LiveTranscriptData,
  MEDIA_KIND_AUDIO_IN,
  MEDIA_KIND_SCREEN_FRAME,
  MEDIA_KIND_VOICE_OUT,
  ProtocolMode,
  SafetyEventData,
  SayData,
  SessionCreatedData,
  SessionCreatePayload,
  TaskUpdatedData,
  WireCommand
} from './protocol';

export interface BrainEventCallbacks {
  onVerified: (info: SessionCreatedData) => void;
  onLabel: (data: LabelUpdatedData) => void;
  onSay: (data: SayData) => void;
  onTaskUpdated: (data: TaskUpdatedData) => void;
  onCommands: (data: CommandsData) => void;
  onSafetyEvent?: (
    type: 'computer.safety.started' | 'computer.safety.finished',
    data: SafetyEventData
  ) => void;
  onConfirmRequest: (data: ConfirmRequestData) => void;
  onLiveState: (data: LiveStateData) => void;
  onLiveTranscript: (data: LiveTranscriptData) => void;
  onLiveActivity: (data: LiveActivityData) => void;
  onVoiceOut: (pcm16: Buffer) => void;
  onError: (data: ErrorData) => void;
  onClose: (code: number, reason: string) => void;
  onExecuteCommand?: (
    cmd: WireCommand,
    mode: ProtocolMode
  ) => Promise<{ ok: boolean; error?: string; observed?: Record<string, unknown> }>;
  onLog?: (line: string) => void;
}

const OWNER_APP_ROLE = 'freefall owner app\n';
const OWNER_BRAIN_ROLE = 'freefall owner brain\n';
const SESSION_CREATED_TIMEOUT_MS = 10_000;
const PENDING_TEXT_TTL_MS = 30_000;
const MAX_PENDING_TEXTS = 10;

interface QueuedTextIntent {
  payload: InputTextAppendPayload;
  enqueuedAt: number;
}

function hmacHex(token: string, role: string, nonce: string): string {
  return crypto.createHmac('sha256', token).update(role + nonce).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

export class FreefallWsClient {
  private ws: WebSocket | null = null;
  private verified = false;
  private startMs = 0;
  private mediaSeq = 0;
  private expectedBrainProof: string | null = null;
  private mode: ProtocolMode = 'dry-run';
  private callbacks: BrainEventCallbacks;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private pendingTexts: QueuedTextIntent[] = [];

  constructor(callbacks: BrainEventCallbacks) {
    this.callbacks = callbacks;
  }

  /** Session-relative clock in seconds (always finite, >= 0). */
  now(): number {
    if (this.startMs === 0) return 0;
    return Math.max(0, (performance.now() - this.startMs) / 1000);
  }

  isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.verified;
  }

  getConnectionPhase(): 'closed' | 'connecting' | 'open' {
    if (this.isOpen()) return 'open';
    if (
      this.ws !== null &&
      (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)
    ) {
      return 'connecting';
    }
    return 'closed';
  }

  clearPendingTexts(): void {
    this.pendingTexts = [];
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private flushPendingTexts(): void {
    if (!this.isOpen() || !this.ws || this.pendingTexts.length === 0) return;
    const now = Date.now();
    const batch = this.pendingTexts.splice(0, this.pendingTexts.length);
    for (const item of batch) {
      if (now - item.enqueuedAt <= PENDING_TEXT_TTL_MS && this.isOpen() && this.ws) {
        this.ws.send(buildEnvelope('input.text.append', item.payload));
      }
    }
  }

  connect(options: {
    url: string;
    ownerToken: string | null;
    mode: ProtocolMode;
    allowDrive?: boolean;
    displays: DisplayInfo[];
  }): Promise<SessionCreatedData> {
    this.close({ preserveQueue: true });
    this.verified = false;
    this.startMs = performance.now();
    this.mediaSeq = 0;
    this.mode = options.mode;
    this.expectedBrainProof = null;
    const allowDrive = options.allowDrive === true;
    const driveConsent = allowDrive && options.mode === 'drive';

    return new Promise((resolve, reject) => {
      let settled = false;

      // Do NOT send an Origin header so the brain's origins=[None] check accepts us.
      const ws = new WebSocket(options.url, {
        handshakeTimeout: SESSION_CREATED_TIMEOUT_MS,
        perMessageDeflate: false
      });
      this.ws = ws;

      const failOnce = (err: Error) => {
        this.clearHandshakeTimer();
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      this.handshakeTimer = setTimeout(() => {
        if (!settled && !this.verified) {
          this.callbacks.onLog?.('Timed out waiting for session.created handshake (10 s).');
          failOnce(new Error('Timed out waiting for session.created handshake (10 s).'));
          try {
            ws.close(1008, 'session.created timeout');
          } catch {
            // ignore
          }
        }
      }, SESSION_CREATED_TIMEOUT_MS);

      ws.on('open', () => {
        const modes: ProtocolMode[] = allowDrive
          ? ['dry-run', 'guide', 'drive']
          : ['dry-run', 'guide'];
        const createData: SessionCreatePayload = {
          client: 'Freefall.windows-app/0.3',
          displays: options.displays,
          modes,
          mode: options.mode,
          input_backend: driveConsent ? 'sendinput' : 'dry-run',
          capabilities: ['live', 'voice.out'],
          drive_consent: driveConsent,
          capture: 'screen',
          confirmations: true,
          platform: 'windows'
        };

        if (options.ownerToken) {
          const nonce = crypto.randomBytes(24).toString('hex'); // 48 ASCII alnum chars
          createData.owner_nonce = nonce;
          createData.owner_proof = hmacHex(options.ownerToken, OWNER_APP_ROLE, nonce);
          this.expectedBrainProof = hmacHex(options.ownerToken, OWNER_BRAIN_ROLE, nonce);
        }

        this.callbacks.onLog?.('ws: send session.create');
        ws.send(buildEnvelope('session.create', createData));
      });

      ws.on('message', (raw, isBinary) => {
        if (isBinary) {
          if (!this.verified) return;
          const buf = Buffer.isBuffer(raw)
            ? raw
            : Array.isArray(raw)
              ? Buffer.concat(raw)
              : Buffer.from(raw);
          try {
            const decoded = decodeMediaFrame(buf);
            if (decoded.kind === MEDIA_KIND_VOICE_OUT && decoded.payload.length > 0) {
              this.callbacks.onVoiceOut(decoded.payload);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.callbacks.onLog?.(`Ignored invalid binary media frame: ${msg}`);
          }
          return;
        }

        let parsed: { type?: string; data?: Record<string, unknown> };
        try {
          parsed = JSON.parse(raw.toString('utf8'));
        } catch {
          this.callbacks.onLog?.('Ignored malformed JSON frame from brain');
          return;
        }
        if (!parsed || typeof parsed.type !== 'string' || typeof parsed.data !== 'object' || parsed.data === null) {
          return;
        }
        this.callbacks.onLog?.(
          parsed.type === 'error'
            ? `ws: recv error (${String(parsed.data.code ?? 'unknown')}: ${String(parsed.data.message ?? '')})`
            : `ws: recv ${parsed.type}`
        );

        // Block every brain event until session.created passes owner verification.
        if (!this.verified) {
          if (parsed.type !== 'session.created') {
            failOnce(new Error(`Unexpected pre-handshake event: ${parsed.type}`));
            ws.close(1008, 'handshake required');
            return;
          }
          const created = parsed.data as unknown as SessionCreatedData;
          if (this.expectedBrainProof !== null) {
            const actual = typeof created.owner_proof === 'string' ? created.owner_proof : '';
            if (!safeEqualHex(actual, this.expectedBrainProof)) {
              failOnce(new Error('Brain owner_proof verification failed. Refusing session.'));
              ws.close(1008, 'invalid owner proof');
              return;
            }
          }
          this.verified = true;
          this.expectedBrainProof = null;
          this.clearHandshakeTimer();
          this.callbacks.onVerified(created);
          this.flushPendingTexts();
          if (!settled) {
            settled = true;
            resolve(created);
          }
          return;
        }

        this.dispatchEvent(parsed.type, parsed.data);
      });

      ws.on('error', (err) => {
        this.callbacks.onLog?.(`WebSocket error: ${err.message}`);
        failOnce(new Error(`WebSocket error: ${err.message}`));
      });

      ws.on('close', (code, reasonBuf) => {
        const reason = reasonBuf.toString('utf8');
        if (this.ws === ws) {
          this.ws = null;
          this.verified = false;
        }
        if (!settled) {
          failOnce(new Error(`WebSocket closed before handshake (code=${code}${reason ? `: ${reason}` : ''})`));
        } else {
          this.callbacks.onClose(code, reason);
        }
      });
    });
  }

  private dispatchEvent(type: string, data: Record<string, unknown>): void {
    switch (type) {
      case 'computer.label.updated':
        this.callbacks.onLabel(data as unknown as LabelUpdatedData);
        break;
      case 'say':
        this.callbacks.onSay(data as unknown as SayData);
        break;
      case 'task.updated':
        this.callbacks.onTaskUpdated(data as unknown as TaskUpdatedData);
        break;
      case 'computer.commands': {
        const cmdData = data as unknown as CommandsData;
        this.callbacks.onCommands(cmdData);
        void this.handleCommands(cmdData.cmds || []);
        break;
      }
      case 'computer.safety.started':
      case 'computer.safety.finished':
        this.callbacks.onSafetyEvent?.(type, data as unknown as SafetyEventData);
        break;
      case 'confirm.request':
        this.callbacks.onConfirmRequest(data as unknown as ConfirmRequestData);
        break;
      case 'live.state':
        this.callbacks.onLiveState(data as unknown as LiveStateData);
        break;
      case 'live.transcript':
        this.callbacks.onLiveTranscript(data as unknown as LiveTranscriptData);
        break;
      case 'live.activity':
        this.callbacks.onLiveActivity(data as unknown as LiveActivityData);
        break;
      case 'error':
        this.clearPendingTexts();
        this.callbacks.onError(data as unknown as ErrorData);
        break;
      default:
        break;
    }
  }

  private async handleCommands(cmds: WireCommand[]): Promise<void> {
    if (cmds.length === 0) return;
    const results: CommandResultPayload[] = [];
    for (const cmd of cmds) {
      if (this.mode === 'drive' && this.callbacks.onExecuteCommand) {
        let res: { ok: boolean; error?: string; observed?: Record<string, unknown> };
        try {
          res = await this.callbacks.onExecuteCommand(cmd, this.mode);
        } catch (err) {
          res = {
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          };
        }
        const entry: CommandResultPayload = {
          cmd_id: cmd.cmd_id,
          ok: res.ok,
          at: this.now()
        };
        if (!res.ok) {
          entry.error =
            typeof res.error === 'string' && res.error.trim().length > 0
              ? res.error.trim()
              : 'Command execution failed';
        } else if (res.error) {
          entry.error = res.error;
        }
        if (res.observed) entry.observed = res.observed;
        results.push(entry);
        if (!res.ok) break;
      } else {
        results.push({
          cmd_id: cmd.cmd_id,
          ok: true,
          at: this.now(),
          observed: {
            via: this.mode === 'guide' ? 'noop' : 'dry-run',
            planned: [cmd.line]
          }
        });
      }
    }
    if (results.length > 0) {
      this.sendJson('computer.command.results', { results });
    }
  }

  sendClientState(state: ClientStatePayload): void {
    this.sendJson('client.state', state);
  }

  private sendJson(type: string, data: object): void {
    if (!this.isOpen() || !this.ws) return;
    if (type !== 'media.frame.meta') {
      this.callbacks.onLog?.(`ws: send ${type}`);
    }
    this.ws.send(buildEnvelope(type, data));
  }

  sendText(text: string, options?: { replay?: boolean }): boolean {
    if (!text.trim()) return false;
    const payload: InputTextAppendPayload = { text };
    if (options?.replay === true) {
      payload.replay = true;
    }
    if (this.isOpen() && this.ws) {
      this.ws.send(buildEnvelope('input.text.append', payload));
      return true;
    }
    const now = Date.now();
    this.pendingTexts = this.pendingTexts.filter((item) => now - item.enqueuedAt <= PENDING_TEXT_TTL_MS);
    if (this.pendingTexts.length >= MAX_PENDING_TEXTS) {
      this.pendingTexts.shift();
    }
    this.pendingTexts.push({ payload, enqueuedAt: now });
    return true;
  }

  sendAudioIn(pcm16: Buffer): void {
    if (!this.isOpen() || !this.ws || pcm16.length === 0) return;
    if (pcm16.length % 2 !== 0) {
      this.callbacks.onLog?.('Dropped odd-length PCM16 audio chunk');
      return;
    }
    this.mediaSeq = (this.mediaSeq + 1) >>> 0;
    const binary = encodeMediaFrame(MEDIA_KIND_AUDIO_IN, this.now(), this.mediaSeq, pcm16);
    this.ws.send(binary);
  }

  sendAudioEnd(): void {
    this.sendJson('input.audio.end', {});
  }

  sendLiveStart(options: { provider?: string | null; speak?: boolean } = {}): void {
    const payload: LiveStartPayload = {};
    if (options.provider) {
      payload.provider = options.provider;
    }
    payload.speak = options.speak === true;
    this.sendJson('live.start', payload);
  }

  sendLiveStop(): void {
    this.sendJson('live.stop', {});
  }

  sendConfirmReply(confirmId: string, approved: boolean): void {
    const payload: ConfirmReplyPayload = { confirm_id: confirmId, approved };
    this.sendJson('confirm.reply', payload);
  }

  sendInputNack(scope: InputNackPayload['scope'] = 'escape'): void {
    const payload: InputNackPayload = {
      scope,
      cmd_ids: [],
      released: []
    };
    this.sendJson('computer.input.nack', payload);
  }

  sendScreenFrame(params: {
    jpeg: Buffer;
    width: number;
    height: number;
    displayId: number;
    scale: number;
    capturedAt: number;
  }): void {
    if (!this.isOpen() || !this.ws) return;
    this.mediaSeq = (this.mediaSeq + 1) >>> 0;
    const seq = this.mediaSeq;
    const ts = Math.max(params.capturedAt, this.now());

    const binary = encodeMediaFrame(MEDIA_KIND_SCREEN_FRAME, ts, seq, params.jpeg);
    this.ws.send(binary);

    const meta: FrameMetaPayload = {
      seq,
      width: params.width,
      height: params.height,
      display: params.displayId,
      scale: params.scale,
      changed_rect: [],
      captured: Math.min(params.capturedAt, ts)
    };
    this.sendJson('media.frame.meta', meta);
  }

  close(options?: { preserveQueue?: boolean }): void {
    this.clearHandshakeTimer();
    if (!options?.preserveQueue) {
      this.clearPendingTexts();
    }
    const ws = this.ws;
    this.ws = null;
    this.verified = false;
    this.expectedBrainProof = null;
    if (ws) {
      ws.removeAllListeners();
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // ignore
      }
    }
  }
}
