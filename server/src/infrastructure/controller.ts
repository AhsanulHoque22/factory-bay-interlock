import type { ControllerReply, ControllerStatus, SignalState } from '../domain/types';
import type { Clock } from './clock';

export type ControllerBehavior = 'AUTO_ACK' | 'MANUAL_ACK' | 'ALWAYS_NACK' | 'OFFLINE' | 'SLOW_ACK';

export interface BehaviorConfig {
  behavior: ControllerBehavior;
  delayMs?: number;
  /** Test hook: ACK reports this state instead of the applied one (simulates divergence). */
  reportedStateOverride?: SignalState;
}

interface Entry {
  behavior: ControllerBehavior;
  delayMs: number;
  override?: SignalState;
  plant: SignalState;
}

const DEFAULT_DELAY: Record<ControllerBehavior, number> = {
  AUTO_ACK: 200,
  MANUAL_ACK: 0,
  ALWAYS_NACK: 200,
  OFFLINE: 0,
  SLOW_ACK: 4000,
};

/** Simulated PLC. No HTTP, no domain logic. */
export class SimulatedController {
  private readonly junctions = new Map<string, Entry>();
  private readonly handles = new Set<unknown>();
  private disposed = false;

  constructor(private readonly deps: { clock: Clock; onReply: (junctionId: string, reply: ControllerReply) => void }) {}

  private entry(id: string): Entry {
    let e = this.junctions.get(id);
    if (!e) {
      e = { behavior: 'AUTO_ACK', delayMs: DEFAULT_DELAY.AUTO_ACK, plant: 'ALL_RED' };
      this.junctions.set(id, e);
    }
    return e;
  }

  setBehavior(junctionId: string, cfg: BehaviorConfig): void {
    const e = this.entry(junctionId);
    e.behavior = cfg.behavior;
    e.delayMs = cfg.delayMs ?? DEFAULT_DELAY[cfg.behavior];
    e.override = cfg.reportedStateOverride;
  }

  /** Forget a closed junction's simulated plant. */
  remove(junctionId: string): void {
    this.junctions.delete(junctionId);
  }

  getBehavior(junctionId: string): { behavior: ControllerBehavior; delayMs: number } {
    const e = this.entry(junctionId);
    return { behavior: e.behavior, delayMs: e.delayMs };
  }

  controllerStatus(junctionId: string): ControllerStatus {
    return this.entry(junctionId).behavior === 'OFFLINE' ? 'OFFLINE' : 'ONLINE';
  }

  /** What the simulated lamps actually show. */
  plantState(junctionId: string): SignalState {
    return this.entry(junctionId).plant;
  }

  send(junctionId: string, commandId: string, state: SignalState): void {
    if (this.disposed) return;
    const e = this.entry(junctionId);
    e.plant = state;
    const { behavior, delayMs, override } = e;
    let reply: ControllerReply;
    if (behavior === 'AUTO_ACK' || behavior === 'SLOW_ACK') {
      reply = { commandId, result: 'ACK', reportedState: override ?? state };
    } else if (behavior === 'ALWAYS_NACK') {
      reply = { commandId, result: 'NACK' };
    } else return; // MANUAL_ACK and OFFLINE stay silent
    const h = this.deps.clock.setTimeout(() => {
      this.handles.delete(h);
      if (!this.disposed) this.deps.onReply(junctionId, reply);
    }, delayMs);
    this.handles.add(h);
  }

  /** Cancel every pending reply; later sends are no-ops. */
  dispose(): void {
    this.disposed = true;
    for (const h of this.handles) this.deps.clock.clearTimeout(h);
    this.handles.clear();
  }
}
