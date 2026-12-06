import type { PendingCommand } from '../api';
import { label } from '../format';

export function Transition({ pending }: { pending: PendingCommand | null }) {
  if (!pending) return <p className="muted">No command in flight.</p>;
  return (
    <div className="transition" role="status">
      <p>
        <strong>Clearance transition running.</strong> Commanding <code>{label(pending.state)}</code> ({pending.purpose.toLowerCase()}), waiting for the controller to acknowledge.
      </p>
      <p className="muted">
        Command <code>{pending.commandId}</code>
      </p>
      <div className="bar-indeterminate" aria-hidden="true" />
    </div>
  );
}
