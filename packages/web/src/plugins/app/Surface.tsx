/**
 * The box a plugin's part is drawn in. A render that throws is shown here and nowhere else, and so
 * is a handler of the app's parts that fails.
 */
import { Component, createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { message } from "./runtime.js";

const ReportContext = createContext<(error: unknown) => void>((error) => console.error(error));

/** Runs a handler from a plugin and shows what goes wrong, now or later, in the surface. */
export function usePluginHandler(): (handler: () => unknown) => Promise<void> {
  const report = useContext(ReportContext);
  return useCallback(
    async (handler) => {
      try {
        await handler();
      } catch (error) {
        report(error);
      }
    },
    [report],
  );
}

class Boundary extends Component<
  { fallback: (error: string, retry: () => void) => ReactNode; children: ReactNode },
  { error: string | null }
> {
  state = { error: null as string | null };

  static getDerivedStateFromError(error: unknown) {
    return { error: message(error) };
  }

  render() {
    return this.state.error === null
      ? this.props.children
      : this.props.fallback(this.state.error, () => this.setState({ error: null }));
  }
}

/** A failure is forgotten with the surface, so give it a new `key` for new content. */
export function Surface(props: {
  plugin: string;
  fallback?: (error: string, retry: () => void) => ReactNode;
  children: ReactNode;
}) {
  const [failure, setFailure] = useState<string | null>(null);
  const report = useCallback((error: unknown) => {
    console.error(error);
    setFailure(message(error));
  }, []);
  const fallback =
    props.fallback ??
    ((error: string, retry: () => void) => (
      <p className="pl-failure" role="alert">
        <span>
          {props.plugin} failed: {error}
        </span>
        <button type="button" className="ws-btn" onClick={retry}>
          Try again
        </button>
      </p>
    ));
  return (
    <ReportContext.Provider value={report}>
      <Boundary fallback={fallback}>
        {props.children}
      </Boundary>
      {failure !== null && (
        <p className="pl-failure" role="alert">
          <span>
            {props.plugin}: {failure}
          </span>
          <button type="button" className="ws-btn" onClick={() => setFailure(null)}>
            Dismiss
          </button>
        </p>
      )}
    </ReportContext.Provider>
  );
}
