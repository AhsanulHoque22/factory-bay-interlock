import { useRef, useState } from 'react';
import { closeScratch, listJunctions } from '../api';
import { EvalApi, NeedsToken, Precondition, Skip } from '../evals/client';
import { type Status, summarize, verdict, type Check } from '../evals/pure';
import { TESTS, type TestDef, makeCtx } from '../evals/tests';
import { Endpoint, Section } from './ui';

interface Result {
  status: Status;
  ms: number;
  measured: string[];
  checks: Check[];
  reason?: string;
  log: string[];
}

const BADGE: Record<Status, string> = { PASS: 'Pass', FAIL: 'Fail', SKIP: 'Skipped', NEEDS_TOKEN: 'Needs token', INFO: 'Info' };
const TONE: Record<Status, string> = { PASS: 'ok', FAIL: 'err', SKIP: 'warn', NEEDS_TOKEN: 'warn', INFO: 'info' };
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

async function runOne(def: TestDef, signal: AbortSignal): Promise<Result> {
  const api = new EvalApi(signal);
  const run = `q${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`;
  const ctx = makeCtx(api, def.junction ?? '', run);
  const t0 = performance.now();
  const done = (status: Status, reason?: string): Result => ({ status, ms: performance.now() - t0, measured: ctx.measured, checks: ctx.checks, reason, log: api.lines });
  try {
    await def.run?.(ctx);
    return done(verdict(ctx.checks));
  } catch (e) {
    if (signal.aborted) return done('SKIP', 'Cancelled');
    if (e instanceof NeedsToken) return done('NEEDS_TOKEN', e.message);
    if (e instanceof Skip) return done('SKIP', e.message);
    if (e instanceof Precondition) return done('FAIL', `Precondition not met: ${e.message}`);
    return done('FAIL', `Unexpected error: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function Card({ def, result, running, disabled, onRun }: { def: TestDef; result?: Result; running: boolean; disabled: boolean; onRun: () => void }) {
  const status: Status | null = def.info ? 'INFO' : (result?.status ?? null);
  return (
    <li className={`eval eval-${status ? TONE[status] : 'idle'}`}>
      <div className="eval-head">
        <h3>{def.id}. {def.criterion}</h3>
        {running ? <span className="pill pill-info">Running</span> : status && <span className={`pill pill-${TONE[status]}`}>{BADGE[status]}</span>}
      </div>
      <p>{def.checks}</p>
      <p className="hint">Why: {def.why}</p>
      <p className="hint">
        {def.endpoints.map((e) => <span key={e}><Endpoint>{e}</Endpoint>{' '}</span>)}
        {def.junction && <>on scratch junction <code>{def.junction}</code>. </>}
        {def.est && <>About {def.est} s. </>}
        {def.threshold && <>Pass rule: {def.threshold}.</>}
      </p>
      {def.info ? (
        <p>{def.info.text} <code className="cmd">{def.info.command}</code></p>
      ) : (
        <div><button type="button" className="btn btn-ghost" disabled={disabled} onClick={onRun}>{running ? 'Running...' : 'Run this test'}</button></div>
      )}
      {result && !running && (
        <>
          {result.reason && <p className={result.status === 'FAIL' ? 'err-text' : 'muted'}>{result.reason}</p>}
          {result.measured.length > 0 && (
            <ul className="measured" aria-label="Measured values">{result.measured.map((m) => <li key={m}>{m}</li>)}</ul>
          )}
          <p className="muted">Took {secs(result.ms)}.</p>
          <details>
            <summary>Checks and request log</summary>
            <ul className="checks">
              {result.checks.map((c, i) => (
                <li key={i} className={c.skipped ? 'c-skip' : c.ok ? 'c-ok' : 'c-fail'}>
                  <strong>{c.skipped ? 'Skipped' : c.ok ? 'Pass' : 'Fail'}</strong> {c.label}{c.detail ? <span className="muted"> ({c.detail})</span> : null}
                </li>
              ))}
            </ul>
            <pre className="log" tabIndex={0}>{result.log.join('\n') || 'No requests were made.'}</pre>
          </details>
        </>
      )}
    </li>
  );
}

export function EvalSuite() {
  const [results, setResults] = useState<Record<number, Result>>({});
  const [running, setRunning] = useState<number | null>(null);
  const [all, setAll] = useState(false);
  const ctrl = useRef<AbortController | null>(null);

  const [cleanup, setCleanup] = useState(true);
  const [note, setNote] = useState('');
  const go = async (defs: TestDef[]) => {
    ctrl.current = new AbortController();
    setNote('');
    const before = new Set((await listJunctions().catch(() => [])).map((j) => j.id));
    setAll(defs.length > 1);
    for (const def of defs) {
      if (ctrl.current.signal.aborted) break;
      setRunning(def.id);
      const r = await runOne(def, ctrl.current.signal);
      setResults((all) => ({ ...all, [def.id]: r }));
    }
    setRunning(null);
    setAll(false);
    if (cleanup) {
      const n = await closeScratch(before).catch(() => 0);
      if (n > 0) setNote(`Closed ${n} scratch junction${n === 1 ? '' : 's'} created by this run.`);
    }
  };
  const closeAllScratch = async () => {
    const n = await closeScratch().catch(() => 0);
    setNote(n > 0 ? `Closed ${n} scratch junction${n === 1 ? '' : 's'}.` : 'No scratch junctions to close (or a token with admin rights is needed).');
  };
  const runnable = TESTS.filter((t) => !t.info);
  const done = runnable.filter((t) => results[t.id]);
  const sum = summarize(done.map((t) => results[t.id]));
  const busy = running !== null;
  const eta = runnable.reduce((n, t) => n + (t.est ?? 1), 0);

  return (
    <Section n={3} id="evals" title="Evaluation suite" desc="Ready-made tests that measure what an industry-standard backend is expected to get right. Each runs in your browser against the real API.">
      <p className="hint">
        Each test uses its own scratch junction (QA1 to QA12, created once and reused) so your junction is never touched. A test resets its scratch junction first. They are closed automatically when a run ends (untick the box to keep them), or any time with the button. Calls <Endpoint>POST /api/junctions</Endpoint> to create them, which needs an admin token when authentication is on.
      </p>
      <div className="eval-summary" role="status" aria-live="polite">
        <strong>{sum.passed} of {runnable.length} passed</strong>
        <span className="muted">{done.length} run, {sum.failed} failed, {sum.skipped} skipped, {sum.needsToken} need a token, {secs(sum.totalMs)} total</span>
        <span className="eval-btns">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void go(runnable)}>{all && busy ? `Running ${running}...` : `Run all (about ${Math.round(eta / 10) * 10} s)`}</button>
          <button type="button" className="btn btn-ghost" disabled={!busy} onClick={() => ctrl.current?.abort()}>Cancel</button>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void closeAllScratch()}>Close all scratch junctions</button>
        </span>
      </div>
      <label className="check"><input type="checkbox" checked={cleanup} onChange={(e) => setCleanup(e.target.checked)} /> Close the scratch junctions when a run ends</label>
      {note && <p role="status" className="muted">{note}</p>}
      <ol className="evals">
        {TESTS.map((t) => (
          <Card key={t.id} def={t} result={results[t.id]} running={running === t.id} disabled={busy} onRun={() => void go([t])} />
        ))}
      </ol>
    </Section>
  );
}
