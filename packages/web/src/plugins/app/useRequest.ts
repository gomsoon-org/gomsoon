import { useEffect, useState, useSyncExternalStore } from "react";
import type { Result } from "@gomsoon/plugin-sdk/app";

interface Env {
  request: (pluginId: string, name: string, input: unknown) => Promise<unknown>;
  subscribe: (listener: () => void) => () => void;
  /** Goes up when a plugin may have changed, or the app may have missed something. */
  epoch: () => number;
}

/** One request at a time: news that arrives meanwhile asks once more, after the answer. */
export function createRefresher(again: () => void) {
  let underWay = false;
  let stale = false;
  return {
    news(): void {
      if (underWay) stale = true;
      else again();
    },
    started(): void {
      underWay = true;
      stale = false;
    },
    answered(): void {
      underWay = false;
      if (stale) again();
    },
    /** Its answer is no longer wanted: the question changed or nobody is looking. */
    dropped(): void {
      underWay = false;
    },
  };
}

export function createUseRequest(env: Env) {
  return function useRequest(
    pluginId: string,
    name: string,
    input: unknown,
    refreshOn: string[],
    subscribe: (name: string, listener: () => void) => () => void,
  ): Result<unknown> {
    const epoch = useSyncExternalStore(env.subscribe, env.epoch);
    const [turn, setTurn] = useState(0);
    const key = JSON.stringify([name, input ?? null]);
    const [state, setState] = useState<{ key: string; data: unknown; error: string | null; loading: boolean }>({
      key,
      data: undefined,
      error: null,
      loading: true,
    });
    const names = refreshOn.join("\n");
    const [refresher] = useState(() => createRefresher(() => setTurn((n) => n + 1)));

    useEffect(() => {
      const stops = names ? names.split("\n").map((event) => subscribe(event, refresher.news)) : [];
      return () => stops.forEach((stop) => stop());
      // `subscribe` belongs to the running copy of the plugin, which outlives its components.
    }, [names, subscribe]);

    useEffect(() => {
      let live = true;
      refresher.started();
      setState((previous) => ({
        key,
        data: previous.key === key ? previous.data : undefined,
        error: null,
        loading: true,
      }));
      env.request(pluginId, name, input).then(
        (data) => {
          if (!live) return;
          setState({ key, data, error: null, loading: false });
          refresher.answered();
        },
        (error: unknown) => {
          if (!live) return;
          setState((previous) => ({
            key,
            data: previous.key === key ? previous.data : undefined,
            error: error instanceof Error ? error.message : String(error),
            loading: false,
          }));
          refresher.answered();
        },
      );
      // An answer to an earlier question must not replace a later one.
      return () => {
        live = false;
        refresher.dropped();
      };
      // `input` is compared by what it says, through `key`.
    }, [pluginId, key, turn, epoch]);

    return {
      data: state.key === key ? state.data : undefined,
      error: state.key === key ? state.error : null,
      loading: state.key !== key || state.loading,
      reload: () => setTurn((n) => n + 1),
    };
  };
}
