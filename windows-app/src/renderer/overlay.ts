interface OverlayAction {
  kind: 'click' | 'double' | 'right' | 'move' | 'drag' | 'type' | 'key' | 'point' | 'caption' | 'clear';
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  label?: string;
  speed?: 'watch' | 'balanced' | 'fast';
}

const root = document.getElementById('overlay-root');
let glideEl: HTMLDivElement | null = null;
let captionEl: HTMLDivElement | null = null;
let activeLayer: HTMLDivElement | null = null;

function ensureElements(): void {
  if (!root) return;
  if (!activeLayer) {
    activeLayer = document.createElement('div');
    activeLayer.style.position = 'absolute';
    activeLayer.style.inset = '0';
    root.appendChild(activeLayer);
  }
  if (!glideEl) {
    glideEl = document.createElement('div');
    glideEl.className = 'glide-pointer';
    root.appendChild(glideEl);
  }
  if (!captionEl) {
    captionEl = document.createElement('div');
    captionEl.className = 'caption-pill';
    root.appendChild(captionEl);
  }
}

function clearAnnotations(): void {
  if (activeLayer) {
    activeLayer.innerHTML = '';
  }
  if (glideEl) {
    glideEl.style.opacity = '0';
  }
  if (captionEl) {
    captionEl.classList.remove('visible');
  }
}

function clampCaptionPosition(x: number, y: number): { left: number; top: number } {
  const maxX = Math.max(12, window.innerWidth - 296);
  const maxY = Math.max(12, window.innerHeight - 44);
  const left = Math.min(maxX, Math.max(12, Math.round(x + 22)));
  const top = Math.min(maxY, Math.max(12, Math.round(y - 16)));
  return { left, top };
}

function showCaption(text: string, x?: number, y?: number): void {
  ensureElements();
  if (!captionEl) return;
  captionEl.textContent = text;
  if (typeof x === 'number' && typeof y === 'number') {
    const pos = clampCaptionPosition(x, y);
    captionEl.style.left = `${pos.left}px`;
    captionEl.style.top = `${pos.top}px`;
  } else {
    captionEl.style.left = `${Math.round(window.innerWidth / 2 - 110)}px`;
    captionEl.style.top = '28px';
  }
  captionEl.classList.add('visible');
}

function renderAction(action: OverlayAction): void {
  ensureElements();
  if (!activeLayer || !glideEl) return;

  if (action.kind === 'clear') {
    clearAnnotations();
    return;
  }

  activeLayer.innerHTML = '';

  const speedClass = action.speed === 'watch' ? 'watch' : action.speed === 'fast' ? 'fast' : '';
  glideEl.className = speedClass ? `glide-pointer ${speedClass}` : 'glide-pointer';

  if (typeof action.x === 'number' && typeof action.y === 'number') {
    glideEl.style.opacity = '1';
    glideEl.style.transform = `translate(${action.x}px, ${action.y}px)`;

    const dot = document.createElement('div');
    dot.className = 'dot';
    dot.style.left = `${action.x}px`;
    dot.style.top = `${action.y}px`;
    activeLayer.appendChild(dot);

    const ring = document.createElement('div');
    const variant =
      action.kind === 'double'
        ? ' double'
        : action.kind === 'right'
          ? ' right'
          : action.kind === 'point'
            ? ' point'
            : '';
    ring.className = `ring${variant}`;
    ring.style.left = `${action.x}px`;
    ring.style.top = `${action.y}px`;
    activeLayer.appendChild(ring);

    if (action.kind === 'drag' && typeof action.toX === 'number' && typeof action.toY === 'number') {
      const dx = action.toX - action.x;
      const dy = action.toY - action.y;
      const len = Math.hypot(dx, dy);
      const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
      const line = document.createElement('div');
      line.className = 'drag-line';
      line.style.left = `${action.x}px`;
      line.style.top = `${action.y}px`;
      line.style.width = `${len}px`;
      line.style.transform = `rotate(${angle}deg)`;
      activeLayer.appendChild(line);

      glideEl.style.transform = `translate(${action.toX}px, ${action.toY}px)`;
    }
  } else {
    glideEl.style.opacity = '0';
  }

  if (action.label) {
    showCaption(action.label, action.x, action.y);
  }
}

if (window.freefall && typeof window.freefall.onOverlayAction === 'function') {
  window.freefall.onOverlayAction((action) => {
    renderAction(action as OverlayAction);
  });
}
