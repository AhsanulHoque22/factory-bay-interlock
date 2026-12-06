import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type Snapshot, getJunction, listJunctions } from './api';
import { sameJson, sameSnapshot } from './equal';
import { ModeAnnouncer } from './components/Announcer';
import { NoticeBanner, OutageBanner } from './components/Banners';
import { ControlPanel } from './components/ControlPanel';
import { Demo } from './components/Demo';
import { EvalSuite } from './components/EvalSuite';
import { History } from './components/History';
import { LiveJunction, Waiting } from './components/IntersectionView';
import { Legend } from './components/Legend';
import { Matrix } from './components/Matrix';
import { metricsStore } from './metricsStore';
import { StatusBanner } from './components/StatusBanner';
import { useNotices } from './components/useNotices';
import { EmptyState, JunctionBar } from './components/JunctionBar';
import { StressTest } from './components/StressTest';
import { TokenPanel } from './components/TokenPanel';
import { useAuth } from './auth';
import { usePolling } from './usePolling';

function Skeleton() {
  return (
    <div className="stack" aria-busy="true" aria-label="Loading junction">
      <div className="skeleton" style={{ height: 96 }} />
      <div className="skeleton" style={{ height: 460 }} />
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
      metricsStore.feed(s);
      return s;
    },
    { intervalMs: 1000, enabled: activeId !== null, resetKey: activeId ?? '', isEqual: sameSnapshot },
  );

  const refreshSnap = snap.refresh;
  const refreshList = list.refresh;
  const [tick, setTick] = useState(0);
  const onChanged = useCallback(() => {
    refreshSnap();
    refreshList();
    setTick((t) => t + 1);
  }, [refreshSnap, refreshList]);
  const { notices, act, dismiss } = useNotices(onChanged);
  const d = snap.data;
  // What makes the audit log grow: when this changes the history is fetched again.
  const signature = useMemo(
    () => (d ? JSON.stringify([d.updatedAt, d.mode, d.modeReason, d.desiredState, d.actualState, d.pendingCommand?.commandId, d.manual?.operatorId, d.activeVehicles.length]) : ''),
    [d],
  );
  const onCreated = (s: Snapshot) => {
    setSelected(s.id);
    refreshList();
  };

  const ready = !!(activeId && snap.data);
  const leftRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const [stickyOk, setStickyOk] = useState(false);
  // On wide screens the junction must fit its pane without scrolling: shrink it modestly (never below 70%) when it does not.
  useEffect(() => {
    const fit = () => {
      const inner = innerRef.current, pane = leftRef.current;
      if (!inner || !pane) return;
      inner.style.zoom = '1';
      if (window.innerWidth < 1100) return;
      const z = Math.max(0.7, Math.min(1, pane.clientHeight / inner.offsetHeight));
      inner.style.zoom = z < 1 ? String(z) : '1';
    };
    fit();
    window.addEventListener('resize', fit);
    const t = window.setInterval(fit, 2000); // content height changes a little with modes and banners
    return () => { window.removeEventListener('resize', fit); window.clearInterval(t); };
  }, [ready]);
  useEffect(() => {
    // Below 1100 px the junction sticks to the top only when it leaves most of the screen for the controls.
    const el = leftRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStickyOk(el.offsetHeight < window.innerHeight * 0.45));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ready]);

  const authFailed = auth.needsAuth;
  const loadFailed = !!snap.error && !snap.error.isOutage && snap.error.status !== 404 && !authFailed;
  const outagePoll = [snap, list].find((p) => p.error?.isOutage);
  const outage = outagePoll?.error ?? null;
  // The list is polled slower than the open junction, so show the open junction's fresh mode in the bar.
  const barJunctions = junctions?.map((j) => (snap.data && j.id === snap.data.id ? { ...j, mode: snap.data.mode } : j));

  return (
    <>
      <a className="skip" href="#live-pane">Skip to live junction</a>
      <a className="skip skip-2" href="#scroll-pane">Skip to controls</a>
      {outage && outagePoll && <OutageBanner error={outage} failures={outagePoll.failures} retryAt={outagePoll.retryAt} lastOkAt={outagePoll.lastOkAt} onRetry={onChanged} />}
      <header className="topbar">
        <h1>Bay Interlock</h1>
        {barJunctions && barJunctions.length > 0 && (
          <JunctionBar junctions={barJunctions} activeId={activeId} onSelect={setSelected} onCreated={onCreated} onClosed={onChanged} />
        )}
        <button type="button" className="btn btn-ghost token-btn" aria-expanded={tokenOpen} aria-controls="auth-h" onClick={() => setTokenOpen((o) => !o)}>
          API token{auth.token ? ' (set)' : ''}
        </button>
      </header>
      <main id="main" className={`split${ready ? '' : ' single'}${outage ? ' is-stale' : ''}`}>
        {ready && snap.data && (
          <div className={`pane-left${outage ? ' is-stale' : ''}${stickyOk ? ' sticky-ok' : ''}`} id="live-pane" ref={leftRef} tabIndex={-1} aria-label="Live junction">
            <div className="pane-left-inner" ref={innerRef}>
              <ModeAnnouncer snap={snap.data} />
              <StatusBanner snap={snap.data} skew={skew} />
              <LiveJunction snap={snap.data} skew={skew} />
            </div>
          </div>
        )}
        <div className={`pane-right${outage ? ' is-stale' : ''}`} id="scroll-pane" tabIndex={-1} aria-label="Controls, measurements and history">
          {junctions && junctions.length === 0 && <EmptyState onCreated={onCreated} />}
          <div className="intro">
            <p className="lede">A traffic-light controller for a factory junction. Vehicles queue on four approaches, the backend decides who gets green and keeps the lights safe, and this page shows it live. The junction on the left stays in view. Read the right side top to bottom.</p>
            <Legend />
          </div>
          <TokenPanel open={tokenOpen} onClose={() => setTokenOpen(false)} onSaved={onChanged} />
          {!junctions && !authFailed && !list.error && <Skeleton />}
          {!junctions && list.error && !list.error.isOutage && !authFailed && (
            <p role="alert" className="err-text">Could not load junctions: {list.error.code} {list.error.message}</p>
          )}
          {activeId && !snap.data && !loadFailed && !authFailed && !outage && <Skeleton />}
          {activeId && !snap.data && loadFailed && (
            <p role="alert" className="err-text">Could not load {activeId}: {snap.error?.code} {snap.error?.message}</p>
          )}
          {ready && snap.data && activeId && (
            <>
              <Demo key={snap.data.id} snap={snap.data} act={act} />
              <EvalSuite />
              <Matrix junctionId={activeId} signature={signature} tick={tick} />
              <Waiting snap={snap.data} />
              <ControlPanel snap={snap.data} act={act} />
              <StressTest junctionId={activeId} onChanged={onChanged} />
              <History junctionId={activeId} signature={signature} tick={tick} />
            </>
          )}
        </div>
        <div className="toasts" aria-live="polite">
          {notices.map((n) => <NoticeBanner key={n.id} notice={n} onDismiss={() => dismiss(n.id)} />)}
        </div>
      </main>
    </>
  );
}
