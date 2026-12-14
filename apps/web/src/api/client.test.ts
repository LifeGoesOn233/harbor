import { beforeEach, describe, expect, it, vi } from "vitest";

describe("api client daemon profiles", () => {
  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("normalizes valid daemon URLs and rejects invalid URLs", async () => {
    const client = await import("./client");

    expect(client.normalizeDaemonUrl("LOCALHOST:4747/")).toBe("http://localhost:4747");
    expect(client.normalizeDaemonUrl("https://hub.example.com///")).toBe("https://hub.example.com");

    const invalid = [
      "",
      "/relative",
      "http://",
      "https:///bad",
      "ftp://hub",
      "http://bad host",
      "localhost:99999",
      "user:pass@localhost",
      "hub?q=1",
      "hub#frag",
    ];
    for (const url of invalid) {
      expect(() => client.normalizeDaemonUrl(url)).toThrow();
    }
  });

  it("adds, lists, filters corrupted storage entries, and removes non-default profiles", async () => {
    const client = await import("./client");
    const disconnectSpy = vi.spyOn(client.harborWs, "disconnect").mockImplementation(() => {});

    const added = client.addDaemonProfile("Lab GPU", "http://10.0.0.5:4747/");
    expect(added.name).toBe("Lab GPU");
    expect(added.url).toBe("http://10.0.0.5:4747");

    window.localStorage.setItem(
      "harbor.daemonProfiles.v1",
      JSON.stringify([
        { id: "default", name: "Spoof", url: "http://evil" },
        { id: "bad", name: "Broken", url: "https://" },
        added,
      ]),
    );

    const profiles = client.listDaemonProfiles();
    expect(profiles.map((p) => p.id)).toEqual(["default", added.id]);

    // Default Hub cannot be removed
    client.removeDaemonProfile("default");
    expect(client.listDaemonProfiles()).toHaveLength(2);

    // Removing the active custom profile falls back to Default Hub
    client.setActiveDaemonProfile(added.id);
    expect(client.getActiveDaemonProfile().id).toBe(added.id);
    client.removeDaemonProfile(added.id);
    expect(client.getActiveDaemonProfile().id).toBe("default");
    expect(disconnectSpy).toHaveBeenCalledTimes(2);
  });

  it("enforces notification Hub origin matching after switching Hubs", async () => {
    const client = await import("./client");
    vi.spyOn(client.harborWs, "disconnect").mockImplementation(() => {});

    const hubB = client.addDaemonProfile("Hub B", "http://hub-b:4747");

    // Legacy notification without hubId/hubUrl only matches before any switch on Default Hub
    expect(client.selectNotificationHub({})?.id).toBe("default");

    client.setActiveDaemonProfile(hubB.id);
    expect(client.selectNotificationHub({})).toBeUndefined();

    client.setActiveDaemonProfile("default");
    expect(client.selectNotificationHub({})).toBeUndefined();

    // Matching saved profile switches back cleanly; mismatched URL or deleted profile is rejected
    expect(client.selectNotificationHub({ hubId: hubB.id, hubUrl: "http://wrong:4747" })).toBeUndefined();
    expect(client.selectNotificationHub({ hubId: hubB.id, hubUrl: hubB.url })?.id).toBe(hubB.id);
    expect(client.getActiveDaemonProfile().id).toBe(hubB.id);

    client.removeDaemonProfile(hubB.id);
    expect(client.selectNotificationHub({ hubId: hubB.id, hubUrl: hubB.url })).toBeUndefined();
  });

  it("validates Hub mode and protocol version strictly", async () => {
    const client = await import("./client");
    const valid = {
      status: "ok",
      mode: "hub",
      version: "0.2.1",
      protocol_version: client.SUPPORTED_PROTOCOL_VERSION,
      pid: 123,
      uptime_secs: 5,
      data_dir: "/tmp/harbor",
    };
    expect(client.validateHubHealth(valid, "http://hub").ok).toBe(true);
    expect(client.validateHubHealth({ ...valid, mode: "node" }, "http://node")).toEqual({
      ok: false,
      message: expect.stringContaining('"node"'),
    });
    expect(
      client.validateHubHealth({ ...valid, protocol_version: client.SUPPORTED_PROTOCOL_VERSION - 1 }, "http://old"),
    ).toEqual({
      ok: false,
      message: expect.stringContaining(`v${client.SUPPORTED_PROTOCOL_VERSION}`),
    });
    expect(client.validateHubHealth({ ...valid, status: "starting" }, "http://bad").ok).toBe(false);
  });

  it("gates WS readiness, waiters, and PTY replay behind valid v4 Hello", async () => {
    class MockWebSocket {
      static instances: MockWebSocket[] = [];
      static OPEN = 1;
      static CONNECTING = 0;
      static CLOSED = 3;
      readyState = MockWebSocket.CONNECTING;
      binaryType = "blob";
      sent: Array<string | ArrayBuffer> = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        MockWebSocket.instances.push(this);
      }
      send(data: string | ArrayBuffer) {
        this.sent.push(data);
      }
      close() {
        this.readyState = MockWebSocket.CLOSED;
        this.onclose?.();
      }
    }

    vi.stubGlobal("WebSocket", MockWebSocket);
    try {
      const client = await import("./client");
      const statuses: boolean[] = [];
      const protoErrors: string[] = [];
      const unsubStatus = client.harborWs.onStatus((s) => statuses.push(s));
      const unsubErr = client.harborWs.onProtocolError((m) => protoErrors.push(m));
      const unsubPty = client.harborWs.subscribeSession("00000000-0000-0000-0000-000000000001", () => {});

      const readyPromise = client.harborWs.waitForReady(500);
      const ws1 = MockWebSocket.instances[0]!;
      ws1.readyState = MockWebSocket.OPEN;
      ws1.onopen?.();

      // Open alone must NOT mark connected or send subscribe_session.
      expect(statuses).toEqual([false]);
      expect(ws1.sent).toEqual([]);

      // Sending a valid v4 Hello transitions to connected, resolves waitForReady, and replays PTY sub.
      ws1.onmessage?.({
        data: JSON.stringify({
          type: "hello",
          version: "0.2.1",
          protocol_version: client.SUPPORTED_PROTOCOL_VERSION,
        }),
      });
      expect(await readyPromise).toBe(true);
      expect(statuses).toEqual([false, true]);
      expect(ws1.sent).toEqual([
        JSON.stringify({
          type: "subscribe_session",
          session_id: "00000000-0000-0000-0000-000000000001",
        }),
      ]);

      // Dispatches pty_sync metadata before subsequent binary PTY frames.
      const eventsOrder: string[] = [];
      const syncSessionId = "00000000-0000-0000-0000-000000000099";
      const unsubSync = client.harborWs.subscribeSession(
        syncSessionId,
        () => eventsOrder.push("chunk"),
        (sync) =>
          eventsOrder.push(
            `sync:${sync.kind}:${sync.start_offset}:${sync.end_offset}:${sync.reset}:${sync.cols}x${sync.rows}`,
          ),
      );
      ws1.onmessage?.({
        data: JSON.stringify({
          type: "pty_sync",
          session_id: syncSessionId,
          kind: "delta",
          start_offset: 100,
          end_offset: 250,
          reset: false,
          cols: 120,
          rows: 36,
          snapshot_bytes: 0,
          snapshot_rows: 0,
          total_rows: 0,
          truncated_history: false,
        }),
      });
      const binFrame = new Uint8Array(17 + 2);
      binFrame[0] = 0x01;
      // 00000000-0000-0000-0000-000000000099 -> last byte 0x99
      binFrame[16] = 0x99;
      binFrame[17] = 65;
      binFrame[18] = 66;
      ws1.onmessage?.({ data: binFrame.buffer });
      expect(eventsOrder).toEqual(["sync:delta:100:250:false:120x36", "chunk"]);

      ws1.sent.length = 0;
      expect(client.harborWs.requestExpandedSnapshot(syncSessionId, 3000)).toBe(true);
      expect(ws1.sent).toEqual([
        JSON.stringify({
          type: "subscribe_session",
          session_id: syncSessionId,
          max_rows: 3000,
        }),
      ]);
      unsubSync();

      // Incompatible protocol in Hello disconnects immediately and notifies onProtocolError.
      client.harborWs.disconnect(true);
      client.harborWs.subscribeSession("00000000-0000-0000-0000-000000000002", () => {});
      const ready2 = client.harborWs.waitForReady(500);
      const ws2 = MockWebSocket.instances[1]!;
      ws2.readyState = MockWebSocket.OPEN;
      ws2.onopen?.();
      ws2.onmessage?.({
        data: JSON.stringify({
          type: "hello",
          version: "0.1.0",
          protocol_version: client.SUPPORTED_PROTOCOL_VERSION - 1,
        }),
      });
      expect(await ready2).toBe(false);
      expect(protoErrors.length).toBe(1);
      expect(protoErrors[0]).toContain("Incompatible Hub protocol");
      expect(ws2.sent).toEqual([]);

      unsubStatus();
      unsubErr();
      unsubPty();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("derives hubScopeKey cleanly for default vs custom hubs", async () => {
    vi.resetModules();
    const { hubScopeKey } = await import("./hubProfiles");
    expect(hubScopeKey({ id: "default", url: "" })).toBe("");
    expect(hubScopeKey({ id: "remote-1", url: "https://hub.example.com/" })).toBe(
      ":https://hub.example.com",
    );
  });

  it("propagates caller AbortSignal and parses API error responses in HubApiClient", async () => {
    vi.resetModules();
    const capturedSignals: Array<AbortSignal | null | undefined> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedSignals.push(init?.signal);
      if (init?.signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      return new Response(JSON.stringify({ message: "project locked" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { HubApiClient } = await import("./hubClient");
      const api = new HubApiClient(() => "http://127.0.0.1:4321");

      const controller = new AbortController();
      const promise = api.readSessionFile("s1", "README.md", controller.signal);
      await expect(promise).rejects.toThrow("project locked");
      expect(capturedSignals[0]).toBeDefined();

      const aborted = new AbortController();
      aborted.abort();
      await expect(api.listProjects(aborted.signal)).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(capturedSignals[1]?.aborted).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("applies exponential backoff, Ping/Pong timeouts, and offline PTY input buffering", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    class FakeWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      static instances: FakeWs[] = [];

      readyState = FakeWs.CONNECTING;
      binaryType = "blob";
      sent: Array<string | ArrayBuffer> = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;

      constructor(_url: string) {
        FakeWs.instances.push(this);
      }

      send(data: string | ArrayBuffer) {
        this.sent.push(data);
      }

      close() {
        if (this.readyState === FakeWs.CLOSED) return;
        this.readyState = FakeWs.CLOSED;
        this.onclose?.();
      }
    }

    vi.stubGlobal("WebSocket", FakeWs);
    try {
      const { HubWsClient } = await import("./hubWs");
      const { SUPPORTED_PROTOCOL_VERSION } = await import("./hubProfiles");

      const client = new HubWsClient(() => "ws://127.0.0.1:4321/ws", {
        pingIntervalMs: 1000,
        pongTimeoutMs: 500,
        reconnectInitialMs: 500,
        reconnectMaxMs: 4000,
      });

      const warnings: Array<{ sessionId: string; message: string }> = [];
      const unsubWarn = client.onInputWarning((sessionId, message) =>
        warnings.push({ sessionId, message }),
      );

      client.ensureConnected();
      expect(FakeWs.instances).toHaveLength(1);

      // Reject unversioned offline input, buffer generation-bound inputs, and drop oldest after 64 chunks.
      const sid = "00000000-0000-0000-0000-000000000077";
      client.sendPtyInput(sid, "unsafe");
      expect(warnings.some((w) => w.message.includes("without process identity"))).toBe(true);

      for (let i = 0; i < 66; i++) {
        client.sendPtyInput(sid, `k${i}`, "gen-1");
      }
      expect(warnings.some((w) => w.message.includes("buffering terminal input"))).toBe(true);
      expect(warnings.some((w) => w.message.includes("oldest keystrokes were dropped"))).toBe(true);

      // Drop first socket before Hello -> reconnect waits 500ms, then 1000ms on second drop.
      FakeWs.instances[0]!.close();
      await vi.advanceTimersByTimeAsync(499);
      expect(FakeWs.instances).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeWs.instances).toHaveLength(2);

      FakeWs.instances[1]!.close();
      await vi.advanceTimersByTimeAsync(999);
      expect(FakeWs.instances).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeWs.instances).toHaveLength(3);

      // Complete Hello on third socket -> buffered inputs remain held until generation verification.
      const ws3 = FakeWs.instances[2]!;
      ws3.readyState = FakeWs.OPEN;
      ws3.onopen?.();
      ws3.onmessage?.({
        data: JSON.stringify({
          type: "hello",
          version: "0.2.1",
          protocol_version: SUPPORTED_PROTOCOL_VERSION,
        }),
      });
      expect(ws3.sent.filter((item) => item instanceof ArrayBuffer)).toHaveLength(0);

      // Verify matching generation replays the 64 buffered chunks cleanly.
      client.flushOfflineInputs(new Map([[sid, "gen-1"]]));
      const binaryInputs = ws3.sent.filter((item) => item instanceof ArrayBuffer);
      expect(binaryInputs).toHaveLength(64);

      // Matching Ping timestamp keeps socket alive on Pong; binary PTY output must NOT satisfy Pong timeout.
      await vi.advanceTimersByTimeAsync(1000);
      const pingMsg = ws3.sent.find(
        (item): item is string => typeof item === "string" && item.includes('"type":"ping"'),
      );
      expect(pingMsg).toBeDefined();
      const pingTs = (JSON.parse(pingMsg!) as { timestamp_ms: number }).timestamp_ms;
      ws3.onmessage?.({ data: JSON.stringify({ type: "pong", timestamp_ms: pingTs }) });
      await vi.advanceTimersByTimeAsync(600);
      expect(ws3.readyState).toBe(FakeWs.OPEN);

      // Next Ping without Pong must still close even if binary PTY frames keep arriving.
      await vi.advanceTimersByTimeAsync(400);
      const binOut = new Uint8Array(18);
      binOut[0] = 0x01;
      ws3.onmessage?.({ data: binOut.buffer });
      await vi.advanceTimersByTimeAsync(500);
      expect(ws3.readyState).toBe(FakeWs.CLOSED);

      // Reconnect again and verify different generation discards offline buffer with warning.
      client.sendPtyInput(sid, "stale-enter\r", "gen-old");
      await vi.advanceTimersByTimeAsync(500);
      const ws4 = FakeWs.instances[3]!;
      ws4.readyState = FakeWs.OPEN;
      ws4.onopen?.();
      ws4.onmessage?.({
        data: JSON.stringify({
          type: "hello",
          version: "0.2.1",
          protocol_version: SUPPORTED_PROTOCOL_VERSION,
        }),
      });
      client.flushOfflineInputs(new Map([[sid, "gen-new"]]));
      expect(ws4.sent.filter((item) => item instanceof ArrayBuffer)).toHaveLength(0);
      expect(
        warnings.some((w) =>
          w.message.includes("terminal process restarted or stopped while disconnected"),
        ),
      ).toBe(true);

      // Live keystrokes typed after Hello but BEFORE flushOfflineInputs must stay ordered AFTER offline chunks.
      client.disconnect(false);
      client.sendPtyInput(sid, "off-1", "gen-3");
      client.sendPtyInput(sid, "off-2", "gen-3");
      client.ensureConnected();
      const ws5 = FakeWs.instances[4]!;
      ws5.readyState = FakeWs.OPEN;
      ws5.onopen?.();
      ws5.onmessage?.({
        data: JSON.stringify({
          type: "hello",
          version: "0.2.1",
          protocol_version: SUPPORTED_PROTOCOL_VERSION,
        }),
      });
      client.sendPtyInput(sid, "live-3", "gen-3");
      expect(ws5.sent.filter((item) => item instanceof ArrayBuffer)).toHaveLength(0);
      client.flushOfflineInputs(new Map([[sid, "gen-3"]]));
      const decoder = new TextDecoder();
      const sentTexts = ws5.sent
        .filter((item): item is ArrayBuffer => item instanceof ArrayBuffer)
        .map((buf) => decoder.decode(new Uint8Array(buf).subarray(17)));
      expect(sentTexts).toEqual(["off-1", "off-2", "live-3"]);

      // PTY subscription tracks stream offsets (ignoring snapshot payload bytes) across transient reconnects.
      const unsubPtyOffset = client.subscribeSession(sid, () => {});
      ws5.onmessage?.({
        data: JSON.stringify({
          type: "pty_sync",
          session_id: sid,
          kind: "snapshot",
          start_offset: 100,
          end_offset: 105,
          reset: true,
          cols: 120,
          rows: 36,
          snapshot_bytes: 12,
          snapshot_rows: 10,
          total_rows: 10,
          truncated_history: false,
        }),
      });
      const snapA = new Uint8Array(17 + 12);
      snapA[0] = 0x01;
      snapA[16] = 0x77;
      ws5.onmessage?.({ data: snapA.buffer });
      const liveA = new Uint8Array(17 + 8);
      liveA[0] = 0x01;
      liveA[16] = 0x77;
      ws5.onmessage?.({ data: liveA.buffer });
      client.sendPtyAck(sid, 8192);
      client.sendFocusSession(sid);
      expect(ws5.sent).toContain(
        JSON.stringify({ type: "pty_ack", session_id: sid, consumed_bytes: 8192 }),
      );
      expect(ws5.sent).toContain(
        JSON.stringify({ type: "focus_session", session_id: sid }),
      );
      ws5.close();
      await vi.advanceTimersByTimeAsync(500);
      const ws6 = FakeWs.instances[5]!;
      ws6.readyState = FakeWs.OPEN;
      ws6.onopen?.();
      ws6.onmessage?.({
        data: JSON.stringify({
          type: "hello",
          version: "0.2.1",
          protocol_version: SUPPORTED_PROTOCOL_VERSION,
        }),
      });
      expect(ws6.sent).toContain(
        JSON.stringify({ type: "subscribe_session", session_id: sid, from_offset: 113 }),
      );
      unsubPtyOffset();

      unsubWarn();
      client.disconnect(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("omits Content-Type header on bodyless GET/DELETE requests while sending it on JSON POST bodies", async () => {
    vi.resetModules();
    const calls: Array<{ url: string; headers?: HeadersInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, headers: init?.headers });
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    try {
      const { HubApiClient } = await import("./hubClient");
      const api = new HubApiClient(() => "http://127.0.0.1:4321");
      await api.listProjects();
      expect(calls[0]?.headers).toBeUndefined();

      await api.reorderProjects(["p1"]);
      expect(calls[1]?.headers).toEqual({ "Content-Type": "application/json" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
