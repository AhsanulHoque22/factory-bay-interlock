// DEV AID ONLY. A tiny dependency-free stand-in for the real backend so the UI can be
// built and screenshot-tested before the API exists. It follows docs/API_CONTRACT.md
// loosely (canned cycling lamps, in-memory state, no persistence, no safety logic).
// Run: node web/mock/mock-server.mjs   (listens on PORT, default 3000)
import { createServer } from 'node:http';

const DIRS = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const AXIS = { NORTH: 'NS', SOUTH: 'NS', EAST: 'EW', WEST: 'EW' };
const junctions = new Map();

function lamps(state) {
  const axis = state.startsWith('NS') ? 'NS' : state.startsWith('EW') ? 'EW' : null;
  const colour = state.endsWith('GREEN') ? 'GREEN' : state.endsWith('YELLOW') ? 'YELLOW' : 'RED';
  return Object.fromEntries(DIRS.map((d) => [d, AXIS[d] === axis ? colour : 'RED']));
}

function log(j, eventType, direction = null, details = {}) {
  const s = snapshot(j, false);
  j.history.unshift({ id: ++j.histId, junctionId: j.id, eventType, direction, mode: s.mode, desiredState: s.desiredState, actualState: s.actualState, details, createdAt: Date.now() });
}

function create(id, name) {
  const j = { id, name, behavior: 'AUTO_ACK', delayMs: 200, frozen: null, vehicles: [], manual: null, history: [], histId: 0, events: new Set(), seqs: new Map(), tombstones: new Set(), cmd: 0, lastDesired: null };
  junctions.set(id, j);
  log(j, 'JUNCTION_CREATED');
  for (let i = 0; i < 130; i++) {
    const types = ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED', 'STATE_CHANGED', 'COMMAND_SENT', 'ACK_APPLIED'];
    log(j, types[i % 5], i % 5 < 2 ? DIRS[i % 4] : null, { n: i });
  }
  return j;
}

function cycleState() {
  const t = Date.now() % 16000;
  return t < 6000 ? 'NS_GREEN' : t < 8000 ? 'NS_YELLOW' : t < 9000 ? 'ALL_RED' : t < 15000 ? 'EW_GREEN' : 'EW_YELLOW';
}

function snapshot(j, track = true) {
  const now = Date.now();
  if (j.manual && j.manual.expiresAt <= now) j.manual = null;
  const emergency = j.vehicles.find((v) => v.vehicleType === 'EMERGENCY');
  const desiredState = emergency ? `${AXIS[emergency.direction]}_GREEN` : j.manual ? `${j.manual.phase}_GREEN` : cycleState();
  if (j.frozen === null && !['AUTO_ACK', 'SLOW_ACK'].includes(j.behavior)) j.frozen = desiredState;
  const actualState = ['AUTO_ACK', 'SLOW_ACK'].includes(j.behavior) ? desiredState : j.frozen;
  if (track && desiredState !== j.lastDesired) { j.lastDesired = desiredState; j.cmd++; }
  const fault = j.behavior === 'OFFLINE' || j.behavior === 'ALWAYS_NACK';
  const queues = Object.fromEntries(DIRS.map((d) => [d, j.vehicles.filter((v) => v.direction === d).length]));
  const axisScore = (a) => {
    const vs = j.vehicles.filter((v) => AXIS[v.direction] === a);
    const waits = vs.map((v) => Math.floor((now - v.arrivedAt) / 1000));
    return { score: vs.reduce((n, v, i) => n + 5 + waits[i], 0), maxWaitSec: Math.max(0, ...waits) };
  };
  return {
    id: j.id, name: j.name,
    mode: emergency ? 'EMERGENCY' : j.manual ? 'MANUAL' : fault ? 'DEGRADED' : 'AUTOMATIC',
    modeReason: !emergency && !j.manual && fault ? (j.behavior === 'OFFLINE' ? 'OFFLINE' : 'NACK') : null,
    controllerStatus: j.behavior === 'OFFLINE' ? 'OFFLINE' : j.behavior === 'ALWAYS_NACK' ? 'DEGRADED' : 'ONLINE',
    desiredState, actualState, desiredSignals: lamps(desiredState), actualSignals: lamps(actualState), queues,
    activeVehicles: j.vehicles.map((v) => ({ ...v, waitSec: Math.floor((now - v.arrivedAt) / 1000) })),
    scores: { NS: axisScore('NS'), EW: axisScore('EW') },
    manual: j.manual,
    pendingCommand: desiredState !== actualState || desiredState.endsWith('YELLOW') ? { commandId: `${j.id}-${j.cmd}-1`, state: desiredState, purpose: 'TRANSITION' } : null,
    controller: { behavior: j.behavior, delayMs: j.delayMs },
    serverTime: now, updatedAt: now - 800,
  };
}

function telemetry(b) {
  const j = junctions.get(b.junction_id ?? [...junctions.keys()][0]);
  if (!j) return [404, 'JUNCTION_NOT_FOUND', 'Unknown junction'];
  const ok = typeof b.event_id === 'string' && typeof b.vehicle_id === 'string' && Number.isInteger(b.sequence_no) && b.sequence_no >= 0
    && ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'].includes(b.event_type) && (b.event_type === 'VEHICLE_CLEARED' || DIRS.includes(b.direction));
  if (!ok) return [400, 'INVALID_PAYLOAD', 'Malformed event'];
  const reply = (status, dir) => { log(j, status === 'ENQUEUED' ? 'VEHICLE_ARRIVED' : status === 'DEQUEUED' ? 'VEHICLE_CLEARED' : status, dir ?? null, { vehicle: b.vehicle_id }); return [200, { status, junction_id: j.id }]; };
  if (j.events.has(b.event_id)) return reply('DUPLICATE_IGNORED', b.direction);
  j.events.add(b.event_id);
  const last = j.seqs.get(b.vehicle_id) ?? -1;
  const active = j.vehicles.findIndex((v) => v.vehicleId === b.vehicle_id);
  if (b.event_type === 'VEHICLE_ARRIVED') {
    if (b.sequence_no <= last || j.tombstones.has(b.vehicle_id)) return reply('STALE_OUT_OF_ORDER_IGNORED', b.direction);
    j.seqs.set(b.vehicle_id, b.sequence_no);
    j.vehicles.push({ vehicleId: b.vehicle_id, direction: b.direction, vehicleType: b.vehicle_type, arrivedAt: Date.now(), waitSec: 0 });
    return reply('ENQUEUED', b.direction);
  }
  if (active < 0) { j.tombstones.add(b.vehicle_id); j.seqs.set(b.vehicle_id, b.sequence_no); return reply('CLEARED_BEFORE_ARRIVED_TOMBSTONED'); }
  if (b.sequence_no <= last) return reply('STALE_OUT_OF_ORDER_IGNORED');
  j.seqs.set(b.vehicle_id, b.sequence_no);
  const [gone] = j.vehicles.splice(active, 1);
  return reply('DEQUEUED', gone.direction);
}

function command(j, b) {
  if (b.state || b.signals || b.desired_state) return [400, 'RAW_STATE_WRITE_REJECTED', 'Raw signal writes are not allowed'];
  const fault = j.behavior === 'OFFLINE' || j.behavior === 'ALWAYS_NACK';
  if (b.command === 'RETURN_TO_AUTOMATIC') {
    if (fault) return [409, 'CONTROLLER_FAULT', `Controller is ${j.behavior}`];
    j.manual = null; log(j, 'RETURN_TO_AUTOMATIC');
    return [202, { accepted: true, mode: 'AUTOMATIC' }];
  }
  if (b.command !== 'MANUAL_GREEN_REQUEST' || !(b.phase || b.direction)) return [400, 'INVALID_PAYLOAD', 'Unknown command or missing phase'];
  if (j.vehicles.some((v) => v.vehicleType === 'EMERGENCY')) { log(j, 'MANUAL_REJECTED'); return [409, 'EMERGENCY_ACTIVE', 'Emergency vehicle has priority'] }
  if (fault) return [409, 'JUNCTION_DEGRADED', 'Junction is degraded'];
  const operatorId = b.operator_id ?? null;
  snapshot(j, false);
  if (j.manual && j.manual.operatorId !== operatorId) { log(j, 'MANUAL_REJECTED'); return [409, 'LEASE_HELD', `Lease held by ${j.manual.operatorId ?? 'another operator'}`]; }
  j.manual = { phase: b.phase ?? AXIS[b.direction], operatorId, expiresAt: Date.now() + (b.ttl_seconds ?? 60) * 1000 };
  log(j, 'MANUAL_GRANTED');
  return [202, { accepted: true, mode: 'MANUAL' }];
}

function history(j, q) {
  const limit = Math.min(500, Number(q.get('limit') ?? 100));
  const before = q.get('before_id') ? Number(q.get('before_id')) : Infinity;
  const rows = j.history.filter((h) => h.id < before && (!q.get('event_type') || h.eventType === q.get('event_type'))
    && (!q.get('direction') || h.direction === q.get('direction')) && (!q.get('mode') || h.mode === q.get('mode')));
  const items = rows.slice(0, limit);
  return [200, { items, nextBeforeId: rows.length > limit ? items.at(-1).id : null }];
}

function route(method, path, q, b) {
  let m;
  if (method === 'GET' && path === '/api/health') return [200, { status: 'ok', junctions: junctions.size, uptimeSec: Math.floor(process.uptime()) }];
  if (path === '/api/junctions' && method === 'GET') return [200, [...junctions.values()].map((j) => snapshot(j))];
  if (path === '/api/junctions' && method === 'POST') {
    if (typeof b.name !== 'string' || !b.name.trim()) return [400, 'INVALID_PAYLOAD', 'name is required'];
    const id = b.id ?? String.fromCharCode(65 + junctions.size);
    if (junctions.has(id)) return [409, 'JUNCTION_EXISTS', `Junction ${id} already exists`];
    return [201, snapshot(create(id, b.name.trim()))];
  }
  if (path === '/api/telemetry/events' && method === 'POST') return telemetry(b);
  if (path === '/api/controller/ack' && method === 'POST') {
    const j = junctions.get(b.junction_id);
    if (!j) return [404, 'JUNCTION_NOT_FOUND', 'Unknown junction'];
    const s = snapshot(j);
    if (s.pendingCommand?.commandId !== b.command_id) return [200, { applied: false, outcome: 'ACK_IGNORED_UNKNOWN_COMMAND' }];
    if (b.result === 'ACK') j.frozen = ['AUTO_ACK', 'SLOW_ACK'].includes(j.behavior) ? null : s.desiredState;
    log(j, b.result === 'ACK' ? 'ACK_APPLIED' : b.result === 'NACK' ? 'NACK' : 'CONTROLLER_OFFLINE');
    return [200, { applied: b.result === 'ACK', outcome: 'ACK_APPLIED' }];
  }
  if ((m = path.match(/^\/api\/junctions\/([^/]+)(\/[a-z]+)?$/))) {
    const j = junctions.get(decodeURIComponent(m[1]));
    if (!j) return [404, 'JUNCTION_NOT_FOUND', 'Unknown junction'];
    if (!m[2] && method === 'GET') return [200, snapshot(j)];
    if (m[2] === '/commands' && method === 'POST') return command(j, b);
    if (m[2] === '/history' && method === 'GET') return history(j, q);
    if (m[2] === '/controller' && method === 'PUT') {
      if (!['AUTO_ACK', 'MANUAL_ACK', 'ALWAYS_NACK', 'OFFLINE', 'SLOW_ACK'].includes(b.behavior)) return [400, 'INVALID_PAYLOAD', 'Unknown behavior'];
      const before = snapshot(j, false).actualState;
      j.behavior = b.behavior; j.delayMs = b.delay_ms ?? (b.behavior === 'SLOW_ACK' ? 4000 : 200);
      j.frozen = ['AUTO_ACK', 'SLOW_ACK'].includes(b.behavior) ? null : before;
      return [200, snapshot(j)];
    }
  }
  return [404, 'NOT_FOUND', 'No such route'];
}

create('A', 'Junction A');
for (const [d, t] of [['EAST', 'FORKLIFT'], ['EAST', 'TRUCK'], ['NORTH', 'EMPLOYEE_VEHICLE']]) telemetry({ event_id: `seed-${d}-${t}`, event_type: 'VEHICLE_ARRIVED', vehicle_id: `${t[0]}${d[0]}0`, vehicle_type: t, sequence_no: 1, junction_id: 'A', direction: d });

createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* malformed JSON handled as empty */ }
    const [status, payload, message] = route(req.method, url.pathname, url.searchParams, body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status >= 400 ? { error: { code: payload, message } } : payload));
  });
}).listen(Number(process.env.PORT ?? 3000), () => console.log('mock server on', process.env.PORT ?? 3000));
