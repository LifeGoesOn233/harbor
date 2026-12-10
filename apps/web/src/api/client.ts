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
  RuntimeStatusResponse,
  SaveSshHostRequest,
  SessionSummary,
  SshHostEntry,
  UpdateProjectRequest,
  UpdateSessionRequest,
  WsClientEvent,
  WsServerEvent,
} from "../generated";

export interface NotificationTarget {
  hubId?: string;
  hubUrl?: string;
  projectId?: string;
  sessionId?: string;
}

export interface DesktopNotificationPayload extends Required<NotificationTarget> {
  title: string;
  body: string;
}

export const SUPPORTED_PROTOCOL_VERSION = 4;

export interface DesktopDaemonStatus {
  ok: boolean;
  kind?: string;
  portOccupied?: boolean;
  message?: string;
  health?: HealthResponse;
}

interface HarborDesktopBridge {
  runtime?: string;
  platform?: string;
  remoteHub?: boolean;
  daemonUrl?: string;
  daemon?: {
    getStatus?: () => Promise<DesktopDaemonStatus | null>;
    retry?: () => Promise<DesktopDaemonStatus | null>;
  };
  notify?: (payload: DesktopNotificationPayload) => void;
  onNotificationClick?: (
    cb: (payload: NotificationTarget) => void,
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
    showItemInFolder?: (targetPath: string) => Promise<string | null>;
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

export async function revealDesktopPath(targetPath: string): Promise<string | null> {
  const reveal = getDesktopBridge()?.shell?.showItemInFolder;
  if (!reveal) return "Desktop file manager unavailable";
  return reveal(targetPath);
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
    const show = () => {
      const notification = new Notification(payload.title, { body: payload.body });
      notification.onclick = () => {
        window.focus();
        window.dispatchEvent(new CustomEvent("harbor:focus-session", { detail: payload }));
      };
    };
    if (Notification.permission === "granted") {
      show();
    } else if (Notification.permission === "default") {
      void Notification.requestPermission().then((perm) => {
        if (perm === "granted") {
          show();
        }
      });
    }
  }
}

export function onDesktopNotificationClick(
  cb: (payload: NotificationTarget) => void,
): () => void {
  const bridge = getDesktopBridge();
  if (bridge?.onNotificationClick) {
    return bridge.onNotificationClick(cb);
  }
  const handleClick = (event: Event) => cb((event as CustomEvent<NotificationTarget>).detail);
  window.addEventListener("harbor:focus-session", handleClick);
  return () => window.removeEventListener("harbor:focus-session", handleClick);
}

export interface DaemonProfile {
  id: string;
  name: string;
  url: string;
}

const DAEMON_PROFILES_KEY = "harbor.daemonProfiles.v1";
const ACTIVE_DAEMON_ID_KEY = "harbor.activeDaemonProfileId.v1";
const DEFAULT_DAEMON_ID = "default";

export function getDesktopLocalHubUrl(): string | undefined {
  const bridge = getDesktopBridge();
  return bridge?.remoteHub ? undefined : bridge?.daemonUrl;
}

export async function getDesktopDaemonStatus(): Promise<DesktopDaemonStatus | null> {
  try {
    return (await getDesktopBridge()?.daemon?.getStatus?.()) ?? null;
  } catch {
    return null;
  }
}

export async function retryDesktopDaemon(): Promise<DesktopDaemonStatus | null> {
  try {
    return (await getDesktopBridge()?.daemon?.retry?.()) ?? null;
  } catch {
    return null;
  }
}

export function validateHubHealth(
  health: Partial<HealthResponse> | null | undefined,
  endpointLabel?: string,
): { ok: true; health: HealthResponse } | { ok: false; message: string } {
  const target = endpointLabel || "active Hub";
  if (!health || typeof health !== "object") {
    return { ok: false, message: `Invalid /api/health payload from ${target}` };
  }
  if (health.status !== "ok") {
    return {
      ok: false,
      message: `Daemon at ${target} reported status "${String(health.status ?? "unknown")}"`,
    };
  }
  if (health.mode !== "hub") {
    return {
      ok: false,
      message: `Endpoint ${target} is running in "${String(health.mode ?? "unknown")}" mode; Workbench requires a Harbor Hub ("hub")`,
    };
  }
  if (health.protocol_version !== SUPPORTED_PROTOCOL_VERSION) {
    return {
      ok: false,
      message: `Incompatible protocol v${String(health.protocol_version ?? "?")} at ${target}; Web UI supports protocol v${SUPPORTED_PROTOCOL_VERSION}`,
    };
  }
  return { ok: true, health: health as HealthResponse };
}

function resolveDefaultDaemonBase(): string {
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

export function normalizeDaemonUrl(rawUrl: string): string {
  const value = rawUrl.trim();
  const absolute = /^https?:\/\//i.test(value) ? value : `http://${value}`;
  try {
    const authority = absolute.slice(absolute.indexOf("://") + 3).split("/")[0];
    if (!authority || /[\s\\?#]/.test(value) || /@|:$/.test(authority)) throw new Error();
    const url = new URL(absolute);
    return url.href.replace(/\/+$/, "");
  } catch {
    throw new Error("Enter a valid HTTP or HTTPS daemon URL without credentials, query, or fragment");
  }
}

function loadCustomDaemonProfiles(): DaemonProfile[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(DAEMON_PROFILES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is DaemonProfile =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as DaemonProfile).id === "string" &&
          typeof (item as DaemonProfile).name === "string" &&
          typeof (item as DaemonProfile).url === "string" &&
          (item as DaemonProfile).id !== DEFAULT_DAEMON_ID,
      )
      .flatMap((item) => {
        try {
          return [{ id: item.id, name: item.name.trim() || item.url, url: normalizeDaemonUrl(item.url) }];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

function saveCustomDaemonProfiles(profiles: DaemonProfile[]): void {
  try {
    window.localStorage.setItem(DAEMON_PROFILES_KEY, JSON.stringify(profiles));
  } catch {
    throw new Error("Could not save Hub profiles to local storage");
  }
}

export function getDefaultDaemonProfile(): DaemonProfile {
  return {
    id: DEFAULT_DAEMON_ID,
    name: "Default Hub",
    url: resolveDefaultDaemonBase(),
  };
}

export function listDaemonProfiles(): DaemonProfile[] {
  return [getDefaultDaemonProfile(), ...loadCustomDaemonProfiles()];
}

function restoreDaemonProfile(): DaemonProfile {
  const profiles = listDaemonProfiles();
  if (typeof window === "undefined") return profiles[0];
  try {
    const activeId = window.sessionStorage.getItem(ACTIVE_DAEMON_ID_KEY) ??
      window.localStorage.getItem(ACTIVE_DAEMON_ID_KEY);
    const profile = profiles.find((p) => p.id === activeId) ?? profiles[0];
    window.sessionStorage.setItem(ACTIVE_DAEMON_ID_KEY, profile.id);
    return profile;
  } catch {
    return profiles[0];
  }
}

// HTTP, WebSocket, and the UI use the same snapshot until this tab selects a hub.
let activeDaemonProfile: DaemonProfile | undefined;
let hasSwitchedHub = false;

export function getActiveDaemonProfile(): DaemonProfile {
  return activeDaemonProfile ??= restoreDaemonProfile();
}

export function getActiveDaemonBase(): string {
  return getActiveDaemonProfile().url;
}

export function addDaemonProfile(name: string, url: string): DaemonProfile {
  const normalizedUrl = normalizeDaemonUrl(url);
  const existing = loadCustomDaemonProfiles();
  const label = name.trim() || normalizedUrl.replace(/^https?:\/\//, "");
  const profile: DaemonProfile = {
    id: `daemon-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: label,
    url: normalizedUrl,
  };
  saveCustomDaemonProfiles([...existing, profile]);
  return profile;
}

export function removeDaemonProfile(id: string): void {
  if (id === DEFAULT_DAEMON_ID) return;
  const wasActive = getActiveDaemonProfile().id === id;
  const remaining = loadCustomDaemonProfiles().filter((p) => p.id !== id);
  saveCustomDaemonProfiles(remaining);
  if (wasActive) setActiveDaemonProfile(DEFAULT_DAEMON_ID);
}

export function setActiveDaemonProfile(id: string): DaemonProfile {
  const profiles = listDaemonProfiles();
  const target = profiles.find((p) => p.id === id);
  if (!target) throw new Error("This Hub profile is no longer available");
  return activateProfile(target);
}

function activateProfile(target: DaemonProfile): DaemonProfile {
  const previous = getActiveDaemonProfile();
  const switchingHub = previous.id !== target.id || previous.url !== target.url;
  if (switchingHub) hasSwitchedHub = true;
  activeDaemonProfile = target;
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.setItem(ACTIVE_DAEMON_ID_KEY, target.id);
      // Remember the last choice for new tabs/desktop launches, never for live routing.
      window.localStorage.setItem(ACTIVE_DAEMON_ID_KEY, target.id);
    } catch {
      // ignore
    }
  }
  if (switchingHub) {
    harborWs.disconnect(true);
  }
  return target;
}

export function selectNotificationHub(target: NotificationTarget): DaemonProfile | undefined {
  const current = getActiveDaemonProfile();
  // Legacy IPC has no source. Preserve default-Hub clicks only before any switch.
  if (target.hubId === undefined && target.hubUrl === undefined) {
    return !hasSwitchedHub && current.id === DEFAULT_DAEMON_ID ? current : undefined;
  }
  if (current.id === target.hubId && current.url === target.hubUrl) return current;
  const saved = listDaemonProfiles().find(p => p.id === target.hubId && p.url === target.hubUrl);
  return saved && activateProfile(saved);
}

export async function probeDaemonHealth(rawUrl: string, timeoutMs = 2500): Promise<HealthResponse> {
  const base = rawUrl.trim() ? normalizeDaemonUrl(rawUrl) : resolveDefaultDaemonBase();
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/api/health`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const payload = (await res.json()) as Partial<HealthResponse>;
    const checked = validateHubHealth(payload, base || window.location.origin);
    if (!checked.ok) {
      throw new Error(checked.message);
    }
    return checked.health;
  } finally {
    window.clearTimeout(timer);
  }
}

function resolveWsUrl(): string {
  const base = getActiveDaemonBase();
  if (base) {
    return base.replace(/^http/, "ws") + "/ws";
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws`;
}

const FRAME_PTY_OUTPUT = 0x01;
const FRAME_PTY_INPUT = 0x02;
const FRAME_PTY_RESIZE = 0x03;

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const base = getActiveDaemonBase();
  const res = await fetch(`${base}${path}`, {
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
type ProtocolErrorListener = (message: string) => void;
type PtyOutputListener = (chunk: Uint8Array) => void;
export type PtySyncEvent = {
  start_offset: number;
  end_offset: number;
  reset: boolean;
  already_attached: boolean;
};
type PtySyncListener = (sync: PtySyncEvent) => void;

const WS_HANDSHAKE_TIMEOUT_MS = 5000;

class HarborWsManager {
  private socket: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private handshakeTimer: number | null = null;
  private connected = false;
  private controlListeners = new Set<ControlListener>();
  private statusListeners = new Set<StatusListener>();
  private protocolErrorListeners = new Set<ProtocolErrorListener>();
  private readyWaiters = new Set<(ready: boolean) => void>();
  private ptyListeners = new Map<string, Set<PtyOutputListener>>();
  private ptySyncListeners = new Map<string, Set<PtySyncListener>>();
  private lastPtySize = new Map<string, { cols: number; rows: number }>();

  private clearHandshakeTimer() {
    if (this.handshakeTimer !== null) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private resolveReadyWaiters(ready: boolean) {
    if (this.readyWaiters.size === 0) return;
    const waiters = Array.from(this.readyWaiters);
    this.readyWaiters.clear();
    for (const resolve of waiters) {
      resolve(ready);
    }
  }

  private replayPtySubscriptions() {
    for (const sessionId of this.ptyListeners.keys()) {
      const size = this.lastPtySize.get(sessionId);
      if (size) {
        this.sendPtyResizeFrame(sessionId, size.cols, size.rows);
      }
      this.sendControl({ type: "subscribe_session", session_id: sessionId });
    }
  }

  isConnected(): boolean {
    return this.connected && this.socket?.readyState === WebSocket.OPEN;
  }

  waitForReady(timeoutMs = 2000): Promise<boolean> {
    if (this.isConnected()) {
      return Promise.resolve(true);
    }
    this.ensureConnected();
    if (!this.socket) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ready: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        this.readyWaiters.delete(done);
        resolve(ready);
      };
      const timer = window.setTimeout(() => done(false), Math.max(1, timeoutMs));
      this.readyWaiters.add(done);
    });
  }

  ensureConnected() {
    if (
      this.socket &&
      (this.socket.readyState === WebSocket.OPEN ||
        this.socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    const wsUrl = resolveWsUrl();
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      // Browser policy (e.g. mixed content) may block a well-formed endpoint.
      // Keep this hub selected and offline rather than leaving the UI on the old hub.
      return;
    }
    ws.binaryType = "arraybuffer";
    this.socket = ws;
    this.connected = false;

    ws.onopen = () => {
      if (this.socket !== ws) return;
      this.clearHandshakeTimer();
      this.handshakeTimer = window.setTimeout(() => {
        if (this.socket === ws && !this.connected) {
          ws.close();
        }
      }, WS_HANDSHAKE_TIMEOUT_MS);
    };

    ws.onmessage = (ev) => {
      if (this.socket !== ws) return;
      if (!this.connected) {
        if (typeof ev.data !== "string") {
          ws.close();
          return;
        }
        let parsed: WsServerEvent;
        try {
          parsed = JSON.parse(ev.data) as WsServerEvent;
        } catch {
          ws.close();
          return;
        }
        if (parsed.type !== "hello") {
          ws.close();
          return;
        }
        this.clearHandshakeTimer();
        if (parsed.protocol_version !== SUPPORTED_PROTOCOL_VERSION) {
          const message = `Incompatible Hub protocol v${String(parsed.protocol_version ?? "?")} over WebSocket; Web UI supports protocol v${SUPPORTED_PROTOCOL_VERSION}.`;
          this.disconnect(true);
          for (const cb of this.protocolErrorListeners) cb(message);
          return;
        }
        this.connected = true;
        this.resolveReadyWaiters(true);
        for (const cb of this.statusListeners) cb(true);
        this.replayPtySubscriptions();
        for (const cb of this.controlListeners) cb(parsed);
        return;
      }

      if (typeof ev.data === "string") {
        try {
          const parsed = JSON.parse(ev.data) as WsServerEvent;
          if (parsed.type === "pty_sync") {
            const syncListeners = this.ptySyncListeners.get(parsed.session_id);
            if (syncListeners) {
              const info: PtySyncEvent = {
                start_offset: parsed.start_offset,
                end_offset: parsed.end_offset,
                reset: parsed.reset,
                already_attached: Boolean(parsed.already_attached),
              };
              for (const cb of syncListeners) cb(info);
            }
          }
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
      if (this.socket !== ws) return;
      const wasConnected = this.connected;
      this.clearHandshakeTimer();
      this.connected = false;
      this.socket = null;
      this.resolveReadyWaiters(false);
      if (wasConnected) {
        for (const cb of this.statusListeners) cb(false);
      }
      if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = window.setTimeout(() => this.ensureConnected(), 1800);
    };
  }

  disconnect(switchingHub = false) {
    if (switchingHub) {
      // Only a reconnect to the same hub may replay terminal subscriptions.
      this.ptyListeners.clear();
      this.ptySyncListeners.clear();
      this.lastPtySize.clear();
    }
    this.clearHandshakeTimer();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      const prev = this.socket;
      this.socket = null;
      prev.onopen = null;
      prev.onmessage = null;
      prev.onerror = null;
      prev.onclose = null;
      prev.close();
    }
    this.resolveReadyWaiters(false);
    if (this.connected) {
      this.connected = false;
      for (const cb of this.statusListeners) cb(false);
    }
  }

  reconnect(switchingHub = false) {
    this.disconnect(switchingHub);
    this.ensureConnected();
  }

  private sendControl(evt: WsClientEvent) {
    if (this.connected && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(evt));
    }
  }

  onControl(cb: ControlListener): () => void {
    this.controlListeners.add(cb);
    return () => this.controlListeners.delete(cb);
  }

  onStatus(cb: StatusListener): () => void {
    this.statusListeners.add(cb);
    cb(this.connected);
    return () => this.statusListeners.delete(cb);
  }

  onProtocolError(cb: ProtocolErrorListener): () => void {
    this.protocolErrorListeners.add(cb);
    return () => this.protocolErrorListeners.delete(cb);
  }

  subscribeSession(
    sessionId: string,
    cb: PtyOutputListener,
    onSync?: PtySyncListener,
  ): () => void {
    this.ensureConnected();
    let set = this.ptyListeners.get(sessionId);
    const isFirst = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.ptyListeners.set(sessionId, set);
    }
    set.add(cb);
    if (onSync) {
      let syncSet = this.ptySyncListeners.get(sessionId);
      if (!syncSet) {
        syncSet = new Set();
        this.ptySyncListeners.set(sessionId, syncSet);
      }
      syncSet.add(onSync);
    }
    if (isFirst && this.connected) {
      this.sendControl({ type: "subscribe_session", session_id: sessionId });
    }
    return () => {
      const current = this.ptyListeners.get(sessionId);
      if (!current) return;
      current.delete(cb);
      if (onSync) {
        const syncSet = this.ptySyncListeners.get(sessionId);
        syncSet?.delete(onSync);
        if (syncSet && syncSet.size === 0) {
          this.ptySyncListeners.delete(sessionId);
        }
      }
      if (current.size === 0) {
        this.ptyListeners.delete(sessionId);
        this.ptySyncListeners.delete(sessionId);
        this.lastPtySize.delete(sessionId);
        this.sendControl({ type: "unsubscribe_session", session_id: sessionId });
      }
    };
  }

  resubscribeSession(sessionId: string) {
    this.ensureConnected();
    const current = this.ptyListeners.get(sessionId);
    if (current && current.size > 0 && this.connected) {
      this.sendControl({ type: "subscribe_session", session_id: sessionId });
    }
  }

  sendPtyInput(sessionId: string, text: string) {
    if (!this.connected || this.socket?.readyState !== WebSocket.OPEN) return;
    const payload = textEncoder.encode(text);
    const frame = new Uint8Array(1 + 16 + payload.length);
    frame[0] = FRAME_PTY_INPUT;
    frame.set(uuidToBytes(sessionId), 1);
    frame.set(payload, 17);
    this.socket.send(frame.buffer);
  }

  private sendPtyResizeFrame(sessionId: string, cols: number, rows: number) {
    if (!this.connected || this.socket?.readyState !== WebSocket.OPEN) return;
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
  get baseUrl() {
    return getActiveDaemonBase();
  },

  health: (timeoutMs = 2500) =>
    requestJson<HealthResponse>("/api/health", {
      signal: AbortSignal.timeout(timeoutMs),
    }),

  runtimeStatus: () => requestJson<RuntimeStatusResponse>("/api/runtime/status"),

  listPresets: () => requestJson<AgentPreset[]>("/api/presets"),

  listProjects: () => requestJson<Project[]>("/api/projects"),

  projectIconUrl: (id: string, revision: string) =>
    `${getActiveDaemonBase()}/api/projects/${encodeURIComponent(id)}/icon?rev=${encodeURIComponent(revision)}`,

  setProjectIcon: (id: string, png: Blob | null, signal: AbortSignal) =>
    requestJson<Project>(`/api/projects/${encodeURIComponent(id)}/icon`, png
      ? { method: "PUT", headers: { "Content-Type": "image/png" }, body: png, signal }
      : { method: "DELETE", signal }),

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

  sessionGalleryAssetUrl: (sessionId: string, relPath: string) => {
    const params = new URLSearchParams({ path: relPath });
    return `${getActiveDaemonBase()}/api/sessions/${encodeURIComponent(sessionId)}/fs/gallery-asset?${params}`;
  },

  sessionRawFileUrl: (sessionId: string, relPath: string) => {
    const params = new URLSearchParams({ path: relPath });
    return `${getActiveDaemonBase()}/api/sessions/${encodeURIComponent(sessionId)}/fs/raw?${params.toString()}`;
  },

  pasteSessionImage: async (sessionId: string, blob: Blob): Promise<FsPasteImageResponse> => {
    const res = await fetch(
      `${getActiveDaemonBase()}/api/sessions/${encodeURIComponent(sessionId)}/fs/paste-image`,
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
