import type { PtySyncKind, WsClientEvent, WsServerEvent } from "../generated";
import {
  SUPPORTED_PROTOCOL_VERSION,
  getActiveDaemonBase,
  onActiveProfileChange,
} from "./hubProfiles";

const FRAME_PTY_OUTPUT = 0x01;
const FRAME_PTY_INPUT = 0x02;
const FRAME_PTY_RESIZE = 0x03;

const WS_HANDSHAKE_TIMEOUT_MS = 5000;
const WS_RECONNECT_INITIAL_MS = 500;
const WS_RECONNECT_MAX_MS = 10_000;
const WS_PING_INTERVAL_MS = 15_000;
const WS_PONG_TIMEOUT_MS = 10_000;
const OFFLINE_INPUT_MAX_CHUNKS = 64;
const OFFLINE_INPUT_MAX_BYTES = 16 * 1024;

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

export type ControlListener = (evt: WsServerEvent) => void;
export type StatusListener = (connected: boolean) => void;
export type ProtocolErrorListener = (message: string) => void;
export type InputWarningListener = (sessionId: string, message: string) => void;
export type PtyOutputListener = (chunk: Uint8Array) => void;
export type PtySyncEvent = {
  kind: PtySyncKind;
  start_offset: number;
  end_offset: number;
  reset: boolean;
  cols: number;
  rows: number;
  snapshot_bytes: number;
  snapshot_rows: number;
  total_rows: number;
  truncated_history: boolean;
};
export type PtySyncListener = (sync: PtySyncEvent) => void;

export interface HubWsOptions {
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  reconnectInitialMs?: number;
  reconnectMaxMs?: number;
}

function resolveDefaultWsUrl(): string {
  const base = getActiveDaemonBase();
  if (base) {
    return base.replace(/^http/, "ws") + "/ws";
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws`;
}

/** Instantiable WebSocket manager for Harbor Hub control events and multiplexed Binary PTY streams. */
export class HubWsClient {
  private socket: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private handshakeTimer: number | null = null;
  private pingTimer: number | null = null;
  private pongTimer: number | null = null;
  private pendingPingTimestamp: number | null = null;
  private lastPingTimestamp = 0;
  private backoffMs: number;
  private connected = false;
  private controlListeners = new Set<ControlListener>();
  private statusListeners = new Set<StatusListener>();
  private protocolErrorListeners = new Set<ProtocolErrorListener>();
  private inputWarningListeners = new Set<InputWarningListener>();
  private readyWaiters = new Set<(ready: boolean) => void>();
  private ptyListeners = new Map<string, Set<PtyOutputListener>>();
  private ptySyncListeners = new Map<string, Set<PtySyncListener>>();
  private lastPtySize = new Map<string, { cols: number; rows: number }>();
  private ptyStreamOffsets = new Map<string, number>();
  private snapshotBytesRemaining = new Map<string, number>();
  private lastFocusedSessionId: string | null | undefined = undefined;
  private offlineInputBuffers = new Map<
    string,
    { generation: string; chunks: string[]; bytes: number }
  >();

  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;

  constructor(
    private readonly resolveWsUrl: () => string = resolveDefaultWsUrl,
    opts?: HubWsOptions,
  ) {
    this.pingIntervalMs = opts?.pingIntervalMs ?? WS_PING_INTERVAL_MS;
    this.pongTimeoutMs = opts?.pongTimeoutMs ?? WS_PONG_TIMEOUT_MS;
    this.reconnectInitialMs = opts?.reconnectInitialMs ?? WS_RECONNECT_INITIAL_MS;
    this.reconnectMaxMs = opts?.reconnectMaxMs ?? WS_RECONNECT_MAX_MS;
    this.backoffMs = this.reconnectInitialMs;
  }

  private clearHandshakeTimer() {
    if (this.handshakeTimer !== null) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private clearHeartbeatTimers() {
    this.pendingPingTimestamp = null;
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimer !== null) {
      window.clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private startHeartbeat(ws: WebSocket) {
    this.clearHeartbeatTimers();
    this.pingTimer = window.setInterval(() => {
      if (this.socket !== ws || !this.connected || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      const ts = Math.max(Date.now(), this.lastPingTimestamp + 1);
      this.lastPingTimestamp = ts;
      this.pendingPingTimestamp = ts;
      ws.send(JSON.stringify({ type: "ping", timestamp_ms: ts } satisfies WsClientEvent));
      if (this.pongTimer === null) {
        this.pongTimer = window.setTimeout(() => {
          this.pongTimer = null;
          this.pendingPingTimestamp = null;
          if (this.socket === ws) {
            ws.close();
          }
        }, this.pongTimeoutMs);
      }
    }, this.pingIntervalMs);
  }

  private resolveReadyWaiters(ready: boolean) {
    if (this.readyWaiters.size === 0) return;
    const waiters = Array.from(this.readyWaiters);
    this.readyWaiters.clear();
    for (const resolve of waiters) {
      resolve(ready);
    }
  }

  clearSessionOffset(sessionId: string) {
    this.ptyStreamOffsets.delete(sessionId);
  }

  private replayPtySubscriptions() {
    for (const sessionId of this.ptyListeners.keys()) {
      const size = this.lastPtySize.get(sessionId);
      if (size) {
        this.sendPtyResizeFrame(sessionId, size.cols, size.rows);
      }
      const fromOffset = this.ptyStreamOffsets.get(sessionId);
      this.sendControl({
        type: "subscribe_session",
        session_id: sessionId,
        ...(fromOffset !== undefined ? { from_offset: fromOffset } : {}),
      });
    }
  }

  private emitInputWarning(sessionId: string, message: string) {
    for (const cb of this.inputWarningListeners) {
      cb(sessionId, message);
    }
  }

  flushOfflineInputs(liveGenerations: ReadonlyMap<string, string>) {
    if (!this.isConnected() || this.offlineInputBuffers.size === 0) return;
    const pending = Array.from(this.offlineInputBuffers.entries());
    this.offlineInputBuffers.clear();
    for (const [sessionId, entry] of pending) {
      const currentGen = liveGenerations.get(sessionId);
      if (currentGen && currentGen === entry.generation) {
        for (const chunk of entry.chunks) {
          this.sendPtyInputFrame(sessionId, chunk);
        }
      } else {
        this.emitInputWarning(
          sessionId,
          "Discarded buffered offline input: terminal process restarted or stopped while disconnected",
        );
      }
    }
  }

  discardOfflineInputForSession(sessionId: string, reason?: string) {
    if (!this.offlineInputBuffers.delete(sessionId)) return;
    if (reason) {
      this.emitInputWarning(sessionId, reason);
    }
  }

  discardStaleOfflineInput(sessionId: string, liveGeneration: string) {
    const entry = this.offlineInputBuffers.get(sessionId);
    if (!entry || entry.generation === liveGeneration) return;
    this.offlineInputBuffers.delete(sessionId);
    this.emitInputWarning(
      sessionId,
      "Discarded buffered offline input: terminal process restarted",
    );
  }

  discardAllOfflineInputs(reason?: string) {
    if (this.offlineInputBuffers.size === 0) return;
    const keys = Array.from(this.offlineInputBuffers.keys());
    this.offlineInputBuffers.clear();
    if (reason) {
      for (const sid of keys) {
        this.emitInputWarning(sid, reason);
      }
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
    const wsUrl = this.resolveWsUrl();
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      // Browser policy (e.g. mixed content) may block a well-formed endpoint.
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
        this.backoffMs = this.reconnectInitialMs;
        this.connected = true;
        this.startHeartbeat(ws);
        this.resolveReadyWaiters(true);
        for (const cb of this.statusListeners) cb(true);
        this.replayPtySubscriptions();
        for (const cb of this.controlListeners) cb(parsed);
        return;
      }

      if (typeof ev.data === "string") {
        try {
          const parsed = JSON.parse(ev.data) as WsServerEvent;
          if (
            parsed.type === "pong" &&
            this.pendingPingTimestamp !== null &&
            parsed.timestamp_ms === this.pendingPingTimestamp
          ) {
            this.pendingPingTimestamp = null;
            if (this.pongTimer !== null) {
              window.clearTimeout(this.pongTimer);
              this.pongTimer = null;
            }
            return;
          }
          if (parsed.type === "pty_sync") {
            if (parsed.kind === "snapshot") {
              this.ptyStreamOffsets.set(parsed.session_id, parsed.end_offset);
              this.snapshotBytesRemaining.set(parsed.session_id, parsed.snapshot_bytes);
            } else {
              this.ptyStreamOffsets.set(parsed.session_id, parsed.start_offset);
              this.snapshotBytesRemaining.set(parsed.session_id, 0);
            }
            const syncListeners = this.ptySyncListeners.get(parsed.session_id);
            if (syncListeners) {
              const info: PtySyncEvent = {
                kind: parsed.kind,
                start_offset: parsed.start_offset,
                end_offset: parsed.end_offset,
                reset: parsed.reset,
                cols: parsed.cols,
                rows: parsed.rows,
                snapshot_bytes: parsed.snapshot_bytes,
                snapshot_rows: parsed.snapshot_rows,
                total_rows: parsed.total_rows,
                truncated_history: parsed.truncated_history,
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
          const snapRemaining = this.snapshotBytesRemaining.get(sessionId) ?? 0;
          const snapConsumed = Math.min(snapRemaining, payload.byteLength);
          if (snapRemaining > 0) {
            this.snapshotBytesRemaining.set(sessionId, snapRemaining - snapConsumed);
          }
          const liveDelta = payload.byteLength - snapConsumed;
          if (liveDelta > 0) {
            const prevOffset = this.ptyStreamOffsets.get(sessionId);
            if (prevOffset !== undefined) {
              this.ptyStreamOffsets.set(sessionId, prevOffset + liveDelta);
            }
          }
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
      this.clearHeartbeatTimers();
      this.connected = false;
      this.socket = null;
      this.lastFocusedSessionId = undefined;
      this.resolveReadyWaiters(false);
      if (wasConnected) {
        for (const cb of this.statusListeners) cb(false);
      }
      if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
      const delay = this.backoffMs;
      this.backoffMs = Math.min(this.reconnectMaxMs, Math.round(this.backoffMs * 2));
      this.reconnectTimer = window.setTimeout(() => this.ensureConnected(), delay);
    };
  }

  disconnect(switchingHub = false) {
    if (switchingHub) {
      // Only a reconnect to the same hub may replay terminal subscriptions and buffered input.
      this.ptyListeners.clear();
      this.ptySyncListeners.clear();
      this.lastPtySize.clear();
      this.ptyStreamOffsets.clear();
      this.snapshotBytesRemaining.clear();
      this.lastFocusedSessionId = undefined;
      this.offlineInputBuffers.clear();
      this.backoffMs = this.reconnectInitialMs;
    }
    this.clearHandshakeTimer();
    this.clearHeartbeatTimers();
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

  onInputWarning(cb: InputWarningListener): () => void {
    this.inputWarningListeners.add(cb);
    return () => this.inputWarningListeners.delete(cb);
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
        this.ptyStreamOffsets.delete(sessionId);
        this.snapshotBytesRemaining.delete(sessionId);
        this.offlineInputBuffers.delete(sessionId);
        this.sendControl({ type: "unsubscribe_session", session_id: sessionId });
      }
    };
  }

  private sendPtyInputFrame(sessionId: string, text: string) {
    if (!this.isConnected() || !this.socket) return;
    const payload = textEncoder.encode(text);
    const frame = new Uint8Array(1 + 16 + payload.length);
    frame[0] = FRAME_PTY_INPUT;
    frame.set(uuidToBytes(sessionId), 1);
    frame.set(payload, 17);
    this.socket.send(frame.buffer);
  }

  sendPtyInput(sessionId: string, text: string, generation?: string) {
    const existingEntry = this.offlineInputBuffers.get(sessionId);
    if (existingEntry) {
      if (generation && existingEntry.generation !== generation) {
        this.offlineInputBuffers.delete(sessionId);
        this.emitInputWarning(
          sessionId,
          "Discarded buffered offline input: terminal process restarted",
        );
        if (this.isConnected()) {
          this.sendPtyInputFrame(sessionId, text);
          return;
        }
      } else {
        // Append even when connected if flushOfflineInputs has not yet drained the queue.
        const byteLen = textEncoder.encode(text).length;
        if (byteLen === 0) return;
        this.appendOfflineChunk(sessionId, existingEntry, text, byteLen);
        return;
      }
    } else if (this.isConnected()) {
      this.sendPtyInputFrame(sessionId, text);
      return;
    }
    const byteLen = textEncoder.encode(text).length;
    if (byteLen === 0) return;
    if (!generation) {
      this.emitInputWarning(
        sessionId,
        "Hub WebSocket offline: unable to buffer input without process identity",
      );
      return;
    }
    const entry = { generation, chunks: [] as string[], bytes: 0 };
    this.offlineInputBuffers.set(sessionId, entry);
    this.appendOfflineChunk(sessionId, entry, text, byteLen);
  }

  private appendOfflineChunk(
    sessionId: string,
    entry: { generation: string; chunks: string[]; bytes: number },
    text: string,
    byteLen: number,
  ) {
    let dropped = false;
    entry.chunks.push(text);
    entry.bytes += byteLen;
    while (
      entry.chunks.length > OFFLINE_INPUT_MAX_CHUNKS ||
      entry.bytes > OFFLINE_INPUT_MAX_BYTES
    ) {
      const removed = entry.chunks.shift();
      if (!removed) break;
      entry.bytes = Math.max(0, entry.bytes - textEncoder.encode(removed).length);
      dropped = true;
    }
    const warning = dropped
      ? "Hub WebSocket offline: input buffer limit reached, oldest keystrokes were dropped"
      : "Hub WebSocket offline: buffering terminal input until reconnected";
    this.emitInputWarning(sessionId, warning);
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

  sendPtyAck(sessionId: string, consumedBytes: number) {
    const bytes = Math.max(0, Math.floor(consumedBytes));
    if (bytes <= 0) return;
    this.sendControl({
      type: "pty_ack",
      session_id: sessionId,
      consumed_bytes: bytes,
    });
  }

  sendFocusSession(sessionId: string | null) {
    if (!this.isConnected()) return;
    if (this.lastFocusedSessionId === sessionId) return;
    this.lastFocusedSessionId = sessionId;
    this.sendControl(
      sessionId
        ? { type: "focus_session", session_id: sessionId }
        : { type: "focus_session" },
    );
  }

  requestExpandedSnapshot(sessionId: string, maxRows: number): boolean {
    if (!this.isConnected() || !this.ptyListeners.has(sessionId)) {
      return false;
    }
    this.sendControl({
      type: "subscribe_session",
      session_id: sessionId,
      max_rows: Math.max(1, Math.floor(maxRows)),
    });
    return true;
  }
}

export const harborWs = new HubWsClient(resolveDefaultWsUrl);

onActiveProfileChange((_, switchingHub) => {
  if (switchingHub) {
    harborWs.disconnect(true);
  }
});
