export const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour12: false });

export function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const label = (s: string) => s.replace(/_/g, ' ');
