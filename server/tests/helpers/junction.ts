import type { JunctionState } from '../../src/domain/types';

export function makeJunction(id: string, over: Partial<JunctionState> = {}): JunctionState {
  return {
    id,
    name: `Junction ${id}`,
    mode: 'AUTOMATIC',
    degradedReason: null,
    controllerStatus: 'ONLINE',
    desired: 'ALL_RED',
    actual: 'ALL_RED',
    targetPhase: null,
    epoch: 0,
    cmdSeq: 0,
    pending: null,
    stateSince: 1000,
    greenStartedAt: null,
    redSince: { NS: 1000, EW: 1000 },
    allRedSince: 1000,
    manual: null,
    recoveryCause: null,
    actualSince: 1000,
    vehicles: {},
    updatedAt: 1000,
    ...over,
  };
}
