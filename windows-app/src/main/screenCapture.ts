import { desktopCapturer, screen } from 'electron';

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

  async captureProbeFrame(targetDisplayId?: number): Promise<CapturedFrame> {
    const frame = await this.grabFrame(targetDisplayId);
    if (!frame || frame.jpeg.length === 0) {
      throw new Error('Screen capture returned no valid screen source or empty frame.');
    }
    return frame;
  }

  private async grabFrame(targetDisplayId?: number): Promise<CapturedFrame | null> {
    const allDisplays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    const target =
      (targetDisplayId !== undefined
        ? allDisplays.find((d) => d.id === targetDisplayId)
        : undefined) ?? primary;

    const physW = Math.round(target.size.width * target.scaleFactor);
    const physH = Math.round(target.size.height * target.scaleFactor);
    const scale = Math.min(1, MAX_EDGE_PX / Math.max(physW, physH, 1));
    const targetW = Math.max(1, Math.round(physW * scale));
    const targetH = Math.max(1, Math.round(physH * scale));

    const capturedAt = this.getClock();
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

    const jpeg = image.toJPEG(75);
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
      this.onFrame(frame);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.onError(`Screen capture failed: ${message}`);
    } finally {
      this.busy = false;
    }
  }
}
