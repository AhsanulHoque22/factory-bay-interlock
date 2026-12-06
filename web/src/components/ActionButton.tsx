import { type ReactNode, useEffect, useRef, useState } from 'react';

interface Props {
  onAction: () => Promise<void>;
  children: ReactNode;
  variant?: 'primary' | 'danger' | 'ghost';
  disabled?: boolean;
  pressed?: boolean;
  title?: string;
}

/** Button that disables itself while its own request is in flight. */
export function ActionButton({ onAction, children, variant = 'ghost', disabled, pressed, title }: Props) {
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
      className={`btn btn-${variant}`}
      onClick={click}
      disabled={disabled || busy}
      aria-busy={busy}
      aria-pressed={pressed}
      title={title}
    >
      {busy && <span className="spinner" aria-hidden="true" />}
      {children}
    </button>
  );
}
