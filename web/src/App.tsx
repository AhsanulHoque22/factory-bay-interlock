import { useCallback, useRef, useState } from 'react';
import { type Snapshot, getJunction, listJunctions } from './api';
import { sameJson, sameSnapshot } from './equal';
import { ModeAnnouncer } from './components/Announcer';
import { OutageBanner } from './components/Banners';
import { ControlPanel } from './components/ControlPanel';
import { History } from './components/History';
import { IntersectionView } from './components/IntersectionView';
import { EmptyState, JunctionBar } from './components/JunctionBar';
import { StressTest } from './components/StressTest';
import { TokenPanel } from './components/TokenPanel';
import { useAuth } from './auth';
import { usePolling } from './usePolling';

function Skeleton() {
  return (
    <div className="layout" aria-busy="true" aria-label="Loading junction">
      <div className="stack">
        <div className="skeleton" style={{ height: 520 }} />
        <div className="skeleton" style={{ height: 120 }} />
      </div>
      <div className="stack">
        <div className="skeleton" style={{ height: 460 }} />
        <div className="skeleton" style={{ height: 140 }} />
      </div>
    </div>
  );
}

export function App() {
  const auth = useAuth();
  const [tokenOpen, setTokenOpen] = useState(false);
  const list = usePolling(listJunctions, { intervalMs: 3000, enabled: true, resetKey: 'list', isEqual: sameJson });
  const [selected, setSelected] = useState<string | null>(null);
  const junctions = list.data;
  const activeId = junctions && junctions.length > 0 ? (junctions.find((j) => j.id === selected)?.id ?? junctions[0].id) : null;
  // Offset between the server clock and ours, for the lease countdown. A ref: it changes every poll and must not cause renders.
  const skew = useRef(0);
  const snap = usePolling(
    async (signal) => {
      const s = await getJunction(activeId ?? '', signal);
      skew.current = s.serverTime - Date.now();
      return s;
    },
    { intervalMs: 1000, enabled: activeId !== null, resetKey: activeId ?? '', isEqual: sameSnapshot },
  );

  const refreshSnap = snap.refresh;
  const refreshList = list.refresh;
  const onChanged = useCallback(() => {
    refreshSnap();
    refreshList();
  }, [refreshSnap, refreshList]);
  const onCreated = (s: Snapshot) => {
    setSelected(s.id);
    refreshList();
  };

  const authFailed = auth.needsAuth;
  const loadFailed = !!snap.error && !snap.error.isOutage && snap.error.status !== 404 && !authFailed;
  const outagePoll = [snap, list].find((p) => p.error?.isOutage);
  const outage = outagePoll?.error ?? null;
  // The list is polled slower than the open junction, so show the open junction's fresh mode in the bar.
  const barJunctions = junctions?.map((j) => (snap.data && j.id === snap.data.id ? { ...j, mode: snap.data.mode } : j));

  return (
    <>
      <a className="skip" href="#main">Skip to console</a>
      {outage && outagePoll && <OutageBanner error={outage} failures={outagePoll.failures} retryAt={outagePoll.retryAt} lastOkAt={outagePoll.lastOkAt} onRetry={onChanged} />}
      <header className="topbar">
        <h1>Bay Interlock <span className="muted">operator console</span></h1>
        {barJunctions && barJunctions.length > 0 && (
          <JunctionBar junctions={barJunctions} activeId={activeId} onSelect={setSelected} onCreated={onCreated} />
        )}
        <button type="button" className="btn btn-ghost token-btn" aria-expanded={tokenOpen} aria-controls="auth-h" onClick={() => setTokenOpen((o) => !o)}>
          API token{auth.token ? ' (set)' : ''}
        </button>
      </header>
      <main id="main" className={outage ? 'is-stale' : undefined}>
        <TokenPanel open={tokenOpen} onClose={() => setTokenOpen(false)} onSaved={onChanged} />
        {!junctions && !authFailed && !list.error && <Skeleton />}
        {!junctions && list.error && !list.error.isOutage && !authFailed && (
          <p role="alert" className="err-text">Could not load junctions: {list.error.code} {list.error.message}</p>
        )}
        {junctions && junctions.length === 0 && <EmptyState onCreated={onCreated} />}
        {activeId && !snap.data && !loadFailed && !authFailed && !outage && <Skeleton />}
        {activeId && !snap.data && loadFailed && (
          <p role="alert" className="err-text">Could not load {activeId}: {snap.error?.code} {snap.error?.message}</p>
        )}
        {activeId && snap.data && (
          <>
            <ModeAnnouncer snap={snap.data} />
            <div className="layout">
              <IntersectionView snap={snap.data} skew={skew} />
              <div className="stack">
                <ControlPanel snap={snap.data} onChanged={onChanged} />
                <StressTest junctionId={activeId} onChanged={onChanged} />
              </div>
            </div>
            <History junctionId={activeId} />
          </>
        )}
      </main>
    </>
  );
}
