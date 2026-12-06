import { useSyncExternalStore } from 'react';

/**
 * Optional bearer token. Kept in sessionStorage only (gone when the tab closes, never localStorage).
 * 401 means a token is needed or wrong. 403 on a write means the token is read-only.
 */
const KEY = 'bay.apiToken';

export interface AuthState {
  token: string;
  /** The API answered 401 (or 403 on a read): ask the operator for a token. */
  needsAuth: boolean;
  /** The API answered 403 to a change: the token may look but not touch. */
  readOnly: boolean;
}

export type AuthFailure = 'needsAuth' | 'readOnly' | null;

/** Pure: what a response status means for auth, given the request method. */
export function classifyAuth(method: string, status: number): AuthFailure {
  if (status === 401) return 'needsAuth';
  if (status === 403) return method.toUpperCase() === 'GET' ? 'needsAuth' : 'readOnly';
  return null;
}

function load(): string {
  try {
    return sessionStorage.getItem(KEY) ?? '';
  } catch {
    return '';
  }
}

let state: AuthState = { token: load(), needsAuth: false, readOnly: false };
const listeners = new Set<() => void>();
const set = (next: AuthState) => {
  if (next.token === state.token && next.needsAuth === state.needsAuth && next.readOnly === state.readOnly) return;
  state = next;
  listeners.forEach((l) => l());
};

export const getToken = () => state.token;

export function setToken(token: string): void {
  const t = token.trim();
  try {
    if (t) sessionStorage.setItem(KEY, t);
    else sessionStorage.removeItem(KEY);
  } catch {
    /* storage blocked: the token still works for this page load */
  }
  set({ token: t, needsAuth: false, readOnly: false });
}

export function reportStatus(method: string, status: number): void {
  const failure = classifyAuth(method, status);
  if (failure) set({ ...state, [failure]: true });
  else if (status >= 200 && status < 300 && method.toUpperCase() === 'GET' && state.needsAuth) set({ ...state, needsAuth: false });
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const useAuth = (): AuthState => useSyncExternalStore(subscribe, () => state);
