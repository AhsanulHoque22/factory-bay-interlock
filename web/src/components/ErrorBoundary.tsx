import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State {
  error: Error | null;
}

/** Last line of defence: a render bug shows a recoverable message instead of a blank page. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Console crashed while rendering', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="crash" role="alert">
        <h1>The console hit an unexpected error</h1>
        <p>No command was sent because of this. Reload to continue; the junction keeps running on its own.</p>
        <p className="muted"><code>{this.state.error.message}</code></p>
        <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>Reload the console</button>
      </main>
    );
  }
}
