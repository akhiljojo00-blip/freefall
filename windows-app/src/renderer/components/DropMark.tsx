export type DropVisualState = 'idle' | 'listening' | 'thinking' | 'working' | 'waiting' | 'capturing' | 'error';

interface DropMarkProps {
  size?: number;
  state?: DropVisualState;
}

function gradientColors(state: DropVisualState): [string, string] {
  switch (state) {
    case 'waiting':
      return ['#FFD269', '#E8A010'];
    case 'error':
    case 'capturing':
      return ['#FF7A95', '#E3365A'];
    default:
      return ['#FF9C73', '#F0582B'];
  }
}

export function DropMark({ size = 18, state = 'idle' }: DropMarkProps) {
  const [c1, c2] = gradientColors(state);
  const gradId = `drop-grad-${state}`;
  const ringClass =
    state === 'listening' || state === 'thinking' || state === 'working'
      ? 'drop-ring active'
      : state === 'waiting'
        ? 'drop-ring waiting'
        : state === 'capturing'
          ? 'drop-ring capturing'
          : 'drop-ring';

  return (
    <span className="drop-wrap" style={{ width: size, height: size }} aria-hidden="true">
      <span className={ringClass} />
      <svg width={size} height={size} viewBox="0 0 28 28">
        <defs>
          <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor={c1} />
            <stop offset="100%" stopColor={c2} />
          </linearGradient>
        </defs>
        <path
          d="M3 3 L18.43 7.34 A9 9 0 1 1 7.34 18.43 Z"
          fill={`url(#${gradId})`}
          stroke="rgba(255,255,255,0.9)"
          strokeWidth="1.2"
        />
      </svg>
    </span>
  );
}
