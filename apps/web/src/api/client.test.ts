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
            `sync:${sync.start_offset}:${sync.end_offset}:${sync.reset}:${sync.already_attached}`,
          ),
      );
      ws1.onmessage?.({
        data: JSON.stringify({
          type: "pty_sync",
          session_id: syncSessionId,
          start_offset: 100,
          end_offset: 250,
          reset: false,
          already_attached: true,
        }),
      });
      const binFrame = new Uint8Array(17 + 2);
      binFrame[0] = 0x01;
      // 00000000-0000-0000-0000-000000000099 -> last byte 0x99
      binFrame[16] = 0x99;
      binFrame[17] = 65;
      binFrame[18] = 66;
      ws1.onmessage?.({ data: binFrame.buffer });
      expect(eventsOrder).toEqual(["sync:100:250:false:true", "chunk"]);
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
});
