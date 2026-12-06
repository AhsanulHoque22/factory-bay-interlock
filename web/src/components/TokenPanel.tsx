import { type FormEvent, useId, useState } from 'react';
import { setToken, useAuth } from '../auth';

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}

/** Inline token prompt. Shown on demand, and forced open by a 401 or a read-only 403. */
export function TokenPanel({ open, onClose, onSaved }: Props) {
  const { token, needsAuth, readOnly } = useAuth();
  const [draft, setDraft] = useState(token);
  const inputId = useId();
  if (!open && !needsAuth && !readOnly) return null;

  const save = (ev: FormEvent) => {
    ev.preventDefault();
    setToken(draft);
    onSaved();
    onClose();
  };

  return (
    <section className={`panel auth ${needsAuth ? 'auth-need' : ''}`} aria-labelledby="auth-h" role={needsAuth || readOnly ? 'alert' : undefined}>
      <h2 id="auth-h">{needsAuth ? 'The API asks for a token' : readOnly ? 'This token can look but not change anything' : 'API token'}</h2>
      {needsAuth && <p>The server answered 401 or 403 to a read. {token ? 'The saved token was refused.' : 'No token is saved.'} Paste a bearer token to continue.</p>}
      {readOnly && !needsAuth && <p>The server refused a change with 403. Controls that change the junction are disabled. Enter a token with operator rights to enable them.</p>}
      <form className="row" onSubmit={save}>
        <label htmlFor={inputId}>
          Bearer token (kept for this tab only, never written to disk)
          <input id={inputId} type="password" value={draft} onChange={(e) => setDraft(e.target.value)} autoComplete="off" spellCheck={false} placeholder="paste token" />
        </label>
        <button type="submit" className="btn btn-primary">Save token</button>
        {token && (
          <button type="button" className="btn btn-ghost" onClick={() => { setDraft(''); setToken(''); onSaved(); }}>Forget token</button>
        )}
        {open && !needsAuth && <button type="button" className="btn btn-ghost" onClick={onClose}>Close</button>}
      </form>
    </section>
  );
}
