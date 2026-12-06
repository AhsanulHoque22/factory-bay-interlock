import { useCallback, useRef, useState } from 'react';
import { toApiError } from '../api';
import type { Notice } from './Banners';

export type Act = (title: string, fn: () => Promise<string>) => () => Promise<void>;

/** Result messages for every operator action, shared by the demo strip and the control sections. */
export function useNotices(onChanged: () => void) {
  const [notices, setNotices] = useState<Notice[]>([]);
  const nextId = useRef(0);
  const act: Act = useCallback(
    (title, fn) => async () => {
      const id = nextId.current++;
      try {
        const message = await fn();
        setNotices((n) => [{ id, kind: 'ok' as const, title, code: 'OK', message }, ...n.filter((x) => x.kind === 'error')].slice(0, 3));
      } catch (e) {
        const err = toApiError(e);
        setNotices((n) => [{ id, kind: 'error' as const, title, code: err.code, status: err.status, message: err.message }, ...n].slice(0, 3));
      }
      onChanged();
    },
    [onChanged],
  );
  const dismiss = useCallback((id: number) => setNotices((all) => all.filter((x) => x.id !== id)), []);
  return { notices, act, dismiss };
}
