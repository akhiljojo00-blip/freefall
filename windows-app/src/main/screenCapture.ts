import { desktopCapturer, screen } from 'electron';
import type { CaptureQuality, CaptureScope } from '../shared/ipcTypes';

export interface CapturedFrame {
  jpeg: Buffer;
  width: number;
  height: number;
  displayId: number;
  electronDisplayId: number;
  displayBounds: Electron.Rectangle;
  displayScaleFactor: number;
  scale: number;
  capturedAt: number;
}

export const CAPTURE_QUALITY_PRESETS: Record<CaptureQuality, { maxEdge: number; quality: number }> = {
  fast: { maxEdge: 960, quality: 60 },
  balanced: { maxEdge: 1280, quality: 70 },
  sharp: { maxEdge: 1920, quality: 80 }
};

const CAPTURE_INTERVAL_MS = 1000;
const HEARTBEAT_INTERVAL_MS = 4000;

/**
 * Fast sampled fingerprint (64 evenly spaced bytes + length) to detect whether
 * a JPEG frame changed meaningfully without expensive full-pixel decoding.
 */
export function frameSignature(jpeg: Buffer): string {
  const len = jpeg.length;
  if (len === 0) return '0:';
  const samples = 64;
  const step = Math.max(1, Math.floor(len / samples));
  let hash = 2166136261;
  for (let i = 0; i < len; i += step) {
    hash ^= jpeg[i];
    hash = Math.imul(hash, 16777619);
  }
  return `${len}:${(hash >>> 0).toString(16)}`;
}

/**
 * Pure frame-deduplication check: sends immediately when no previous frame exists,
 * when the JPEG content changed, or when the active-task heartbeat elapsed.
 */
export function shouldSendFrame(
  prevSig: string | null,
  nextSig: string,
  lastSentAtMs: number,
  nowMs: number,
  heartbeatMs = HEARTBEAT_INTERVAL_MS
): boolean {
  if (prevSig === null) return true;
  if (prevSig !== nextSig) return true;
  return nowMs - lastSentAtMs >= heartbeatMs;
}

/**
 * Privacy-first screen capture controller.
 * - Never captures on startup or while idle (strictly 0 frames when stopped).
 * - Sends changed frames only (+ low heartbeat during active tasks).
 * - Supports Capture Scope (full primary screen vs active window) and Quality presets.
 */
export class ScreenCaptureService {
  private timer: NodeJS.Timeout | null = null;
  private active = false;
  private busy = false;
  private lastSig: string | null = null;
  private lastSentAtMs = 0;
  private scope: CaptureScope = 'screen';
  private quality: CaptureQuality = 'balanced';
  private onStateChange: (capturing: boolean) => void;
  private onFrame: (frame: CapturedFrame) => void;
  private getClock: () => number;
  private onError: (message: string) => void;

  constructor(options: {
    getClock: () => number;
    onFrame: (frame: CapturedFrame) => void;
    onStateChange: (capturing: boolean) => void;
    onError: (message: string) => void;
  }) {
    this.getClock = options.getClock;
    this.onFrame = options.onFrame;
    this.onStateChange = options.onStateChange;
    this.onError = options.onError;
  }

  configure(options: { scope?: CaptureScope; quality?: CaptureQuality }): void {
    if (options.scope) this.scope = options.scope;
    if (options.quality && options.quality in CAPTURE_QUALITY_PRESETS) {
      this.quality = options.quality;
    }
  }

  isCapturing(): boolean {
    return this.active;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.lastSig = null;
    this.lastSentAtMs = 0;
    this.onStateChange(true);
    void this.captureOnce();
    this.timer = setInterval(() => {
      void this.captureOnce();
    }, CAPTURE_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.lastSig = null;
    this.lastSentAtMs = 0;
    if (this.active) {
      this.active = false;
      this.onStateChange(false);
    }
  }

  async captureProbeFrame(targetDisplayId?: number): Promise<CapturedFrame> {
    const frame = await this.grabFrame(targetDisplayId);
    if (!frame || frame.jpeg.length === 0) {
      throw new Error('Screen capture returned no valid screen source or empty frame.');
    }
    return frame;
  }

  private async grabFrame(targetDisplayId?: number): Promise<CapturedFrame | null> {
    const preset = CAPTURE_QUALITY_PRESETS[this.quality] ?? CAPTURE_QUALITY_PRESETS.balanced;
    const allDisplays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    const target =
      (targetDisplayId !== undefined
        ? allDisplays.find((d) => d.id === targetDisplayId)
        : undefined) ?? primary;

    const physW = Math.round(target.size.width * target.scaleFactor);
    const physH = Math.round(target.size.height * target.scaleFactor);
    const scale = Math.min(1, preset.maxEdge / Math.max(physW, physH, 1));
    const targetW = Math.max(1, Math.round(physW * scale));
    const targetH = Math.max(1, Math.round(physH * scale));

    const capturedAt = this.getClock();

    if (this.scope === 'window' && targetDisplayId === undefined) {
      const winSources = await desktopCapturer.getSources({
        types: ['window'],
        thumbnailSize: { width: targetW, height: targetH }
      });
      const candidate = winSources.find(
        (s) =>
          s.name &&
          !/^freefall(\s+settings)?$/i.test(s.name.trim()) &&
          s.thumbnail.getSize().width > 0 &&
          s.thumbnail.getSize().height > 0
      );
      if (candidate) {
        const image = candidate.thumbnail;
        const size = image.getSize();
        const jpeg = image.toJPEG(preset.quality);
        if (jpeg.length > 0) {
          return {
            jpeg,
            width: size.width,
            height: size.height,
            displayId: 1,
            electronDisplayId: primary.id,
            displayBounds: primary.bounds,
            displayScaleFactor: primary.scaleFactor,
            scale: 1,
            capturedAt
          };
        }
      }
      // Fallback to primary screen if no suitable window source is available.
    }

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: targetW, height: targetH }
    });

    if (sources.length === 0) return null;

    const targetIdStr = String(target.id);
    const matchedSource =
      sources.find((s) => s.display_id === targetIdStr) ?? sources[0];
    const matchedDisplay =
      allDisplays.find((d) => String(d.id) === matchedSource.display_id) ?? target;

    const image = matchedSource.thumbnail;
    const size = image.getSize();
    if (size.width === 0 || size.height === 0) return null;

    const jpeg = image.toJPEG(preset.quality);
    if (jpeg.length === 0) return null;

    return {
      jpeg,
      width: size.width,
      height: size.height,
      displayId: 1,
      electronDisplayId: matchedDisplay.id,
      displayBounds: matchedDisplay.bounds,
      displayScaleFactor: matchedDisplay.scaleFactor,
      scale: 1,
      capturedAt
    };
  }

  private async captureOnce(): Promise<void> {
    if (!this.active || this.busy) return;
    this.busy = true;
    try {
      const frame = await this.grabFrame();
      if (!this.active || !frame) return;
      const sig = frameSignature(frame.jpeg);
      const nowMs = Date.now();
      if (!shouldSendFrame(this.lastSig, sig, this.lastSentAtMs, nowMs)) {
        return;
      }
      this.lastSig = sig;
      this.lastSentAtMs = nowMs;
      this.onFrame(frame);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.onError(`Screen capture failed: ${message}`);
    } finally {
      this.busy = false;
    }
  }
}
