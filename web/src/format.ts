export const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour12: false });

export function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const label = (s: string) => s.replace(/_/g, ' ');

/** Scores can carry long fractions; show at most one decimal and drop a trailing .0. */
export const score = (n: number): string => String(Number(n.toFixed(1)));

/** "4 s ago" style age for a past local timestamp. */
export const ago = (now: number, then: number): string => {
  const s = Math.max(0, Math.round((now - then) / 1000));
  return s < 60 ? `${s} s ago` : `${Math.floor(s / 60)} min ${s % 60} s ago`;
};
