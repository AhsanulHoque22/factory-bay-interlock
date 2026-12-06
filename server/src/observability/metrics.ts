import { monitorEventLoopDelay } from 'node:perf_hooks';

/**
 * Stats provider contract. Deliberately tiny and decoupled from the coordinator: any object of numbers
 * (gauges) or of string-to-number maps (labelled, label name "key") is exposed under the bay_ prefix.
 * Example: { queueDepth: 3, duplicateEvents: 9, junctionsByMode: { AUTOMATIC: 2, DEGRADED: 1 } }.
 */
export type StatsSnapshot = Record<string, unknown>;
export type StatsProvider = () => StatsSnapshot;

const BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const snake = (s: string) => 'bay_' + s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9_]/g, '_').toLowerCase();
const num = (n: number) => (Number.isFinite(n) ? String(n) : 'NaN');

const isHistogram = (v: unknown): v is { buckets: Record<string, number>; sumMs: number; count: number } =>
  !!v && typeof v === 'object' && typeof (v as any).buckets === 'object' && typeof (v as any).count === 'number' && typeof (v as any).sumMs === 'number';

interface Hist { buckets: number[]; sum: number; count: number }

/** The histogram's values include the sampling timer's own interval, so an idle loop would read this much. Subtract it. */
const LOOP_RESOLUTION_MS = 20;
const lagSeconds = (ns: number) => Math.max(0, (ns || 0) / 1e9 - LOOP_RESOLUTION_MS / 1000);

export class Metrics {
  private requests = new Map<string, number>();
  private durations = new Map<string, Hist>();
  private readonly loop = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
  private readonly startedAt = Date.now();

  constructor(private readonly stats?: StatsProvider) { this.loop.enable(); }

  /** route must be the registered pattern (or "unmatched"), never the raw URL, to keep cardinality bounded. */
  observe(method: string, route: string, status: number, seconds: number): void {
    const cls = `${Math.floor(status / 100)}xx`;
    const k = JSON.stringify([method, route, cls]);
    this.requests.set(k, (this.requests.get(k) ?? 0) + 1);
    const hk = JSON.stringify([method, route]);
    let h = this.durations.get(hk);
    if (!h) this.durations.set(hk, (h = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 }));
    BUCKETS.forEach((b, i) => { if (seconds <= b) h!.buckets[i]!++; });
    h.sum += seconds; h.count++;
  }

  close(): void { this.loop.disable(); }

  render(): string {
    const o: string[] = [];
    o.push('# HELP bay_http_requests_total HTTP requests by route and status class.', '# TYPE bay_http_requests_total counter');
    for (const [k, v] of this.requests) {
      const [m, r, c] = JSON.parse(k) as string[];
      o.push(`bay_http_requests_total{method="${esc(m!)}",route="${esc(r!)}",status_class="${c}"} ${v}`);
    }
    o.push('# HELP bay_http_request_duration_seconds HTTP request latency.', '# TYPE bay_http_request_duration_seconds histogram');
    for (const [k, h] of this.durations) {
      const [m, r] = JSON.parse(k) as string[];
      const l = `method="${esc(m!)}",route="${esc(r!)}"`;
      BUCKETS.forEach((b, i) => o.push(`bay_http_request_duration_seconds_bucket{${l},le="${b}"} ${h.buckets[i]}`));
      o.push(`bay_http_request_duration_seconds_bucket{${l},le="+Inf"} ${h.count}`);
      o.push(`bay_http_request_duration_seconds_sum{${l}} ${h.sum}`, `bay_http_request_duration_seconds_count{${l}} ${h.count}`);
    }
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    const g = (name: string, help: string, v: number, type = 'gauge') => o.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name} ${num(v)}`);
    g('process_resident_memory_bytes', 'Resident set size.', mem.rss);
    g('process_heap_used_bytes', 'V8 heap used.', mem.heapUsed);
    g('process_cpu_seconds_total', 'User plus system CPU time.', (cpu.user + cpu.system) / 1e6, 'counter');
    g('process_uptime_seconds', 'Process uptime.', (Date.now() - this.startedAt) / 1000);
    g('bay_eventloop_lag_mean_seconds', 'Event loop delay, mean.', lagSeconds(this.loop.mean));
    g('bay_eventloop_lag_p99_seconds', 'Event loop delay, 99th percentile.', lagSeconds(this.loop.percentile(99)));
    g('bay_eventloop_lag_max_seconds', 'Event loop delay, max.', lagSeconds(this.loop.max));
    this.renderStats(o);
    return o.join('\n') + '\n';
  }

  private renderStats(o: string[]): void {
    let snap: StatsSnapshot;
    try { snap = this.stats?.() ?? {}; } catch { return; } // a broken provider must never break the scrape
    for (const [key, v] of Object.entries(snap)) {
      const name = snake(key);
      if (typeof v === 'number' || typeof v === 'boolean') {
        const n = Number(v);
        o.push(`# TYPE ${name} ${name.endsWith('_total') ? 'counter' : 'gauge'}`, `${name} ${num(n)}`);
      } else if (isHistogram(v)) {
        // The application layer keeps per-bucket (non-cumulative) counts with an `inf` overflow bucket; Prometheus wants cumulative.
        o.push(`# TYPE ${name} histogram`);
        let acc = 0;
        for (const [le, c] of Object.entries(v.buckets)) {
          acc += c;
          o.push(`${name}_bucket{le="${le === 'inf' ? '+Inf' : esc(le)}"} ${acc}`);
        }
        o.push(`${name}_sum ${num(v.sumMs)}`, `${name}_count ${v.count}`);
      } else if (v && typeof v === 'object') {
        o.push(`# TYPE ${name} gauge`);
        for (const [lk, lv] of Object.entries(v)) {
          if (typeof lv === 'number' || typeof lv === 'boolean') o.push(`${name}{key="${esc(lk)}"} ${num(Number(lv))}`);
        }
      }
    }
  }
}
