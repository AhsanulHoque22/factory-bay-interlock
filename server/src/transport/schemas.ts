import { z } from 'zod';
import { AppError } from '../application/coordinator';

const DIRECTION = z.enum(['NORTH', 'SOUTH', 'EAST', 'WEST']);
const PHASE = z.enum(['NS', 'EW']);
const SIGNAL = z.enum(['ALL_RED', 'NS_GREEN', 'NS_YELLOW', 'EW_GREEN', 'EW_YELLOW']);
const MODE = z.enum(['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED']);

export const createJunctionBody = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,12}$/).optional(),
  name: z.string().min(1).max(40),
});

export const telemetryBody = z
  .object({
    event_id: z.string().min(1).max(200),
    event_type: z.enum(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED']),
    vehicle_id: z.string().min(1).max(64),
    vehicle_type: z.enum(['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE']),
    sequence_no: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    timestamp: z.union([z.string().min(1).max(64), z.number()]),
    junction_id: z.string().min(1).max(12).optional(),
    direction: DIRECTION.optional(),
  })
  .refine((b) => b.event_type !== 'VEHICLE_ARRIVED' || b.direction !== undefined, {
    message: 'direction is required for VEHICLE_ARRIVED',
    path: ['direction'],
  });

export const RAW_STATE_KEYS = ['state', 'signals', 'desired_state', 'actual_state'] as const;

export const commandBody = z
  .object({
    command: z.enum(['MANUAL_GREEN_REQUEST', 'RETURN_TO_AUTOMATIC']),
    direction: DIRECTION.optional(),
    phase: PHASE.optional(),
    operator_id: z.string().min(1).max(64).optional(),
    ttl_seconds: z.number().positive().finite().optional(),
  })
  .superRefine((b, ctx) => {
    if (b.command !== 'MANUAL_GREEN_REQUEST') return;
    if (!b.direction && !b.phase) ctx.addIssue({ code: 'custom', message: 'direction or phase is required', path: ['phase'] });
    if (b.direction && b.phase && (b.direction === 'NORTH' || b.direction === 'SOUTH') !== (b.phase === 'NS')) {
      ctx.addIssue({ code: 'custom', message: 'direction and phase disagree', path: ['phase'] });
    }
  });

export const ackBody = z
  .object({
    junction_id: z.string().min(1).max(12),
    command_id: z.string().min(1).max(100),
    result: z.enum(['ACK', 'NACK', 'OFFLINE']),
    reported_state: SIGNAL.optional(),
    delay_ms: z.number().int().min(0).max(60_000).optional(),
  })
  .refine((b) => b.result !== 'ACK' || b.reported_state !== undefined, {
    message: 'reported_state is required for ACK',
    path: ['reported_state'],
  });

export const controllerBody = z.object({
  behavior: z.enum(['AUTO_ACK', 'MANUAL_ACK', 'ALWAYS_NACK', 'OFFLINE', 'SLOW_ACK']),
  delay_ms: z.number().int().min(0).max(60_000).optional(),
});

export const historyQuery = z.object({
  event_type: z.string().min(1).max(64).optional(),
  direction: DIRECTION.optional(),
  mode: MODE.optional(),
  limit: z.coerce.number().int().min(1).optional(),
  before_id: z.coerce.number().int().min(0).optional(),
});

export function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data ?? {});
  if (r.success) return r.data;
  const msg = r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
  throw new AppError(400, 'INVALID_PAYLOAD', msg);
}
