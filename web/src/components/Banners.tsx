import type { ApiError } from '../api';
import { explain } from '../explain';

export function OutageBanner({ error }: { error: ApiError }) {
  return (
    <div className="outage" role="alert">
      <strong>Backend unreachable.</strong>{' '}
      {error.status === 0 ? 'The console cannot connect to the API.' : `The API answered ${error.status} ${error.code}.`} Showing the last known data and retrying every second. This banner clears itself on recovery.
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
