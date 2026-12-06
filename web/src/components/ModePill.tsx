import type { ControllerStatus, Mode, ModeReason } from '../api';

const MODE_TONE: Record<Mode, string> = { AUTOMATIC: 'ok', MANUAL: 'info', EMERGENCY: 'err', DEGRADED: 'warn' };
const CTRL_TONE: Record<ControllerStatus, string> = { ONLINE: 'ok', DEGRADED: 'warn', OFFLINE: 'err' };

export function ModePill({ mode, reason }: { mode: Mode; reason: ModeReason | null }) {
  return (
    <span className={`pill pill-${MODE_TONE[mode]}`}>
      <span className="pill-dot" aria-hidden="true" />
      {mode}
      {reason && <span className="pill-reason">reason: {reason}</span>}
    </span>
  );
}

export function ControllerChip({ status }: { status: ControllerStatus }) {
  return (
    <span className={`pill pill-${CTRL_TONE[status]}`}>
      <span className="pill-dot" aria-hidden="true" />
      {status}
    </span>
  );
}
