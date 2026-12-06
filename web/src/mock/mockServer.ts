// The whole backend inside the browser: the real Coordinator, domain engine and simulated controller,
// behind a tiny router that answers the same /api routes. Used for the static GitHub Pages demo.
import './shims';
import { AppError, Coordinator } from '../../../server/src/application/coordinator';
import { PHASE_OF, type OperatorCommand, type Phase, type TelemetryEvent } from '../../../server/src/domain';
import { SimulatedController } from '../../../server/src/infrastructure/controller';
import { ackBody, commandBody, controllerBody, createJunctionBody, historyQuery, parse, RAW_STATE_KEYS, telemetryBody } from '../../../server/src/transport/schemas';
import { MemoryStore } from './memoryStore';

const store = new MemoryStore();
const clock = { nowMs: () => Date.now(), setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (h: unknown) => clearTimeout(h as number) };
const controller: SimulatedController = new SimulatedController({ clock, onReply: (id, reply) => void coordinator.handleReply(id, reply).catch(() => undefined) });
const coordinator = new Coordinator({ store: store as never, clock, controller, onError: () => undefined });
const started = Date.now();
const need = (id: string) => { if (!store.hasJunction(id)) throw new AppError(404, 'JUNCTION_NOT_FOUND', `Junction ${id} not found`); };

type Res = { status: number; body: unknown };
async function route(method: string, path: string, query: URLSearchParams, body: unknown): Promise<Res> {
  const seg = path.replace(/^\/api\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const [a, id, c] = seg;
  if (a === 'health') return { status: 200, body: { status: 'ok', junctions: store.junctionIds().length, uptimeSec: Math.round((Date.now() - started) / 1000), auth: 'disabled' } };
  if (a === 'ready') return { status: 200, body: { status: 'ready' } };
  if (a === 'junctions') {
    if (!id) {
      if (method === 'GET') return { status: 200, body: coordinator.list() };
      if (method === 'POST') { const b = parse(createJunctionBody, body); return { status: 201, body: await coordinator.createJunction(b.id, b.name) }; }
    } else if (!c) {
      if (method === 'GET') return { status: 200, body: coordinator.get(id) };
      if (method === 'DELETE') return { status: 200, body: await coordinator.closeJunction(id) };
    } else if (c === 'commands' && method === 'POST') {
      if (body && typeof body === 'object' && RAW_STATE_KEYS.some((k) => k in (body as object))) throw new AppError(400, 'RAW_STATE_WRITE_REJECTED', 'Clients cannot write signal state; send a command instead');
      const b = parse(commandBody, body);
      const command: OperatorCommand = b.command === 'RETURN_TO_AUTOMATIC'
        ? { command: 'RETURN_TO_AUTOMATIC', ...(b.operator_id ? { operatorId: b.operator_id } : {}) }
        : { command: 'MANUAL_GREEN_REQUEST', phase: (b.phase ?? PHASE_OF[b.direction!]) as Phase, ...(b.operator_id ? { operatorId: b.operator_id } : {}), ...(b.ttl_seconds !== undefined ? { ttlMs: Math.round(b.ttl_seconds * 1000) } : {}) };
      return { status: 202, body: await coordinator.operate(id, command) };
    } else if (c === 'controller' && method === 'PUT') {
      const b = parse(controllerBody, body); need(id);
      controller.setBehavior(id, { behavior: b.behavior, ...(b.delay_ms !== undefined ? { delayMs: b.delay_ms } : {}) });
      return { status: 200, body: coordinator.get(id) };
    } else if (c === 'history' && method === 'GET') {
      const q = parse(historyQuery, Object.fromEntries(query)); need(id);
      return { status: 200, body: store.queryAudit(id, { ...(q.event_type ? { eventType: q.event_type } : {}), ...(q.direction ? { direction: q.direction } : {}), ...(q.mode ? { mode: q.mode } : {}), ...(q.limit !== undefined ? { limit: q.limit } : {}), ...(q.before_id !== undefined ? { beforeId: q.before_id } : {}) }) };
    }
  }
  if (a === 'telemetry' && id === 'events' && method === 'POST') {
    const b = parse(telemetryBody, body);
    const event: TelemetryEvent = { eventId: b.event_id, type: b.event_type, vehicleId: b.vehicle_id, vehicleType: b.vehicle_type, sequenceNo: b.sequence_no, timestamp: b.timestamp, ...(b.event_type === 'VEHICLE_ARRIVED' && b.direction ? { direction: b.direction } : {}) };
    const payload = { event_id: b.event_id, event_type: b.event_type, vehicle_id: b.vehicle_id, vehicle_type: b.vehicle_type, sequence_no: b.sequence_no, junction_id: b.junction_id ?? null, direction: event.direction ?? null };
    return { status: 200, body: await coordinator.ingestTelemetry({ event, payload, ...(b.junction_id ? { junctionId: b.junction_id } : {}) }) };
  }
  if (a === 'controller' && id === 'ack' && method === 'POST') {
    const b = parse(ackBody, body); need(b.junction_id);
    const reply = { commandId: b.command_id, result: b.result, ...(b.reported_state ? { reportedState: b.reported_state } : {}) };
    if (b.delay_ms) { coordinator.deliverReplyLater(b.junction_id, reply, b.delay_ms); return { status: 200, body: { applied: false, outcome: 'DELIVERY_SCHEDULED' } }; }
    const o = await coordinator.handleReply(b.junction_id, reply);
    return { status: 200, body: { applied: o.code === 'ACK_APPLIED', outcome: o.code } };
  }
  throw new AppError(404, 'NOT_FOUND', `No route ${method} ${path}`);
}

/** Send every /api request to the in-browser server instead of the network. */
export function installMockServer(): void {
  const real = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
    if (!url.pathname.includes('/api/')) return real(input, init);
    const path = url.pathname.slice(url.pathname.indexOf('/api'));
    let parsed: unknown = undefined;
    try { parsed = init?.body ? JSON.parse(String(init.body)) : undefined; } catch { parsed = '__bad_json__'; }
    let r: Res;
    try { r = await route((init?.method ?? 'GET').toUpperCase(), path, url.searchParams, parsed); }
    catch (e) {
      if (e instanceof AppError) r = { status: e.status, body: { error: { code: e.code, message: e.message } } };
      else r = { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } } };
    }
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  };
}
