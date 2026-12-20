import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import {
  buildEnvelope,
  CommandResultPayload,
  CommandsData,
  ConfirmReplyPayload,
  ConfirmRequestData,
  DisplayInfo,
  encodeMediaFrame,
  ErrorData,
  FrameMetaPayload,
  InputNackPayload,
  InputTextAppendPayload,
  LabelUpdatedData,
  MEDIA_KIND_SCREEN_FRAME,
  ProtocolMode,
  SayData,
  SessionCreatedData,
  SessionCreatePayload,
  TaskUpdatedData
} from './protocol';

export interface BrainEventCallbacks {
  onVerified: (info: SessionCreatedData) => void;
  onLabel: (data: LabelUpdatedData) => void;
  onSay: (data: SayData) => void;
  onTaskUpdated: (data: TaskUpdatedData) => void;
  onCommands: (data: CommandsData) => void;
  onConfirmRequest: (data: ConfirmRequestData) => void;
  onError: (data: ErrorData) => void;
  onClose: (code: number, reason: string) => void;
  onLog?: (line: string) => void;
}

const OWNER_APP_ROLE = 'freefall owner app\n';
const OWNER_BRAIN_ROLE = 'freefall owner brain\n';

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

  connect(options: {
    url: string;
    ownerToken: string | null;
    mode: ProtocolMode;
    displays: DisplayInfo[];
  }): Promise<SessionCreatedData> {
    this.close();
    this.verified = false;
    this.startMs = performance.now();
    this.mediaSeq = 0;
    this.mode = options.mode;
    this.expectedBrainProof = null;

    return new Promise((resolve, reject) => {
      let settled = false;

      // Do NOT send an Origin header so the brain's origins=[None] check accepts us.
      const ws = new WebSocket(options.url, {
        handshakeTimeout: 10_000,
        perMessageDeflate: false
      });
      this.ws = ws;

      const failOnce = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      ws.on('open', () => {
        const createData: SessionCreatePayload = {
          client: 'Freefall.windows-app/0.1',
          displays: options.displays,
          modes: ['dry-run', 'guide'],
          mode: options.mode,
          input_backend: 'dry-run',
          capabilities: [],
          drive_consent: false,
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

        ws.send(buildEnvelope('session.create', createData));
      });

      ws.on('message', (raw, isBinary) => {
        if (isBinary) {
          // Binary voice_out frames will be handled in Milestone 2.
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
          this.callbacks.onVerified(created);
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
        // Milestone 1 supports dry-run and guide only: acknowledge without posting OS input.
        const results: CommandResultPayload[] = (cmdData.cmds || []).map((cmd) => ({
          cmd_id: cmd.cmd_id,
          ok: true,
          at: this.now(),
          observed: {
            via: this.mode === 'guide' ? 'noop' : 'dry-run',
            planned: [cmd.line]
          }
        }));
        if (results.length > 0) {
          this.sendJson('computer.command.results', { results });
        }
        break;
      }
      case 'confirm.request':
        this.callbacks.onConfirmRequest(data as unknown as ConfirmRequestData);
        break;
      case 'error':
        this.callbacks.onError(data as unknown as ErrorData);
        break;
      default:
        // Other v1 events (clock.report, computer.safety.*, etc.) are ignored in Milestone 1 UI.
        break;
    }
  }

  private sendJson(type: string, data: object): void {
    if (!this.isOpen() || !this.ws) return;
    this.ws.send(buildEnvelope(type, data));
  }

  sendText(text: string): void {
    const payload: InputTextAppendPayload = { text };
    this.sendJson('input.text.append', payload);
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

  close(): void {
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
