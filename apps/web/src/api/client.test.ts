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
});
