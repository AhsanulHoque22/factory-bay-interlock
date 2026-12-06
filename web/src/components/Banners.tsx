import type { RefObject } from 'react';
import type { ApiError } from '../api';
import { explain } from '../explain';
import { ago } from '../format';
import { useNow } from '../usePolling';

interface OutageProps {
  error: ApiError;
  failures: number;
  retryAt: number;
  lastOkAt: RefObject<number>;
  onRetry: () => void;
}

/** Shown while the backend is down. The static sentence is the alert; the ticking countdown is hidden from screen readers. */
export function OutageBanner({ error, failures, retryAt, lastOkAt, onRetry }: OutageProps) {
  const now = useNow(1000);
  const wait = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const last = lastOkAt.current;
  return (
    <div className="outage">
      <p role="alert">
        <strong>Backend unreachable.</strong>{' '}
        {error.status === 0 ? 'The console cannot connect to the API.' : `The API answered ${error.status} ${error.code}.`} {explain(error.code)}{' '}
        {last > 0 ? 'The screen shows the last known data and may be out of date. Do not rely on it for lamp state.' : 'Nothing has loaded yet.'}
      </p>
      <p className="outage-retry" aria-hidden="true">
        Attempt {failures} failed{last > 0 ? `, last good data ${ago(now, last)}` : ''}. {wait > 0 ? `Retrying in ${wait} s.` : 'Retrying now.'}
      </p>
      <button type="button" className="btn btn-light" onClick={onRetry}>Retry now</button>
    </div>
  );
}

export interface Notice {
  id: number;
  kind: 'error' | 'ok';
  title: string;
  code: string;
  status?: number;
  message: string;
}

export function NoticeBanner({ notice, onDismiss }: { notice: Notice; onDismiss: () => void }) {
  const words = explain(notice.code);
  return (
    <div className={`notice notice-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
      <div className="notice-body">
        <p className="notice-head">
          <strong>{notice.title}</strong>
          <code>{notice.status ? `${notice.status} ` : ''}{notice.code}</code>
        </p>
        <p>{notice.message}</p>
        {words && <p className="notice-words">{words}</p>}
      </div>
      <button type="button" className="icon-btn" onClick={onDismiss} aria-label={`Dismiss ${notice.title} message`}>
        Dismiss
      </button>
    </div>
  );
}
