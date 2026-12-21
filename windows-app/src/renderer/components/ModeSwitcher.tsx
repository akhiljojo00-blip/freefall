import type { SessionMode } from '../../shared/ipcTypes';

interface ModeSwitcherProps {
  mode: SessionMode;
  demoMode: boolean;
  disabled: boolean;
  onChange: (mode: SessionMode) => void;
}

const MODE_NOTES: Record<SessionMode, string> = {
  'dry-run': 'Shows what it would do. Nothing is clicked.',
  guide: 'Explains and points. You do the clicking; it never acts.',
  background: 'Acts in a target app while you keep working.',
  drive: 'Uses your real mouse and keyboard. Locked in this build.'
};

export function ModeSwitcher({ mode, demoMode, disabled, onChange }: ModeSwitcherProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div className="mode-track" role="group" aria-label="Input mode">
        <button
          type="button"
          className={`mode-seg${mode === 'dry-run' ? ' active' : ''}`}
          disabled={disabled}
          onClick={() => onChange('dry-run')}
        >
          Dry-run
        </button>
        <button
          type="button"
          className={`mode-seg${mode === 'guide' ? ' active' : ''}`}
          disabled={disabled}
          onClick={() => onChange('guide')}
        >
          Guide
        </button>
        <button
          type="button"
          className="mode-seg"
          disabled
          title="Drive mode is locked until full Windows consent execution is enabled"
        >
          Drive
        </button>
      </div>
      <span className="mode-caption">
        {demoMode && mode !== 'guide'
          ? 'The Demo model always runs as a dry run: it plans and clicks nothing.'
          : MODE_NOTES[mode]}
      </span>
    </div>
  );
}
