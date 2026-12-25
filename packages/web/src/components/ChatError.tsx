import { Component, useState, type ReactNode } from "react";

/** Resolves to an error message, or null once the chat has been loaded again. */
export type ReloadChat = () => Promise<string | null>;

export function ChatErrorView({
  loading,
  error,
  onReload,
}: {
  loading: boolean;
  error: string | null;
  onReload: () => void;
}) {
  return (
    <div className="ws-chat-error" role="alert">
      <h2>This chat could not be shown</h2>
      <p>The app could not read part of it. Your other chats still work.</p>
      {error && <p>{error}</p>}
      <button type="button" className="ws-btn primary" disabled={loading} onClick={onReload}>
        {loading ? "Loading…" : "Load again"}
      </button>
    </div>
  );
}

/** In the place of one chat, so that the connection and everything else go on. */
export function ChatError({ onReload }: { onReload: ReloadChat }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reload = async () => {
    setLoading(true);
    setError(null);
    setError(await onReload());
    setLoading(false);
  };
  return <ChatErrorView loading={loading} error={error} onReload={() => void reload()} />;
}

/** Shows the error in place of a chat that the app failed to draw. */
export class ChatErrorBoundary extends Component<
  { onReload: ReloadChat; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const reload = async () => {
      const error = await this.props.onReload();
      if (error === null) this.setState({ failed: false });
      return error;
    };
    return <ChatError onReload={reload} />;
  }
}
