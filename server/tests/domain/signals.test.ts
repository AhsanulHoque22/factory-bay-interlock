import { describe, it, expect } from 'vitest';
import { ALLOWED_TRANSITIONS, assertSafe, isAllowedTransition, lampsOf } from '../../src/domain/signals';
import { createJunctionState } from '../../src/domain/engine';
import type { SignalState } from '../../src/domain/types';

const ALL: SignalState[] = ['ALL_RED', 'NS_GREEN', 'NS_YELLOW', 'EW_GREEN', 'EW_YELLOW'];

describe('signal table', () => {
  it('has no direct NS_GREEN <-> EW_GREEN edge, and no green-to-green path of length 1', () => {
    expect(isAllowedTransition('NS_GREEN', 'EW_GREEN')).toBe(false);
    expect(isAllowedTransition('EW_GREEN', 'NS_GREEN')).toBe(false);
  });
  it('only allows GREEN -> YELLOW -> ALL_RED -> GREEN', () => {
    expect(ALLOWED_TRANSITIONS.NS_GREEN).toEqual(['NS_YELLOW']);
    expect(ALLOWED_TRANSITIONS.NS_YELLOW).toEqual(['ALL_RED']);
    expect(ALLOWED_TRANSITIONS.ALL_RED).toEqual(['NS_GREEN', 'EW_GREEN']);
  });
  it('never shows conflicting greens in any lamp set', () => {
    for (const s of ALL) {
      const l = lampsOf(s);
      expect(!(l.NORTH === 'GREEN' && l.EAST === 'GREEN')).toBe(true);
      expect(l.NORTH).toBe(l.SOUTH);
      expect(l.EAST).toBe(l.WEST);
    }
    expect(lampsOf('NS_YELLOW')).toEqual({ NORTH: 'YELLOW', SOUTH: 'YELLOW', EAST: 'RED', WEST: 'RED' });
  });
  it('assertSafe accepts a fresh junction and rejects corrupted desired or actual', () => {
    const s = createJunctionState('A', 'Junction A', 0);
    expect(() => assertSafe(s)).not.toThrow();
    expect(() => assertSafe({ ...s, desired: 'BOTH_GREEN' as SignalState })).toThrow();
    expect(() => assertSafe({ ...s, actual: 'BOTH_GREEN' as SignalState })).toThrow();
  });
  it('assertSafe rejects a desired state that skips the clearance sequence', () => {
    const s = createJunctionState('A', 'Junction A', 0);
    expect(() => assertSafe({ ...s, desired: 'EW_GREEN', actual: 'NS_GREEN' })).toThrow();
  });
});
