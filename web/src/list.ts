// Long lists show ten rows at a time: emergencies first, then the longest wait.
import type { ActiveVehicle } from './api';

export const LIST_LIMIT = 10;

export const orderVehicles = (vs: ActiveVehicle[]): ActiveVehicle[] =>
  vs.slice().sort((a, b) => Number(b.vehicleType === 'EMERGENCY') - Number(a.vehicleType === 'EMERGENCY') || b.waitSec - a.waitSec || a.arrivedAt - b.arrivedAt);

export interface Sliced<T> {
  shown: T[];
  hidden: number;
  total: number;
}
export function sliceList<T>(items: T[], expanded: boolean, limit = LIST_LIMIT): Sliced<T> {
  const shown = expanded ? items : items.slice(0, limit);
  return { shown, hidden: items.length - shown.length, total: items.length };
}
