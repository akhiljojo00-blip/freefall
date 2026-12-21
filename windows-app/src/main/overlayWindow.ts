import { BrowserWindow, screen } from 'electron';
import path from 'node:path';
import type { ActionSpeed } from '../shared/ipcTypes';

export interface OverlayAction {
  kind: 'click' | 'double' | 'right' | 'move' | 'drag' | 'type' | 'key' | 'point' | 'caption' | 'clear';
  /** Normalized or frame-space X coordinate (0..frameWidth). */
  x?: number;
  /** Normalized or frame-space Y coordinate (0..frameHeight). */
  y?: number;
  /** Target end X for drag/glide. */
  toX?: number;
  /** Target end Y for drag/glide. */
  toY?: number;
  /** Caption text shown in the frosted step pill. */
  label?: string;
  /** Action speed controls glide/linger duration. */
  speed?: ActionSpeed;
}

export interface FrameToOverlayMapping {
  frameWidth: number;
  frameHeight: number;
  displayWidth: number;
  displayHeight: number;
  originX: number;
  originY: number;
}

export interface OverlayPoint {
  x: number;
  y: number;
}

/**
 * Pure helper mapping frame-pixel coordinates into overlay-local DIP coordinates
 * for the target display. Clamped safely to display bounds.
 */
export function mapFramePointToOverlay(
  fx: number,
  fy: number,
  mapping: FrameToOverlayMapping
): OverlayPoint {
  const fw = Number.isFinite(mapping.frameWidth) && mapping.frameWidth > 0 ? mapping.frameWidth : 1;
  const fh = Number.isFinite(mapping.frameHeight) && mapping.frameHeight > 0 ? mapping.frameHeight : 1;
  const dw = Number.isFinite(mapping.displayWidth) && mapping.displayWidth > 0 ? mapping.displayWidth : fw;
  const dh = Number.isFinite(mapping.displayHeight) && mapping.displayHeight > 0 ? mapping.displayHeight : fh;

  const clampedFx = Math.max(0, Math.min(fw, Number.isFinite(fx) ? fx : 0));
  const clampedFy = Math.max(0, Math.min(fh, Number.isFinite(fy) ? fy : 0));

  return {
    x: Math.round((clampedFx / fw) * dw),
    y: Math.round((clampedFy / fh) * dh)
  };
}

/**
 * Pure parser converting a Freefall command line into an overlay annotation.
 * Supports click, double, right, move, drag, point, type, and key.
 */
export function parseOverlayActionFromLine(
  line: string,
  mapping: FrameToOverlayMapping,
  speed: ActionSpeed = 'balanced'
): OverlayAction | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  // Match: click 120 340 [optional ...]
  const coordMatch = /^(click|double|double_click|right|right_click|move|hover|point)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)(?:\s+(.*))?$/i.exec(
    trimmed
  );
  if (coordMatch) {
    const rawVerb = coordMatch[1].toLowerCase();
    const rawX = Number(coordMatch[2]);
    const rawY = Number(coordMatch[3]);
    const rest = (coordMatch[4] ?? '').trim().replace(/^["']|["']$/g, '');
    const pt = mapFramePointToOverlay(rawX, rawY, mapping);

    let kind: OverlayAction['kind'] = 'click';
    let defaultLabel = 'Click';
    if (rawVerb.startsWith('double')) {
      kind = 'double';
      defaultLabel = 'Double-click';
    } else if (rawVerb.startsWith('right')) {
      kind = 'right';
      defaultLabel = 'Right-click';
    } else if (rawVerb === 'move' || rawVerb === 'hover') {
      kind = 'move';
      defaultLabel = 'Move pointer';
    } else if (rawVerb === 'point') {
      kind = 'point';
      defaultLabel = 'Look here';
    }

    return {
      kind,
      x: pt.x,
      y: pt.y,
      label: rest || defaultLabel,
      speed
    };
  }

  // Match: drag x1 y1 x2 y2
  const dragMatch = /^drag\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/i.exec(
    trimmed
  );
  if (dragMatch) {
    const start = mapFramePointToOverlay(Number(dragMatch[1]), Number(dragMatch[2]), mapping);
    const end = mapFramePointToOverlay(Number(dragMatch[3]), Number(dragMatch[4]), mapping);
    return {
      kind: 'drag',
      x: start.x,
      y: start.y,
      toX: end.x,
      toY: end.y,
      label: 'Drag',
      speed
    };
  }

  // Match: point "..." (label-only guide hint)
  const pointTextMatch = /^point\s+["']([^"']+)["']/i.exec(trimmed);
  if (pointTextMatch) {
    return {
      kind: 'caption',
      label: pointTextMatch[1].slice(0, 120),
      speed
    };
  }

  // Match: type "..."
  const typeMatch = /^type\s+["']([^"']+)["']/i.exec(trimmed);
  if (typeMatch) {
    const snippet = typeMatch[1].length > 36 ? `${typeMatch[1].slice(0, 36)}…` : typeMatch[1];
    return {
      kind: 'type',
      label: `Typing "${snippet}"`,
      speed
    };
  }

  // Match: press <key> / key <key>
  const keyMatch = /^(?:press|key)\s+(\S+)/i.exec(trimmed);
  if (keyMatch) {
    return {
      kind: 'key',
      label: `Key: ${keyMatch[1]}`,
      speed
    };
  }

  // Match: open <app>
  const openMatch = /^open\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(trimmed);
  if (openMatch) {
    const appName = (openMatch[1] ?? openMatch[2] ?? openMatch[3] ?? '').trim();
    return {
      kind: 'caption',
      label: `Opening ${appName}`,
      speed
    };
  }

  return null;
}

const OVERLAY_HIDE_DELAY_MS = 1800;

export class OverlayWindowManager {
  private win: BrowserWindow | null = null;
  private enabled = true;
  private hideTimer: NodeJS.Timeout | null = null;
  private onLog?: (line: string) => void;

  constructor(onLog?: (line: string) => void) {
    this.onLog = onLog;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.clearAndHide();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private clearHideTimer(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }

  private ensureWindow(): BrowserWindow | null {
    if (!this.enabled) return null;
    const primary = screen.getPrimaryDisplay();
    const bounds = primary.bounds;

    if (this.win && !this.win.isDestroyed()) {
      const cur = this.win.getBounds();
      if (
        cur.x !== bounds.x ||
        cur.y !== bounds.y ||
        cur.width !== bounds.width ||
        cur.height !== bounds.height
      ) {
        this.win.setBounds(bounds);
      }
      return this.win;
    }

    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      ...(process.platform === 'win32' ? { type: 'toolbar' as const } : {}),
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => {
      event.preventDefault();
    });
    win.setIgnoreMouseEvents(true, { forward: true });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    win.on('closed', () => {
      if (this.win === win) {
        this.win = null;
      }
    });

    const overlayHtml = path.join(__dirname, '../renderer/overlay.html');
    void win.loadFile(overlayHtml).catch((err) => {
      this.onLog?.(`[overlay] Failed to load overlay.html: ${err instanceof Error ? err.message : String(err)}`);
    });

    this.win = win;
    return win;
  }

  showAction(action: OverlayAction): void {
    if (!this.enabled) return;
    if (action.kind === 'clear') {
      this.clearAndHide();
      return;
    }
    const win = this.ensureWindow();
    if (!win || win.isDestroyed()) return;

    this.clearHideTimer();
    if (!win.isVisible()) {
      win.showInactive();
    }
    win.webContents.send('freefall:overlay-action', action);

    const lingerMs = action.speed === 'watch' ? 2800 : action.speed === 'fast' ? 900 : OVERLAY_HIDE_DELAY_MS;
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.send('freefall:overlay-action', { kind: 'clear' });
        this.win.hide();
      }
    }, lingerMs);
  }

  showFromCommandLine(
    line: string,
    frameWidth: number,
    frameHeight: number,
    speed: ActionSpeed = 'balanced'
  ): void {
    if (!this.enabled) return;
    const primary = screen.getPrimaryDisplay();
    const action = parseOverlayActionFromLine(
      line,
      {
        frameWidth,
        frameHeight,
        displayWidth: primary.bounds.width,
        displayHeight: primary.bounds.height,
        originX: primary.bounds.x,
        originY: primary.bounds.y
      },
      speed
    );
    if (action) {
      this.showAction(action);
    }
  }

  clearAndHide(): void {
    this.clearHideTimer();
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send('freefall:overlay-action', { kind: 'clear' });
      this.win.hide();
    }
  }

  destroy(): void {
    this.clearHideTimer();
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }
}
