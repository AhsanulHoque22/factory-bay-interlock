import type { ReactNode } from 'react';

/** Numbered page section with a one-line plain description. */
export function Section({ n, id, title, desc, children }: { n: number; id: string; title: string; desc: string; children: ReactNode }) {
  return (
    <section className="sec" id={id} aria-labelledby={`${id}-h`}>
      <header className="sec-head">
        <span className="sec-n" aria-hidden="true">{n}</span>
        <div>
          <h2 id={`${id}-h`}>{title}</h2>
          <p className="desc">{desc}</p>
        </div>
      </header>
      <div className="sec-body">{children}</div>
    </section>
  );
}

/** The API call behind a control, so the UI maps onto the backend. */
export const Endpoint = ({ children }: { children: string }) => <code className="ep">{children}</code>;

/** Control slot: the button, one line on what it does, and the endpoint it calls. */
export function Action({ children, hint, endpoint }: { children: ReactNode; hint: string; endpoint?: string }) {
  return (
    <div className="act">
      {children}
      <p className="hint">{hint}{endpoint && <> <Endpoint>{endpoint}</Endpoint></>}</p>
    </div>
  );
}
