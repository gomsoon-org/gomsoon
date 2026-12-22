import type {
  ImportAllActiveSessionsResponse,
  ImportedSessionRecord,
  NativeSessionProvider,
  NativeSessionsListResponse,
  SessionTranscript,
  WorkspaceRecord,
} from "@gomsoon/protocol";

function getDaemonWsUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as { message?: string; error?: string };
      message = body.message ?? body.error ?? message;
    } catch {
      // ignore non-json error body
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export function fetchNativeSessions(options?: {
  providers?: NativeSessionProvider[];
}): Promise<NativeSessionsListResponse> {
  const params = new URLSearchParams();
  if (options?.providers?.length) {
    params.set("providers", options.providers.join(","));
  }
  const qs = params.toString();
  return requestJson<NativeSessionsListResponse>(
    `/api/sessions/native${qs ? `?${qs}` : ""}`,
  );
}

export function importAllActiveSessions(options?: {
  providers?: NativeSessionProvider[];
}): Promise<ImportAllActiveSessionsResponse> {
  return requestJson<ImportAllActiveSessionsResponse>("/api/sessions/import-all", {
    method: "POST",
    body: JSON.stringify(options ?? {}),
  });
}

export async function fetchWorkspaces(): Promise<WorkspaceRecord[]> {
  const res = await requestJson<{ workspaces: WorkspaceRecord[] }>("/api/workspaces");
  return res.workspaces;
}

export async function fetchImportedSessions(
  includeArchived = false,
): Promise<ImportedSessionRecord[]> {
  const res = await requestJson<{ sessions: ImportedSessionRecord[] }>(
    `/api/sessions/imported${includeArchived ? "?includeArchived=1" : ""}`,
  );
  return res.sessions;
}

export function fetchSessionTranscript(sessionId: string): Promise<SessionTranscript> {
  return requestJson<SessionTranscript>(
    `/api/sessions/${encodeURIComponent(sessionId)}/transcript`,
  );
}

export async function archiveSession(sessionId: string): Promise<ImportedSessionRecord> {
  const res = await requestJson<{ session: ImportedSessionRecord }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/archive`,
    { method: "POST" },
  );
  return res.session;
}

export async function unarchiveSession(sessionId: string): Promise<ImportedSessionRecord> {
  const res = await requestJson<{ session: ImportedSessionRecord }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/unarchive`,
    { method: "POST" },
  );
  return res.session;
}

export interface DaemonWsCallbacks {
  onStatusChange: (connected: boolean) => void;
  onSessionsSnapshot: (snapshot: {
    workspaces: WorkspaceRecord[];
    importedSessions: ImportedSessionRecord[];
  }) => void;
}

export function connectDaemonWs(callbacks: DaemonWsCallbacks): () => void {
  let closed = false;
  let socket: WebSocket | null = null;
  let retryTimer: number | null = null;
  let retryDelayMs = 1000;

  const connect = () => {
    if (closed) return;
    try {
      socket = new WebSocket(getDaemonWsUrl());
    } catch {
      callbacks.onStatusChange(false);
      scheduleReconnect();
      return;
    }

    socket.addEventListener("open", () => {
      retryDelayMs = 1000;
      callbacks.onStatusChange(true);
    });

    socket.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          type?: string;
          workspaces?: WorkspaceRecord[];
          importedSessions?: ImportedSessionRecord[];
        };
        if (
          (msg.type === "hello" || msg.type === "sessions_updated") &&
          Array.isArray(msg.workspaces) &&
          Array.isArray(msg.importedSessions)
        ) {
          callbacks.onSessionsSnapshot({
            workspaces: msg.workspaces,
            importedSessions: msg.importedSessions,
          });
        }
      } catch {
        // Ignore malformed WS payloads
      }
    });

    socket.addEventListener("close", () => {
      callbacks.onStatusChange(false);
      scheduleReconnect();
    });

    socket.addEventListener("error", () => {
      callbacks.onStatusChange(false);
    });
  };

  const scheduleReconnect = () => {
    if (closed || retryTimer !== null) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      retryDelayMs = Math.min(retryDelayMs * 2, 10_000);
      connect();
    }, retryDelayMs);
  };

  connect();

  return () => {
    closed = true;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    socket?.close();
  };
}
