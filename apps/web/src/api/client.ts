import type {
  AgentPreset,
  ApiError,
  FsListResponse,
  FsReadResponse,
  HealthResponse,
  Project,
  RegisterProjectRequest,
  WsServerEvent,
} from "../generated";

const DAEMON_BASE =
  (import.meta.env.VITE_HARBOR_DAEMON_URL as string | undefined)?.replace(/\/$/, "") ??
  "http://127.0.0.1:4747";

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${DAEMON_BASE}${path}`, {
    headers: { "Content-Type": "application/json", ...init?.headers },
    ...init,
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const err = (await res.json()) as ApiError;
      if (err?.message) message = err.message;
    } catch {
      // ignore non-JSON errors
    }
    throw new Error(message);
  }

  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

export const harborApi = {
  baseUrl: DAEMON_BASE,

  health: () => requestJson<HealthResponse>("/api/health"),

  listPresets: () => requestJson<AgentPreset[]>("/api/presets"),

  listProjects: () => requestJson<Project[]>("/api/projects"),

  registerProject: (payload: RegisterProjectRequest) =>
    requestJson<Project>("/api/projects", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  deleteProject: (id: string) =>
    requestJson<void>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  listFiles: (projectId: string, relPath = "") => {
    const qs = new URLSearchParams({ path: relPath }).toString();
    return requestJson<FsListResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/fs/list?${qs}`,
    );
  },

  readFile: (projectId: string, relPath: string) => {
    const qs = new URLSearchParams({ path: relPath }).toString();
    return requestJson<FsReadResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/fs/read?${qs}`,
    );
  },

  connectEvents: (
    onEvent: (event: WsServerEvent) => void,
    onStatus: (connected: boolean) => void,
  ): (() => void) => {
    const wsUrl = DAEMON_BASE.replace(/^http/, "ws") + "/ws";
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      socket = new WebSocket(wsUrl);

      socket.onopen = () => onStatus(true);
      socket.onmessage = (ev) => {
        if (typeof ev.data !== "string") return;
        try {
          onEvent(JSON.parse(ev.data) as WsServerEvent);
        } catch {
          // ignore malformed messages
        }
      };
      socket.onerror = () => socket?.close();
      socket.onclose = () => {
        onStatus(false);
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, 2000);
        }
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  },
};
