// Small API client for the evaluation suite. It does not touch the console's auth state: a 401 or 403 here
// becomes a "needs token" result for the one test, not a banner that disables the whole console.
import { getToken } from '../auth';
import type { Direction, HistoryItem, Snapshot, TelemetryEvent, VehicleType } from '../api';

const BASE = (import.meta.env?.VITE_API_BASE ?? '').replace(/\/+$/, '');

export class NeedsToken extends Error {}
export class Skip extends Error {}
export class Precondition extends Error {}

export interface Res {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  ms: number;
}
interface CallOpts {
  /** Send this text as the body instead of JSON (for malformed-body tests). */
  raw?: string;
  /** Do not write a log line (bulk loops). */
  quiet?: boolean;
  /** Return 401/403 to the test instead of throwing NeedsToken. */
  tolerateAuth?: boolean;
  /** Wait and retry on 429. Default true; the latency and burst tests turn it off and report the 429s. */
  retry429?: boolean;
}

const ROLE = (method: string, path: string) =>
  /\/controller/.test(path) ? 'simulator' : method === 'POST' && path === '/junctions' ? 'admin' : /telemetry|commands/.test(path) ? 'operator' : 'read';

export const short = (v: unknown, n = 150): string => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}...` : (s ?? '');
};

export class EvalApi {
  lines: string[] = [];
  requests = 0;
  throttled = 0;
  private t0 = performance.now();
  constructor(readonly signal: AbortSignal) {}

  log(s: string) {
    if (this.lines.length < 400) this.lines.push(`+${((performance.now() - this.t0) / 1000).toFixed(1)}s ${s}`);
    else if (this.lines.length === 400) this.lines.push('... log truncated');
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.signal.aborted) return reject(new DOMException('cancelled', 'AbortError'));
      const t = window.setTimeout(() => { this.signal.removeEventListener('abort', onAbort); resolve(); }, ms);
      const onAbort = () => { window.clearTimeout(t); reject(new DOMException('cancelled', 'AbortError')); };
      this.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async call(method: string, path: string, body?: unknown, o: CallOpts = {}): Promise<Res> {
    for (let attempt = 0; ; attempt++) {
      const token = getToken();
      const started = performance.now();
      let status = 0;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let parsed: any = null;
      try {
        const res = await fetch(`${BASE}/api${path}`, {
          method,
          headers: {
            ...(body === undefined && o.raw === undefined ? {} : { 'content-type': 'application/json' }),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: o.raw ?? (body === undefined ? undefined : JSON.stringify(body)),
          signal: this.signal,
        });
        status = res.status;
        const text = await res.text();
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
        if (status === 429 && o.retry429 !== false && attempt < 3) {
          this.throttled++;
          const wait = Math.min(10, Number(res.headers.get('retry-after')) || 2);
          this.log(`${method} ${path} -> 429 rate limited, waiting ${wait} s`);
          await this.sleep(wait * 1000);
          continue;
        }
      } catch (e) {
        if (this.signal.aborted) throw e;
        throw new Precondition(`cannot reach the API (${e instanceof Error ? e.message : 'network error'})`);
      }
      const ms = performance.now() - started;
      this.requests++;
      const out: Res = { status, body: parsed, ms };
      if (!o.quiet) this.log(`${method} ${path} ${body === undefined ? '' : short(body, 90)} -> ${status} ${short(parsed?.error?.code ?? parsed?.status ?? parsed?.outcome ?? (parsed?.mode ?? ''), 60)} (${ms.toFixed(0)} ms)`);
      if ((status === 401 || status === 403) && !o.tolerateAuth) throw new NeedsToken(`needs a token with ${ROLE(method, path)} rights (${status})`);
      if (status === 404 && parsed?.error?.code === 'NOT_FOUND' && /controller/.test(path) && !o.tolerateAuth) throw new Skip('simulator endpoints are disabled on this server');
      return out;
    }
  }

  async snap(id: string): Promise<Snapshot> {
    const r = await this.call('GET', `/junctions/${id}`, undefined, { quiet: true });
    if (r.status !== 200) throw new Precondition(`GET /junctions/${id} answered ${r.status}`);
    return r.body as Snapshot;
  }

  /** Poll the snapshot until pred is true. Returns the snapshot, or null on timeout. */
  async until(id: string, pred: (s: Snapshot) => boolean, timeoutMs: number, stepMs = 150): Promise<Snapshot | null> {
    const end = performance.now() + timeoutMs;
    for (;;) {
      const s = await this.snap(id);
      if (pred(s)) return s;
      if (performance.now() > end) return null;
      await this.sleep(stepMs);
    }
  }

  async history(id: string, q: Record<string, string | number> = {}): Promise<{ items: HistoryItem[]; nextBeforeId: number | null }> {
    const params = new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]));
    const r = await this.call('GET', `/junctions/${id}/history?${params}`, undefined, { quiet: true });
    if (r.status !== 200) throw new Precondition(`history answered ${r.status}`);
    return r.body;
  }

  async ensureJunction(id: string): Promise<void> {
    const got = await this.call('GET', `/junctions/${id}`, undefined, { quiet: true, tolerateAuth: true });
    if (got.status === 200) return;
    if (got.status === 401 || got.status === 403) throw new NeedsToken(`needs a token (${got.status})`);
    const r = await this.call('POST', '/junctions', { id, name: `QA scratch ${id}` });
    if (r.status === 201 || (r.status === 409 && r.body?.error?.code === 'JUNCTION_EXISTS')) return;
    if (r.status === 409 && r.body?.error?.code === 'JUNCTION_LIMIT') throw new Precondition('the server already holds its maximum of 50 junctions, so scratch junction ' + id + ' cannot be created');
    throw new Precondition(`creating ${id} answered ${r.status}`);
  }

  ctrl(id: string, behavior: string, delayMs?: number, o: CallOpts = {}) {
    return this.call('PUT', `/junctions/${id}/controller`, { behavior, ...(delayMs === undefined ? {} : { delay_ms: delayMs }) }, o);
  }

  /** Bring a scratch junction to a known clean state: healthy controller, no vehicles, AUTOMATIC, nothing pending. */
  async reset(id: string, run: string): Promise<Snapshot> {
    await this.ensureJunction(id);
    try {
      await this.ctrl(id, 'AUTO_ACK', 200);
    } catch (e) {
      if (!(e instanceof NeedsToken) && !(e instanceof Skip)) throw e;
      this.log('could not set AUTO_ACK (no simulator access); continuing');
    }
    const s = await this.snap(id);
    for (const v of s.activeVehicles) {
      await this.call('POST', '/telemetry/events', evt(id, `${run}-rs-${v.vehicleId}`, 'VEHICLE_CLEARED', v.vehicleId, v.vehicleType, 1_000_000), { quiet: true });
    }
    await this.call('POST', `/junctions/${id}/commands`, { command: 'RETURN_TO_AUTOMATIC' }, { tolerateAuth: false });
    const ready = await this.until(id, (x) => x.mode === 'AUTOMATIC' && !x.pendingCommand && !x.manual && DIRS.every((d) => x.queues[d] === 0), 25000);
    if (!ready) {
      const now = await this.snap(id);
      throw new Precondition(`could not reset ${id}: mode ${now.mode}, pending ${now.pendingCommand ? 'yes' : 'no'}, queues ${JSON.stringify(now.queues)}`);
    }
    this.log(`reset ${id}: AUTOMATIC, controller AUTO_ACK, queues empty, lamps ${ready.actualState}`);
    return ready;
  }
}

export const DIRS: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];

export function evt(junction: string, eventId: string, type: TelemetryEvent['event_type'], vehicleId: string, vehicleType: VehicleType, seq: number, direction?: Direction): TelemetryEvent {
  return {
    event_id: eventId, event_type: type, vehicle_id: vehicleId, vehicle_type: vehicleType, sequence_no: seq,
    timestamp: new Date().toISOString(), junction_id: junction, ...(direction ? { direction } : {}),
  };
}
