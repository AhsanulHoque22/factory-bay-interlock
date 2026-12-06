import type { Snapshot } from './api';

/** Structural equality for plain JSON data. Cheap at this payload size and keeps object identity stable between polls. */
export const sameJson = <T,>(a: T, b: T): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A snapshot changes its serverTime on every request; that alone must not count as a change. */
export const sameSnapshot = (a: Snapshot, b: Snapshot): boolean => sameJson({ ...a, serverTime: 0 }, { ...b, serverTime: 0 });
