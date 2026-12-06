import { DEFAULT_CONFIG, PHASE_OF, lampsOf, queuesOf, scoreBreakdown, waitMs, type Config, type JunctionState } from '../domain';

export interface ControllerInfo {
  behavior: string;
  delayMs: number;
}

/** JunctionState -> the API snapshot (docs/API_CONTRACT.md). */
export function toSnapshot(st: JunctionState, nowMs: number, controller: ControllerInfo, cfg: Config = DEFAULT_CONFIG) {
  const activeVehicles = Object.values(st.vehicles)
    .filter((v) => v.status === 'ACTIVE' && v.direction)
    .sort((a, b) => a.arrivedAt - b.arrivedAt || a.vehicleId.localeCompare(b.vehicleId))
    .map((v) => ({
      vehicleId: v.vehicleId,
      direction: v.direction,
      vehicleType: v.vehicleType,
      arrivedAt: v.arrivedAt,
      waitSec: Math.floor(waitMs(st, v, PHASE_OF[v.direction!], nowMs) / 1000),
    }));
  return {
    id: st.id,
    name: st.name,
    mode: st.mode,
    modeReason: st.mode === 'DEGRADED' ? st.degradedReason : null,
    controllerStatus: st.controllerStatus,
    desiredState: st.desired,
    actualState: st.actual,
    desiredSignals: lampsOf(st.desired),
    actualSignals: lampsOf(st.actual),
    queues: queuesOf(st.vehicles),
    activeVehicles,
    scores: scoreBreakdown(st, nowMs, cfg),
    manual: st.manual ? { phase: st.manual.phase, operatorId: st.manual.operatorId, expiresAt: st.manual.expiresAt } : null,
    pendingCommand: st.pending ? { commandId: st.pending.commandId, state: st.pending.state, purpose: st.pending.purpose } : null,
    controller: { behavior: controller.behavior, delayMs: controller.delayMs },
    serverTime: nowMs,
    updatedAt: st.updatedAt,
  };
}
