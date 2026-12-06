import { useCallback, useState } from 'react';
import { type Snapshot, getJunction, listJunctions } from './api';
import { OutageBanner } from './components/Banners';
import { ControlPanel } from './components/ControlPanel';
import { History } from './components/History';
import { IntersectionView } from './components/IntersectionView';
import { EmptyState, JunctionBar } from './components/JunctionBar';
import { StressTest } from './components/StressTest';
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
  const list = usePolling(listJunctions, 3000, true, 'list');
  const [selected, setSelected] = useState<string | null>(null);
  const junctions = list.data;
  const activeId = junctions && junctions.length > 0 ? (junctions.find((j) => j.id === selected)?.id ?? junctions[0].id) : null;
  const snap = usePolling((s) => getJunction(activeId ?? '', s), 1000, activeId !== null, activeId ?? '');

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

  const loadFailed = !!snap.error && !snap.error.isOutage && snap.error.status !== 404;
  const outage = [snap.error, list.error].find((e) => e?.isOutage) ?? null;

  return (
    <>
      <a className="skip" href="#main">Skip to console</a>
      {outage && <OutageBanner error={outage} />}
      <header className="topbar">
        <h1>Bay Interlock <span className="muted">operator console</span></h1>
        {junctions && junctions.length > 0 && (
          <JunctionBar junctions={junctions} activeId={activeId} onSelect={setSelected} onCreated={onCreated} />
        )}
      </header>
      <main id="main">
        {!junctions && <Skeleton />}
        {junctions && junctions.length === 0 && <EmptyState onCreated={onCreated} />}
        {activeId && !snap.data && !loadFailed && <Skeleton />}
        {activeId && !snap.data && loadFailed && (
          <p role="alert" className="err-text">Could not load {activeId}: {snap.error?.code} {snap.error?.message}</p>
        )}
        {activeId && snap.data && (
          <>
            <div className="layout">
              <IntersectionView snap={snap.data} fetchedAt={snap.fetchedAt} />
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
