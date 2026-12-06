import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth';

interface Props {
  onAction: () => Promise<void>;
  children: ReactNode;
  variant?: 'primary' | 'danger' | 'ghost';
  disabled?: boolean;
  pressed?: boolean;
  title?: string;
  id?: string;
  /** False for reads (Load older) so a read-only token does not disable them. */
  mutating?: boolean;
}

/** Button that disables itself while its own request is in flight. */
export function ActionButton({ onAction, children, variant = 'ghost', disabled, pressed, title, id, mutating = true }: Props) {
  const { readOnly } = useAuth();
  const locked = mutating && readOnly;
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const click = async () => {
    setBusy(true);
    try {
      await onAction();
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <button
      type="button"
      id={id}
      className={`btn btn-${variant}`}
      onClick={click}
      disabled={disabled || busy || locked}
      aria-busy={busy}
      aria-pressed={pressed}
      title={locked ? 'Your token cannot change the junction (403)' : title}
    >
      {busy && <span className="spinner" aria-hidden="true" />}
      {children}
    </button>
  );
}
