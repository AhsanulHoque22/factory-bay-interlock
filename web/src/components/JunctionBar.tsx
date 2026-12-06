import { type FormEvent, useState } from 'react';
import { type Snapshot, closeJunction, closeScratch, createJunction, isScratch, toApiError } from '../api';
import { useAuth } from '../auth';
import { ActionButton } from './ActionButton';

interface Props {
  junctions: Snapshot[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onCreated: (s: Snapshot) => void;
  /** Called after one or more junctions were closed so the page can refresh. */
  onClosed: () => void;
}

const ID_RE = /^[A-Za-z0-9_-]{1,12}$/;

function CreateForm({ onCreated, onCancel }: { onCreated: (s: Snapshot) => void; onCancel?: () => void }) {
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [errors, setErrors] = useState<{ name?: string; id?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);
  const { readOnly } = useAuth();

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    const next: typeof errors = {};
    if (name.trim().length === 0) next.name = 'Enter a name.';
    else if (name.trim().length > 40) next.name = 'Use 40 characters or fewer.';
    if (id !== '' && !ID_RE.test(id)) next.id = 'Use 1 to 12 letters, digits, dash or underscore.';
    setErrors(next);
    if (next.name || next.id) return;
    setBusy(true);
    try {
      onCreated(await createJunction({ ...(id ? { id } : {}), name: name.trim() }));
    } catch (e) {
      const err = toApiError(e);
      if (err.code === 'JUNCTION_EXISTS') setErrors({ id: `A junction with id "${id}" already exists. Choose another id or leave it empty.` });
      else setErrors({ form: `${err.code}: ${err.message}` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="create" onSubmit={submit} noValidate>
      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Junction B" aria-invalid={!!errors.name} aria-describedby="name-err" autoComplete="off" required />
        <span id="name-err" className="field-err">{errors.name}</span>
      </label>
      <label>
        Id (optional)
        <input value={id} onChange={(e) => setId(e.target.value)} placeholder="B" aria-invalid={!!errors.id} aria-describedby="id-err" autoComplete="off" />
        <span id="id-err" className="field-err">{errors.id}</span>
      </label>
      <div className="row">
        <button type="submit" className="btn btn-primary" disabled={busy || readOnly} aria-busy={busy} title={readOnly ? 'Your token cannot change anything (403)' : undefined}>Create junction</button>
        {onCancel && <button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel</button>}
      </div>
      {errors.form && <p role="alert" className="err-text">{errors.form}</p>}
    </form>
  );
}

export function EmptyState({ onCreated }: { onCreated: (s: Snapshot) => void }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <section className="panel empty" aria-labelledby="empty-h">
      <svg className="empty-art" viewBox="0 0 120 300" aria-hidden="true" focusable="false">
        <rect x="8" y="4" width="104" height="292" rx="10" fill="#17181a" />
        <circle cx="60" cy="56" r="34" fill="#ff3b30" /><circle cx="60" cy="150" r="34" fill="#3a3c3f" /><circle cx="60" cy="244" r="34" fill="#3a3c3f" />
        <rect x="52" y="296" width="16" height="4" fill="#17181a" />
      </svg>
      <h2 id="empty-h">No junctions yet</h2>
      <p className="empty-lede">Create a junction to start monitoring and controlling it. New junctions start safely in ALL_RED, AUTOMATIC.</p>
      <ActionButton variant="primary" onAction={async () => {
        try {
          onCreated(await createJunction({ id: 'A', name: 'Junction A' }));
        } catch (e) {
          setError(toApiError(e).message);
        }
      }}>Create Junction A</ActionButton>
      {error && <p role="alert" className="err-text">{error}</p>}
      <details>
        <summary>Create with a custom name or id</summary>
        <CreateForm onCreated={onCreated} />
      </details>
    </section>
  );
}

export function JunctionBar({ junctions, activeId, onSelect, onCreated, onClosed }: Props) {
  const [creating, setCreating] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [msg, setMsg] = useState('');
  const { readOnly } = useAuth();
  const scratch = junctions.filter((j) => isScratch(j.id)).length;
  const run = async (fn: () => Promise<string>) => {
    try { setMsg(await fn()); } catch (e) { setMsg(`Could not close: ${toApiError(e).message}`); }
    setConfirm(false);
    onClosed();
  };
  return (
    <>
      <nav aria-label="Junctions" className="row junction-nav">
        {junctions.map((j) => (
          <button key={j.id} type="button" className="jbtn" aria-current={j.id === activeId ? 'true' : undefined} onClick={() => onSelect(j.id)}>
            <strong>{j.name}</strong>
            <span>{j.mode}</span>
          </button>
        ))}
        <button type="button" className="btn btn-ghost" aria-expanded={creating} onClick={() => setCreating((c) => !c)}>
          New junction
        </button>
        {activeId && !confirm && (
          <button type="button" className="btn btn-ghost" disabled={readOnly} title="Remove this junction and its queue. The audit log keeps its history." onClick={() => setConfirm(true)}>Close this junction</button>
        )}
        {activeId && confirm && (
          <>
            <button type="button" className="btn btn-danger" onClick={() => void run(async () => { await closeJunction(activeId); return `Closed junction ${activeId}.`; })}>Yes, close {activeId}</button>
            <button type="button" className="btn btn-ghost" onClick={() => setConfirm(false)}>Keep it</button>
          </>
        )}
        {scratch > 0 && (
          <button type="button" className="btn btn-ghost" disabled={readOnly} onClick={() => void run(async () => `Closed ${await closeScratch()} scratch junction(s).`)}>Close {scratch} scratch junction{scratch === 1 ? '' : 's'}</button>
        )}
      </nav>
      {msg && <p role="status" className="muted">{msg}</p>}
      {creating && (
        <CreateForm
          onCancel={() => setCreating(false)}
          onCreated={(s) => {
            setCreating(false);
            onCreated(s);
          }}
        />
      )}
    </>
  );
}
