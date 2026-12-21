import { desktopCapturer, screen } from 'electron';

export interface CapturedFrame {
  jpeg: Buffer;
  width: number;
  height: number;
  displayId: number;
  scale: number;
  capturedAt: number;
}

const MAX_EDGE_PX = 1920;
const CAPTURE_INTERVAL_MS = 1000;

/**
 * Privacy-first screen capture controller.
 * Never captures on startup or while idle; only runs while an active task is executing.
 */
export class ScreenCaptureService {
  private timer: NodeJS.Timeout | null = null;
  private active = false;
  private busy = false;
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

  isCapturing(): boolean {
    return this.active;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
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
    if (this.active) {
      this.active = false;
      this.onStateChange(false);
    }
  }

  private async captureOnce(): Promise<void> {
    if (!this.active || this.busy) return;
    this.busy = true;
    try {
      const primary = screen.getPrimaryDisplay();
      const physW = Math.round(primary.size.width * primary.scaleFactor);
      const physH = Math.round(primary.size.height * primary.scaleFactor);
      const scale = Math.min(1, MAX_EDGE_PX / Math.max(physW, physH, 1));
      const targetW = Math.max(1, Math.round(physW * scale));
      const targetH = Math.max(1, Math.round(physH * scale));

      const capturedAt = this.getClock();
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: targetW, height: targetH }
      });

      if (!this.active || sources.length === 0) return;

      const source = sources[0];
      const image = source.thumbnail;
      const size = image.getSize();
      if (size.width === 0 || size.height === 0) return;

      const jpeg = image.toJPEG(75);
      if (!this.active) return;

      this.onFrame({
        jpeg,
        width: size.width,
        height: size.height,
        displayId: 1,
        scale: 1,
        capturedAt
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.onError(`Screen capture failed: ${message}`);
    } finally {
      this.busy = false;
    }
  }
}
