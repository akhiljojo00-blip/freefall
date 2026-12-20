import type { SessionMode } from '../../shared/ipcTypes';

interface ModeSwitcherProps {
  mode: SessionMode;
  disabled: boolean;
  onChange: (mode: SessionMode) => void;
}

const MODE_NOTES: Record<SessionMode, string> = {
  'dry-run': 'Plans every step and posts nothing. Safe default.',
  guide: 'Explains and points only. Never posts input.',
  background: 'Locked in Milestone 1.',
  drive: 'Drive mode is locked in Milestone 1 (requires UI consent flow).'
};

export function ModeSwitcher({ mode, disabled, onChange }: ModeSwitcherProps) {
  return (
    <div>
      <div className="mode-group" role="group" aria-label="Session mode">
        <button
          type="button"
          className={`mode-btn ${mode === 'dry-run' ? 'active' : ''}`}
          disabled={disabled}
          onClick={() => onChange('dry-run')}
        >
          Dry run
        </button>
        <button
          type="button"
          className={`mode-btn ${mode === 'guide' ? 'active' : ''}`}
          disabled={disabled}
          onClick={() => onChange('guide')}
        >
          Guide
        </button>
        <button
          type="button"
          className="mode-btn"
          disabled
          title="Drive mode is locked in Milestone 1"
        >
          Drive (Locked)
        </button>
      </div>
      <div className="mode-note" style={{ marginTop: 4 }}>
        {MODE_NOTES[mode]}
      </div>
    </div>
  );
}
