import type { JunctionState, LampColor, Phase, SignalState } from './types';

export const SIGNAL_STATES: readonly SignalState[] = ['ALL_RED', 'NS_GREEN', 'NS_YELLOW', 'EW_GREEN', 'EW_YELLOW'];

/**
 * The only legal desired-state edges for normal operation. There is no
 * NS_GREEN <-> EW_GREEN edge, so a direct green-to-green change is not
 * expressible. FAILSAFE and RECOVERY commands may additionally jump to
 * ALL_RED from anywhere (see isAllowedTransition).
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<SignalState, readonly SignalState[]>> = {
  ALL_RED: ['NS_GREEN', 'EW_GREEN'],
  NS_GREEN: ['NS_YELLOW'],
  NS_YELLOW: ['ALL_RED'],
  EW_GREEN: ['EW_YELLOW'],
  EW_YELLOW: ['ALL_RED'],
};

export function isAllowedTransition(from: SignalState, to: SignalState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function isSignalState(s: unknown): s is SignalState {
  return typeof s === 'string' && (SIGNAL_STATES as readonly string[]).includes(s);
}

/** Phase that owns the green or yellow of a state, or null for ALL_RED. */
export function phaseOfSignal(s: SignalState): Phase | null {
  if (s === 'ALL_RED') return null;
  return s.startsWith('NS') ? 'NS' : 'EW';
}
export const isGreen = (s: SignalState) => s === 'NS_GREEN' || s === 'EW_GREEN';
export const isYellow = (s: SignalState) => s === 'NS_YELLOW' || s === 'EW_YELLOW';
export const greenOf = (p: Phase): SignalState => (p === 'NS' ? 'NS_GREEN' : 'EW_GREEN');
export const yellowOf = (p: Phase): SignalState => (p === 'NS' ? 'NS_YELLOW' : 'EW_YELLOW');

export function lampsOf(s: SignalState): Record<'NORTH' | 'SOUTH' | 'EAST' | 'WEST', LampColor> {
  const ns: LampColor = s === 'NS_GREEN' ? 'GREEN' : s === 'NS_YELLOW' ? 'YELLOW' : 'RED';
  const ew: LampColor = s === 'EW_GREEN' ? 'GREEN' : s === 'EW_YELLOW' ? 'YELLOW' : 'RED';
  return { NORTH: ns, SOUTH: ns, EAST: ew, WEST: ew };
}

/**
 * Throws if desired or actual is not a member of the closed set, if either
 * shows conflicting greens, or if desired is neither equal to actual, one
 * legal edge away, nor the fail-safe ALL_RED.
 */
export function assertSafe(state: Pick<JunctionState, 'desired' | 'actual'>): void {
  for (const [name, s] of [['desired', state.desired], ['actual', state.actual]] as const) {
    if (!isSignalState(s)) throw new Error(`UNSAFE: ${name} is not a valid signal state: ${String(s)}`);
    const l = lampsOf(s);
    if ((l.NORTH === 'GREEN' || l.SOUTH === 'GREEN') && (l.EAST === 'GREEN' || l.WEST === 'GREEN')) {
      throw new Error(`UNSAFE: ${name} shows conflicting greens`);
    }
  }
  const { desired, actual } = state;
  if (desired !== actual && desired !== 'ALL_RED' && !isAllowedTransition(actual, desired)) {
    throw new Error(`UNSAFE: desired ${desired} is not reachable from actual ${actual}`);
  }
}
