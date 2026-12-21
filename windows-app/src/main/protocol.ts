/**
 * Strict Freefall protocol v1 types & binary media codec.
 * Mirrors protocol/freefall-protocol.v1.json (additionalProperties: false everywhere).
 */

export const MEDIA_HEADER_BYTES = 13;

export const MEDIA_KIND_SCREEN_FRAME = 1;
export const MEDIA_KIND_AUDIO_IN = 2;
export const MEDIA_KIND_VOICE_OUT = 3;

export type MediaKind =
  | typeof MEDIA_KIND_SCREEN_FRAME
  | typeof MEDIA_KIND_AUDIO_IN
  | typeof MEDIA_KIND_VOICE_OUT;

export type ProtocolMode = 'dry-run' | 'background' | 'drive' | 'guide';

export interface DisplayInfo {
  id: number;
  width_pt: number;
  height_pt: number;
  scale: number;
  origin: [number, number];
}

export interface SessionCreatePayload {
  client?: string;
  displays?: DisplayInfo[];
  modes: ProtocolMode[];
  mode: ProtocolMode;
  input_backend?: string;
  target_app?: string | null;
  capabilities?: string[];
  drive_consent?: boolean;
  capture?: 'screen' | 'app';
  confirmations?: boolean;
  platform?: 'macos' | 'windows' | 'linux';
  app_notes?: boolean;
  owner_nonce?: string;
  owner_proof?: string;
}

export interface InputTextAppendPayload {
  text: string;
  routine_only?: boolean;
  replay?: boolean;
  spoken?: boolean;
}

export interface LiveStartPayload {
  provider?: string | null;
  speak?: boolean | null;
}

export interface ConfirmReplyPayload {
  confirm_id: string;
  approved: boolean;
}

export interface CommandResultPayload {
  cmd_id: string;
  ok: boolean;
  at: number;
  error?: string;
  observed?: Record<string, unknown>;
}

export interface CommandResultsPayload {
  results: CommandResultPayload[];
}

export interface InputNackPayload {
  scope: 'user-input' | 'escape' | 'permission';
  cmd_ids: string[];
  released: string[];
}

export interface FrameMetaPayload {
  seq: number;
  width?: number;
  height?: number;
  display?: number;
  scale?: number;
  changed_rect?: number[];
  region?: [number, number, number, number];
  windows?: number;
  captured?: number;
}

export interface ClientStatePayload {
  held: string[];
  frontmost_app?: string | null;
  frontmost_bundle?: string | null;
  pointer: { x: number; y: number };
  drive_consent?: boolean;
  ax_focus?: {
    role: string;
    title: string;
    context?: string;
    after_cmd?: string;
  };
  frames_held?: string;
  frames_held_since?: number;
}

export interface Envelope<T extends Record<string, unknown> = Record<string, unknown>> {
  type: string;
  id?: string;
  session?: string | null;
  ts?: number;
  data: T;
}

export interface SessionCreatedData {
  session: string;
  brain: string;
  provider?: string | null;
  decider?: string | null;
  stt?: string | null;
  routines?: boolean;
  voice_local?: boolean;
  owner_proof?: string;
}

export interface LabelUpdatedData {
  label: string;
  detail?: string;
}

export interface SayData {
  text: string;
}

export interface WireCommand {
  cmd_id: string;
  line: string;
  seq?: number;
  frame_seq?: number;
  mode?: ProtocolMode;
  target?: { x: number; y: number; display?: number };
  element?: { table: string; n: number };
  ax_only?: boolean;
  image?: { png: string; width?: number; height?: number };
}

export interface CommandsData {
  cmds: WireCommand[];
  turn?: string;
  frame_seq?: number;
}

export interface ConfirmRequestData {
  confirm_id: string;
  cmd_id?: string | null;
  summary: string;
  countdown_s: number;
}

export interface TaskUpdatedData {
  task_id: number | string;
  state: 'active' | 'queued' | 'done' | 'stopped';
  title: string;
  notes?: string[] | string;
  origin?: 'user' | 'model';
}

export interface LiveStateData {
  on: boolean;
  provider?: string | null;
  fps?: number | null;
  audio_rate?: number;
  error?: string;
}

export interface LiveTranscriptData {
  role: 'user' | 'agent';
  text: string;
  final?: boolean;
}

export interface LiveActivityData {
  who: 'user' | 'agent';
  active: boolean;
  interrupted?: boolean;
}

export interface SafetyEventData {
  cmd_id: string;
  risk?: number | null;
  outcome?: 'allow' | 'confirm' | 'block';
  reason?: string | null;
  target?: { x: number; y: number; display?: number };
  frame_seq?: number;
  withdrawn?: boolean;
}

export interface ErrorData {
  code: string;
  message: string;
  speech_fallback?: boolean;
}

function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * Strip keys whose value is `undefined` recursively so serialized JSON strictly satisfies
 * `additionalProperties: false` and never sends unexpected properties.
 */
export function buildEnvelope(type: string, data: object): string {
  const clean = stripUndefined(data) as Record<string, unknown>;
  const envelope: Envelope = { type, data: clean };
  return JSON.stringify(envelope);
}

/**
 * Encode a 13-byte big-endian `>BdI` media header followed by raw payload bytes.
 * kind: uint8, ts: float64 BE (>= 0), seq: uint32 BE.
 */
export function encodeMediaFrame(
  kind: MediaKind,
  ts: number,
  seq: number,
  payload: Buffer
): Buffer {
  if (!Number.isFinite(ts) || ts < 0) {
    throw new Error(`Invalid media timestamp: ${ts}`);
  }
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff) {
    throw new Error(`Invalid media sequence: ${seq}`);
  }
  const header = Buffer.allocUnsafe(MEDIA_HEADER_BYTES);
  header.writeUInt8(kind, 0);
  header.writeDoubleBE(ts, 1);
  header.writeUInt32BE(seq >>> 0, 9);
  return Buffer.concat([header, payload]);
}

/**
 * Decode a 13-byte big-endian `>BdI` media header and payload slice.
 */
export function decodeMediaFrame(frame: Buffer): {
  kind: number;
  ts: number;
  seq: number;
  payload: Buffer;
} {
  if (frame.length < MEDIA_HEADER_BYTES) {
    throw new Error(`Media frame too short: ${frame.length} bytes`);
  }
  return {
    kind: frame.readUInt8(0),
    ts: frame.readDoubleBE(1),
    seq: frame.readUInt32BE(9),
    payload: frame.subarray(MEDIA_HEADER_BYTES)
  };
}
