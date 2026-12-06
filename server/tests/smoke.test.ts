import { describe, it, expect } from 'vitest';
import { PHASE_OF, DEFAULT_CONFIG } from '../src/domain/types';
describe('toolchain smoke', () => {
  it('imports the domain contract', () => {
    expect(PHASE_OF.NORTH).toBe('NS');
    expect(DEFAULT_CONFIG.YELLOW_MS + DEFAULT_CONFIG.ALL_RED_MS).toBe(7000);
  });
});
