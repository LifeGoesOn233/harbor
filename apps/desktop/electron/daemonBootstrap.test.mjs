import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  SUPPORTED_PROTOCOL_VERSION,
  ensureDaemonRunning,
  findDaemonBinary,
} from "./daemonBootstrap.mjs";

test("findDaemonBinary distinguishes dev vs release lookup order", () => {
  const repoRoot = "/workspace/harbor";
  const debugBin = path.join(repoRoot, "target", "debug", "harbor-daemon");
  const releaseBin = path.join(repoRoot, "target", "release", "harbor-daemon");
  const packagedBin = path.join(repoRoot, "harbor-daemon");

  // When both debug and release exist, dev chooses debug.
  assert.equal(
    findDaemonBinary({
      devUrl: "http://127.0.0.1:5173",
      repoRoot,
      platform: "linux",
      env: {},
      existsSync: (p) => p === debugBin || p === releaseBin,
    }),
    debugBin,
  );

  // Release archive ships harbor-daemon at archive root alongside apps/.
  assert.equal(
    findDaemonBinary({
      devUrl: undefined,
      repoRoot,
      platform: "linux",
      env: {},
      existsSync: (p) => p === packagedBin || p === releaseBin || p === debugBin,
    }),
    packagedBin,
  );

  // Built non-dev repo checkout without root binary prefers target/release over target/debug.
  assert.equal(
    findDaemonBinary({
      devUrl: undefined,
      repoRoot,
      platform: "linux",
      env: {},
      existsSync: (p) => p === releaseBin || p === debugBin,
    }),
    releaseBin,
  );
});

test("ensureDaemonRunning accepts a healthy Hub immediately without spawning", async () => {
  let spawned = false;
  const result = await ensureDaemonRunning({
    host: "127.0.0.1",
    port: 4747,
    repoRoot: "/repo",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          status: "ok",
          mode: "hub",
          protocol_version: SUPPORTED_PROTOCOL_VERSION,
          version: "0.2.1",
        }),
        { status: 200 },
      ),
    spawnImpl: () => {
      spawned = true;
      return { on() {}, unref() {} };
    },
  });

  assert.equal(spawned, false);
  assert.equal(result.ok, true);
  assert.equal(result.health.mode, "hub");
});

test("ensureDaemonRunning rejects Node and incompatible Hub immediately without spawning", async () => {
  for (const [payload, expectedKind] of [
    [{ status: "ok", mode: "node", protocol_version: SUPPORTED_PROTOCOL_VERSION }, "wrong_mode"],
    [{ status: "ok", mode: "hub", protocol_version: SUPPORTED_PROTOCOL_VERSION - 1 }, "incompatible_protocol"],
  ]) {
    let spawned = false;
    const result = await ensureDaemonRunning({
      host: "127.0.0.1",
      port: 4747,
      repoRoot: "/repo",
      fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 }),
      spawnImpl: () => {
        spawned = true;
        return { on() {}, unref() {} };
      },
    });
    assert.equal(spawned, false);
    assert.equal(result.ok, false);
    assert.equal(result.kind, expectedKind);
  }
});

test("ensureDaemonRunning honors totalTimeoutMs when probing an unresponsive endpoint", async () => {
  const started = Date.now();
  const result = await ensureDaemonRunning({
    host: "127.0.0.1",
    port: 4747,
    totalTimeoutMs: 250,
    probeTimeoutMs: 120,
    pollIntervalMs: 30,
    repoRoot: "/repo",
    existsSync: () => false,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      }),
    spawnImpl: () => ({ on() {}, unref() {} }),
  });

  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.equal(result.kind, "unreachable");
  assert.ok(elapsed < 800, `expected bounded timeout under 800ms, got ${elapsed}ms`);
});

test("remote Hub mode reports a disconnected tunnel without starting a local daemon", async () => {
  const result = await ensureDaemonRunning({
    host: "127.0.0.1",
    port: 14747,
    env: { HARBOR_REMOTE_HUB: "1" },
    fetchImpl: async () => { throw new Error("connection refused"); },
    spawnImpl: () => assert.fail("unexpected local daemon"),
  });
  assert.equal(result.kind, "unreachable");
});
