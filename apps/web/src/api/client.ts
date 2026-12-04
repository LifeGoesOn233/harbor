import type {
  AgentPreset,
  ApiError,
  CreateSessionRequest,
  FsListResponse,
  FsPasteImageResponse,
  FsQuickOpenResponse,
  FsReadResponse,
  FsSearchResponse,
  FsWriteRequest,
  FsWriteResponse,
  GitActionResponse,
  GitBranchesResponse,
  GitCheckoutRequest,
  GitCommitRequest,
  GitDiffResponse,
  GitDiscardRequest,
  GitFileLineChangesResponse,
  GitLogResponse,
  GitStageRequest,
  GitStructuredDiffResponse,
  GitSyncRequest,
  HealthResponse,
  PasteSessionRequest,
  PortForwardStatus,
  Project,
  ProjectGitStatusResponse,
  RegisterProjectRequest,
  SaveSshHostRequest,
  SessionSummary,
  SshHostEntry,
  UpdateProjectRequest,
  UpdateSessionRequest,
  WsClientEvent,
  WsServerEvent,
} from "../generated";

export interface DesktopNotificationPayload {
  title: string;
  body: string;
  projectId: string;
  sessionId: string;
}

interface HarborDesktopBridge {
  runtime?: string;
  platform?: string;
  daemonUrl?: string;
  notify?: (payload: DesktopNotificationPayload) => void;
  onNotificationClick?: (
    cb: (payload: { projectId?: string; sessionId?: string }) => void,
  ) => () => void;
  windowControls?: {
    minimize: () => void;
    toggleMaximize: () => void;
    close: () => void;
    isMaximized: () => Promise<boolean>;
    onMaximizedChange: (cb: (maximized: boolean) => void) => () => void;
  };
  zoom?: {
    getFactor: () => number;
    setFactor: (factor: number) => void;
  };
  dialog?: {
    pickDirectory: (defaultPath?: string) => Promise<string | null>;
  };
  shell?: {
    openPath: (targetPath: string) => Promise<string | null>;
  };
  files?: {
    getPathForFile: (file: File) => string;
  };
}

function getDesktopBridge(): HarborDesktopBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { __HARBOR_DESKTOP__?: HarborDesktopBridge }).__HARBOR_DESKTOP__;
}

export function getDesktopRuntime(): string | undefined {
  return getDesktopBridge()?.runtime;
}

export function getDesktopPlatform(): string | undefined {
  return getDesktopBridge()?.platform;
}

export function getDesktopWindowControls() {
  return getDesktopBridge()?.windowControls;
}

export function applyDesktopZoom(percent: number): boolean {
  const zoomApi = getDesktopBridge()?.zoom;
  if (!zoomApi) return false;
  zoomApi.setFactor(percent / 100);
  return true;
}

export function canPickDirectory(): boolean {
  return typeof getDesktopBridge()?.dialog?.pickDirectory === "function";
}

export async function pickDesktopDirectory(defaultPath?: string): Promise<string | null> {
  const fn = getDesktopBridge()?.dialog?.pickDirectory;
  if (!fn) return null;
  try {
    return await fn(defaultPath);
  } catch {
    return null;
  }
}

export function canOpenLocalPath(): boolean {
  return typeof getDesktopBridge()?.shell?.openPath === "function";
}

export async function openDesktopPath(targetPath: string): Promise<string | null> {
  const fn = getDesktopBridge()?.shell?.openPath;
  if (!fn) return "Desktop shell bridge unavailable";
  try {
    return await fn(targetPath);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function getDroppedFilePath(file: File): string | null {
  const fn = getDesktopBridge()?.files?.getPathForFile;
  if (typeof fn === "function") {
    try {
      const p = fn(file);
      if (p && p.trim().length > 0) return p;
    } catch {
      // fall through
    }
  }
  const legacy = (file as File & { path?: string }).path;
  return typeof legacy === "string" && legacy.trim().length > 0 ? legacy : null;
}

export function sendDesktopNotification(payload: DesktopNotificationPayload): void {
  const bridge = getDesktopBridge();
  if (bridge?.notify) {
    bridge.notify(payload);
    return;
  }
  if (typeof window !== "undefined" && "Notification" in window) {
    if (Notification.permission === "granted") {
      new Notification(payload.title, { body: payload.body });
    } else if (Notification.permission === "default") {
      void Notification.requestPermission().then((perm) => {
        if (perm === "granted") {
          new Notification(payload.title, { body: payload.body });
        }
      });
    }
  }
}

export function onDesktopNotificationClick(
  cb: (payload: { projectId?: string; sessionId?: string }) => void,
): () => void {
  const bridge = getDesktopBridge();
  if (bridge?.onNotificationClick) {
    return bridge.onNotificationClick(cb);
  }
  return () => {};
}

function resolveDaemonBase(): string {
  const envUrl = import.meta.env.VITE_HARBOR_DAEMON_URL as string | undefined;
  if (envUrl && envUrl.trim().length > 0) {
    return envUrl.replace(/\/$/, "");
  }
  const bridge = getDesktopBridge();
  if (typeof window !== "undefined" && window.location.protocol === "file:") {
    return (bridge?.daemonUrl || "http://127.0.0.1:4747").replace(/\/$/, "");
  }
  // Same-origin relative path lets Vite's /api & /ws proxy work over localhost, SSH tunnels, and remote previews
  return "";
}

function resolveWsUrl(): string {
  const base = resolveDaemonBase();
  if (base) {
    return base.replace(/^http/, "ws") + "/ws";
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws`;
}

const DAEMON_BASE = resolveDaemonBase();

const FRAME_PTY_OUTPUT = 0x01;
const FRAME_PTY_INPUT = 0x02;
const FRAME_PTY_RESIZE = 0x03;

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
    const errObj = new Error(message) as Error & { status?: number };
    errObj.status = res.status;
    throw errObj;
  }

  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToUuid(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < 16; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const textEncoder = new TextEncoder();

type ControlListener = (evt: WsServerEvent) => void;
type StatusListener = (connected: boolean) => void;
type PtyOutputListener = (chunk: Uint8Array) => void;

class HarborWsManager {
  private socket: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private connected = false;
  private controlListeners = new Set<ControlListener>();
  private statusListeners = new Set<StatusListener>();
  private ptyListeners = new Map<string, Set<PtyOutputListener>>();
  private lastPtySize = new Map<string, { cols: number; rows: number }>();

  ensureConnected() {
    if (
      this.socket &&
      (this.socket.readyState === WebSocket.OPEN ||
        this.socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    const wsUrl = resolveWsUrl();
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this.socket = ws;

    ws.onopen = () => {
      this.connected = true;
      for (const cb of this.statusListeners) cb(true);
      // Re-subscribe all mounted terminals after reconnect (flush latest dimensions first)
      for (const sessionId of this.ptyListeners.keys()) {
        const size = this.lastPtySize.get(sessionId);
        if (size) {
          this.sendPtyResizeFrame(sessionId, size.cols, size.rows);
        }
        this.sendControl({ type: "subscribe_session", session_id: sessionId });
      }
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        try {
          const parsed = JSON.parse(ev.data) as WsServerEvent;
          for (const cb of this.controlListeners) cb(parsed);
        } catch {
          // ignore malformed control events
        }
        return;
      }
      if (ev.data instanceof ArrayBuffer) {
        const view = new Uint8Array(ev.data);
        if (view.length < 17) return;
        const frameType = view[0];
        if (frameType === FRAME_PTY_OUTPUT) {
          const sessionId = bytesToUuid(view.subarray(1, 17));
          const payload = view.subarray(17);
          const listeners = this.ptyListeners.get(sessionId);
          if (listeners) {
            for (const cb of listeners) cb(payload);
          }
        }
      }
    };

    ws.onerror = () => ws.close();

    ws.onclose = () => {
      this.connected = false;
      this.socket = null;
      for (const cb of this.statusListeners) cb(false);
      if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = window.setTimeout(() => this.ensureConnected(), 1800);
    };
  }

  private sendControl(evt: WsClientEvent) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(evt));
    }
  }

  onControl(cb: ControlListener): () => void {
    this.ensureConnected();
    this.controlListeners.add(cb);
    return () => this.controlListeners.delete(cb);
  }

  onStatus(cb: StatusListener): () => void {
    this.ensureConnected();
    this.statusListeners.add(cb);
    cb(this.connected);
    return () => this.statusListeners.delete(cb);
  }

  subscribeSession(sessionId: string, cb: PtyOutputListener): () => void {
    this.ensureConnected();
    let set = this.ptyListeners.get(sessionId);
    const isFirst = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.ptyListeners.set(sessionId, set);
    }
    set.add(cb);
    if (isFirst) {
      this.sendControl({ type: "subscribe_session", session_id: sessionId });
    }
    return () => {
      const current = this.ptyListeners.get(sessionId);
      if (!current) return;
      current.delete(cb);
      if (current.size === 0) {
        this.ptyListeners.delete(sessionId);
        this.lastPtySize.delete(sessionId);
        this.sendControl({ type: "unsubscribe_session", session_id: sessionId });
      }
    };
  }

  resubscribeSession(sessionId: string) {
    this.ensureConnected();
    const current = this.ptyListeners.get(sessionId);
    if (current && current.size > 0) {
      this.sendControl({ type: "subscribe_session", session_id: sessionId });
    }
  }

  sendPtyInput(sessionId: string, text: string) {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const payload = textEncoder.encode(text);
    const frame = new Uint8Array(1 + 16 + payload.length);
    frame[0] = FRAME_PTY_INPUT;
    frame.set(uuidToBytes(sessionId), 1);
    frame.set(payload, 17);
    this.socket.send(frame.buffer);
  }

  private sendPtyResizeFrame(sessionId: string, cols: number, rows: number) {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const frame = new Uint8Array(1 + 16 + 4);
    frame[0] = FRAME_PTY_RESIZE;
    frame.set(uuidToBytes(sessionId), 1);
    const dv = new DataView(frame.buffer);
    dv.setUint16(17, Math.max(10, cols), false);
    dv.setUint16(19, Math.max(2, rows), false);
    this.socket.send(frame.buffer);
  }

  sendPtyResize(sessionId: string, cols: number, rows: number) {
    this.lastPtySize.set(sessionId, { cols, rows });
    this.sendPtyResizeFrame(sessionId, cols, rows);
  }
}

export const harborWs = new HarborWsManager();

export const harborApi = {
  baseUrl: DAEMON_BASE,

  health: () => requestJson<HealthResponse>("/api/health"),

  listFonts: () => requestJson<string[]>("/api/fonts"),

  listPresets: () => requestJson<AgentPreset[]>("/api/presets"),

  listProjects: () => requestJson<Project[]>("/api/projects"),

  registerProject: (payload: RegisterProjectRequest) =>
    requestJson<Project>("/api/projects", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  updateProject: (id: string, payload: Partial<UpdateProjectRequest>) =>
    requestJson<Project>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  reorderProjects: (projectIds: string[]) =>
    requestJson<void>("/api/projects/reorder", {
      method: "POST",
      body: JSON.stringify({ project_ids: projectIds }),
    }),

  deleteProject: (id: string) =>
    requestJson<void>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  listSshHosts: () => requestJson<SshHostEntry[]>("/api/ssh/hosts"),

  saveSshHost: (payload: SaveSshHostRequest) =>
    requestJson<SshHostEntry>("/api/ssh/hosts", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  listSessions: (projectId?: string) => {
    const qs = projectId ? `?${new URLSearchParams({ project_id: projectId }).toString()}` : "";
    return requestJson<SessionSummary[]>(`/api/sessions${qs}`);
  },

  createSession: (payload: CreateSessionRequest) =>
    requestJson<SessionSummary>("/api/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  updateSession: (id: string, payload: Partial<UpdateSessionRequest>) =>
    requestJson<SessionSummary>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  stopSession: (id: string) =>
    requestJson<SessionSummary>(`/api/sessions/${encodeURIComponent(id)}/stop`, {
      method: "POST",
    }),

  restartSession: (id: string, resume = false) =>
    requestJson<SessionSummary>(`/api/sessions/${encodeURIComponent(id)}/restart`, {
      method: "POST",
      body: JSON.stringify({ resume }),
    }),

  deleteSession: (id: string) =>
    requestJson<void>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  pasteSession: (id: string, payload: PasteSessionRequest) =>
    requestJson<void>(`/api/sessions/${encodeURIComponent(id)}/paste`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  listSessionFiles: (sessionId: string, relPath = "") => {
    const params = new URLSearchParams({ path: relPath });
    return requestJson<FsListResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fs/list?${params.toString()}`,
    );
  },

  readSessionFile: (sessionId: string, relPath: string) => {
    const params = new URLSearchParams({ path: relPath });
    return requestJson<FsReadResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fs/read?${params.toString()}`,
    );
  },

  quickOpenSessionFiles: (sessionId: string, q = "", limit = 80) => {
    const params = new URLSearchParams({ q, limit: String(limit) });
    return requestJson<FsQuickOpenResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fs/files?${params.toString()}`,
    );
  },

  searchSessionText: (
    sessionId: string,
    q: string,
    opts?: { caseSensitive?: boolean; regex?: boolean; limit?: number },
  ) => {
    const params = new URLSearchParams({
      q,
      case_sensitive: String(Boolean(opts?.caseSensitive)),
      regex: String(Boolean(opts?.regex)),
      limit: String(opts?.limit ?? 100),
    });
    return requestJson<FsSearchResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fs/search?${params.toString()}`,
    );
  },

  writeSessionFile: (sessionId: string, payload: FsWriteRequest) =>
    requestJson<FsWriteResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fs/write`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  sessionRawFileUrl: (sessionId: string, relPath: string) => {
    const params = new URLSearchParams({ path: relPath });
    return `${DAEMON_BASE}/api/sessions/${encodeURIComponent(sessionId)}/fs/raw?${params.toString()}`;
  },

  pasteSessionImage: async (sessionId: string, blob: Blob): Promise<FsPasteImageResponse> => {
    const res = await fetch(
      `${DAEMON_BASE}/api/sessions/${encodeURIComponent(sessionId)}/fs/paste-image`,
      {
        method: "POST",
        headers: { "Content-Type": blob.type || "image/png" },
        body: blob,
      },
    );
    if (!res.ok) {
      let message = `Request failed (${res.status})`;
      try {
        const err = (await res.json()) as ApiError;
        if (err?.message) message = err.message;
      } catch {
        // ignore
      }
      throw new Error(message);
    }
    return (await res.json()) as FsPasteImageResponse;
  },

  getSessionGitStatus: (sessionId: string) =>
    requestJson<ProjectGitStatusResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/status`,
    ),

  getSessionGitDiff: (sessionId: string, repo: string, file?: string, staged = false) => {
    const params = new URLSearchParams({ repo, staged: String(staged) });
    if (file) params.set("file", file);
    return requestJson<GitDiffResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/diff?${params.toString()}`,
    );
  },

  getSessionGitStructuredDiff: (
    sessionId: string,
    repo: string,
    opts?: { file?: string; staged?: boolean; commit?: string },
  ) => {
    const params = new URLSearchParams({
      repo,
      staged: String(Boolean(opts?.staged)),
    });
    if (opts?.file) params.set("file", opts.file);
    if (opts?.commit) params.set("commit", opts.commit);
    return requestJson<GitStructuredDiffResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/structured-diff?${params.toString()}`,
    );
  },

  getSessionFileLineChanges: (sessionId: string, relPath: string) => {
    const params = new URLSearchParams({ path: relPath });
    return requestJson<GitFileLineChangesResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/file-changes?${params.toString()}`,
    );
  },

  getSessionGitLog: (sessionId: string, repo: string, limit = 12) => {
    const params = new URLSearchParams({ repo, limit: String(limit) });
    return requestJson<GitLogResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/log?${params.toString()}`,
    );
  },

  getSessionGitCommitDiff: (sessionId: string, repo: string, commit: string) => {
    const params = new URLSearchParams({ repo, commit });
    return requestJson<GitDiffResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/commit-diff?${params.toString()}`,
    );
  },

  getSessionGitBranches: (sessionId: string, repo: string) => {
    const params = new URLSearchParams({ repo });
    return requestJson<GitBranchesResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/branches?${params.toString()}`,
    );
  },

  stageSessionGit: (sessionId: string, payload: GitStageRequest) =>
    requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/stage`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  unstageSessionGit: (sessionId: string, payload: GitStageRequest) =>
    requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/unstage`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  discardSessionGit: (sessionId: string, payload: GitDiscardRequest) =>
    requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/discard`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  commitSessionGit: (sessionId: string, payload: GitCommitRequest) =>
    requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/commit`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  checkoutSessionGit: (sessionId: string, payload: GitCheckoutRequest) =>
    requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/checkout`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  syncSessionGit: (sessionId: string, payload: GitSyncRequest) =>
    requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/sync`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  listSessionForwards: (sessionId: string) =>
    requestJson<PortForwardStatus[]>(
      `/api/sessions/${encodeURIComponent(sessionId)}/forwards`,
    ),

  startSessionForward: (sessionId: string, name: string) =>
    requestJson<PortForwardStatus>(
      `/api/sessions/${encodeURIComponent(sessionId)}/forwards/${encodeURIComponent(name)}/start`,
      { method: "POST" },
    ),

  stopSessionForward: (sessionId: string, name: string) =>
    requestJson<PortForwardStatus>(
      `/api/sessions/${encodeURIComponent(sessionId)}/forwards/${encodeURIComponent(name)}/stop`,
      { method: "POST" },
    ),
};
