import type { FastifyInstance } from 'fastify';
import { AppError, type Coordinator } from '../application/coordinator';
import { PHASE_OF, type OperatorCommand, type Phase, type TelemetryEvent } from '../domain';
import type { SimulatedController } from '../infrastructure/controller';
import type { Store } from '../infrastructure/store';
import { RAW_STATE_KEYS, ackBody, commandBody, controllerBody, createJunctionBody, historyQuery, parse, telemetryBody } from './schemas';

export interface RouteDeps {
  coordinator: Coordinator;
  store: Store;
  controller: SimulatedController;
  /** false removes the plant-simulation endpoints entirely (they answer 404). */
  enableSimulator: boolean;
  /** Extra route config for the stricter rate-limit bucket (simulator and creation endpoints). */
  strictConfig: Record<string, unknown>;
  /** Extra read-only routes registered inside the authenticated scope (metrics). */
  extra?: (app: FastifyInstance) => void;
}

const read = { config: { perm: 'read' as const } };
const operate = { config: { perm: 'operate' as const } };

/** All routes here live in the authenticated scope. Each declares the permission it needs; no perm means any valid token. */
export function registerRoutes(app: FastifyInstance, { coordinator, store, controller, enableSimulator, strictConfig, extra }: RouteDeps): void {
  const requireJunction = (id: string) => {
    if (!store.hasJunction(id)) throw new AppError(404, 'JUNCTION_NOT_FOUND', `Junction ${id} not found`);
  };

  extra?.(app);

  app.post('/api/junctions', { config: { perm: 'admin', ...strictConfig } }, async (req, reply) => {
    const b = parse(createJunctionBody, req.body);
    reply.code(201);
    return coordinator.createJunction(b.id, b.name);
  });
  app.delete<{ Params: { id: string } }>('/api/junctions/:id', { config: { perm: 'admin', ...strictConfig } }, async (req) => coordinator.closeJunction(req.params.id));
  app.get('/api/junctions', read, async () => coordinator.list());
  app.get<{ Params: { id: string } }>('/api/junctions/:id', read, async (req) => coordinator.get(req.params.id));

  app.post('/api/telemetry/events', operate, async (req) => {
    const b = parse(telemetryBody, req.body);
    const event: TelemetryEvent = {
      eventId: b.event_id,
      type: b.event_type,
      vehicleId: b.vehicle_id,
      vehicleType: b.vehicle_type,
      sequenceNo: b.sequence_no,
      timestamp: b.timestamp,
      ...(b.event_type === 'VEHICLE_ARRIVED' && b.direction ? { direction: b.direction } : {}),
    };
    // Hash the normalised payload (timestamp excluded by hashPayload). Direction is ignored on CLEARED.
    const payload = {
      event_id: b.event_id, event_type: b.event_type, vehicle_id: b.vehicle_id, vehicle_type: b.vehicle_type,
      sequence_no: b.sequence_no, junction_id: b.junction_id ?? null, direction: event.direction ?? null,
    };
    return coordinator.ingestTelemetry({ event, payload, ...(b.junction_id ? { junctionId: b.junction_id } : {}) });
  });

  app.post<{ Params: { id: string } }>('/api/junctions/:id/commands', operate, async (req, reply) => {
    const raw = req.body;
    if (raw && typeof raw === 'object' && RAW_STATE_KEYS.some((k) => k in raw)) {
      throw new AppError(400, 'RAW_STATE_WRITE_REJECTED', 'Clients cannot write signal state; send a command instead');
    }
    const b = parse(commandBody, raw);
    // With auth on, identity comes ONLY from the token (a body operator_id would allow lease takeover and audit spoofing).
    // With auth off (dev mode) there is no principal, so the body value is honoured.
    const operatorId = req.principal ? req.principal.name : b.operator_id;
    let command: OperatorCommand;
    if (b.command === 'RETURN_TO_AUTOMATIC') {
      command = { command: 'RETURN_TO_AUTOMATIC', ...(operatorId ? { operatorId } : {}) };
    } else {
      const phase: Phase = b.phase ?? PHASE_OF[b.direction!];
      command = {
        command: 'MANUAL_GREEN_REQUEST',
        phase,
        ...(operatorId ? { operatorId } : {}),
        ...(b.ttl_seconds !== undefined ? { ttlMs: Math.round(b.ttl_seconds * 1000) } : {}),
      };
    }
    const res = await coordinator.operate(req.params.id, command);
    reply.code(202);
    return res;
  });

  // Plant simulation: a forged ACK or a flipped fault mode defeats the interlock, so these exist only when enabled.
  if (enableSimulator) {
    app.post('/api/controller/ack', { config: { perm: 'simulate', ...strictConfig } }, async (req) => {
      const b = parse(ackBody, req.body);
      requireJunction(b.junction_id);
      const reply = {
        commandId: b.command_id,
        result: b.result,
        ...(b.reported_state ? { reportedState: b.reported_state } : {}),
      };
      if (b.delay_ms) {
        // Contract gap: the outcome is unknown until delivery, so report a scheduled marker.
        coordinator.deliverReplyLater(b.junction_id, reply, b.delay_ms);
        return { applied: false, outcome: 'DELIVERY_SCHEDULED' };
      }
      const o = await coordinator.handleReply(b.junction_id, reply);
      return { applied: o.code === 'ACK_APPLIED', outcome: o.code };
    });

    // No junction lock needed: setBehavior is a synchronous in-memory write, and the coordinator calls
    // controller.send synchronously, so the two can never interleave mid-update.
    app.put<{ Params: { id: string } }>('/api/junctions/:id/controller', { config: { perm: 'simulate', ...strictConfig } }, async (req) => {
      const b = parse(controllerBody, req.body);
      requireJunction(req.params.id);
      controller.setBehavior(req.params.id, { behavior: b.behavior, ...(b.delay_ms !== undefined ? { delayMs: b.delay_ms } : {}) });
      return coordinator.get(req.params.id);
    });
  }

  app.get<{ Params: { id: string } }>('/api/junctions/:id/history', read, async (req) => {
    const q = parse(historyQuery, req.query);
    requireJunction(req.params.id);
    return store.queryAudit(req.params.id, {
      ...(q.event_type ? { eventType: q.event_type } : {}),
      ...(q.direction ? { direction: q.direction } : {}),
      ...(q.mode ? { mode: q.mode } : {}),
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
      ...(q.before_id !== undefined ? { beforeId: q.before_id } : {}),
    });
  });
}
