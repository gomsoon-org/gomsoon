import { Component, type ReactNode } from "react";

/** `onDisconnect` is null when the app shows this computer and there is nothing to disconnect. */
export function AppErrorView({
  error,
  onRetry,
  onDisconnect,
}: {
  error: unknown;
  onRetry: () => void;
  onDisconnect: (() => void) | null;
}) {
  return (
    <main className="gm-crash">
      <div role="alert">
        <h1>Something went wrong</h1>
        <p>
          {onDisconnect
            ? "Gomsoon could not show what the paired Mac sent."
            : "Gomsoon could not show this screen."}
        </p>
      </div>
      <div className="gm-crash-actions">
        <button type="button" className="ws-btn primary" onClick={onRetry}>
          Try again
        </button>
        {onDisconnect && (
          <button type="button" className="ws-btn danger" onClick={onDisconnect}>
            Disconnect
          </button>
        )}
      </div>
      <details>
        <summary>Details</summary>
        <pre className="gm-mono">{String(error)}</pre>
      </details>
    </main>
  );
}

/** The last resort, when the whole app cannot be drawn. */
export class AppErrorBoundary extends Component<
  { isRemote: () => boolean; reconnect: () => void; disconnect: () => void; children: ReactNode },
  { error: unknown; failed: boolean }
> {
  override state = { error: null as unknown, failed: false };

  static getDerivedStateFromError(error: unknown): { error: unknown; failed: boolean } {
    return { error, failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    // The app starts over with nothing loaded, and has to be told everything again.
    const start = () => this.setState({ error: null, failed: false });
    const retry = () => {
      this.props.reconnect();
      start();
    };
    const disconnect = () => {
      this.props.disconnect();
      start();
    };
    return (
      <AppErrorView
        error={this.state.error}
        onRetry={retry}
        onDisconnect={this.props.isRemote() ? disconnect : null}
      />
    );
  }
}
