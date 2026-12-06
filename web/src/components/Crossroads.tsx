import { DIRECTIONS, type Direction, type LampColor, type Snapshot } from '../api';
import { memo } from 'react';
import { label } from '../format';
import { countRender } from '../perf';

const COLORS: LampColor[] = ['RED', 'YELLOW', 'GREEN'];

function Lamp({ kind, color, dir }: { kind: 'Want' | 'Is'; color: LampColor; dir: Direction }) {
  return (
    <div className="lamp" role="img" aria-label={`${dir.toLowerCase()} ${kind === 'Want' ? 'desired' : 'actual'} lamp ${color}`} title={kind === 'Want' ? 'Desired: what the server last commanded' : 'Actual: what the controller confirmed it is showing'}>
      <div className="bulbs" aria-hidden="true">
        {COLORS.map((c) => (
          <span key={c} className={`bulb bulb-${c.toLowerCase()}${c === color ? ' on' : ''}`} />
        ))}
      </div>
      <div className="lamp-text" aria-hidden="true">
        <span>{kind === 'Want' ? 'Desired' : 'Actual'}</span>
        <strong className={`lamp-${color.toLowerCase()}`}>{color}</strong>
      </div>
    </div>
  );
}

function Approach({ dir, snap }: { dir: Direction; snap: Snapshot }) {
  const diverged = snap.desiredSignals[dir] !== snap.actualSignals[dir];
  const emergency = snap.activeVehicles.some((v) => v.direction === dir && v.vehicleType === 'EMERGENCY');
  return (
    <section className={`approach ap-${dir.toLowerCase()}${diverged ? ' diverged' : ''}`} aria-label={`${dir} approach`}>
      <header>
        <h3>{dir}</h3>
        <span className="queue" aria-label={`${snap.queues[dir]} vehicles queued`}>
          <strong>{snap.queues[dir]}</strong> waiting
        </span>
      </header>
      <div className="lamps">
        <Lamp kind="Want" color={snap.desiredSignals[dir]} dir={dir} />
        <Lamp kind="Is" color={snap.actualSignals[dir]} dir={dir} />
      </div>
      {(diverged || emergency) && (
        <p className="tags">
          {diverged && <span className="tag tag-warn">Not yet confirmed</span>}
          {emergency && <span className="tag tag-err">EMERGENCY</span>}
        </p>
      )}
    </section>
  );
}

function Cross({ snap }: { snap: Snapshot }) {
  countRender('Crossroads');
  const diverged = snap.desiredState !== snap.actualState;
  return (
    <div className="cross">
      <div className="road road-v" aria-hidden="true" />
      <div className="road road-h" aria-hidden="true" />
      {DIRECTIONS.map((d) => (
        <Approach key={d} dir={d} snap={snap} />
      ))}
      <div className={`hub${diverged ? ' diverged' : ''}`}>
        <span className="muted">Desired state</span>
        <strong>{label(snap.desiredState)}</strong>
        <span className="muted">Actual state</span>
        <strong>{label(snap.actualState)}</strong>
        {diverged && <span className="tag tag-warn">Not yet confirmed</span>}
      </div>
    </div>
  );
}

const emergencyDirs = (s: Snapshot) => s.activeVehicles.filter((v) => v.vehicleType === 'EMERGENCY').map((v) => v.direction).sort().join();

/** Only lamp-relevant fields decide a re-render; waiting-time ticks elsewhere in the snapshot do not. */
const sameView = (a: { snap: Snapshot }, b: { snap: Snapshot }) =>
  a.snap.desiredState === b.snap.desiredState &&
  a.snap.actualState === b.snap.actualState &&
  DIRECTIONS.every((d) => a.snap.queues[d] === b.snap.queues[d]) &&
  emergencyDirs(a.snap) === emergencyDirs(b.snap);

export const Crossroads = memo(Cross, sameView);
