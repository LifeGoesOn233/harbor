import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const SUPPORTED_PROTOCOL_VERSION = 4;

export function findDaemonBinary({
  devUrl,
  repoRoot,
  resourcesPath = "",
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
}) {
  const override = env?.HARBOR_DAEMON_BIN?.trim();
  if (override && existsSync(override)) {
    return override;
  }

  const exeSuffix = platform === "win32" ? ".exe" : "";
  const binName = `harbor-daemon${exeSuffix}`;

  const candidates = devUrl
    ? [
        path.join(repoRoot, "target", "debug", binName),
        path.join(repoRoot, "target", "release", binName),
        path.join(repoRoot, binName),
        resourcesPath ? path.join(resourcesPath, binName) : null,
      ]
    : [
        path.join(repoRoot, binName),
        resourcesPath ? path.join(resourcesPath, binName) : null,
        path.join(repoRoot, "target", "release", binName),
        path.join(repoRoot, "target", "debug", binName),
      ];

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return binName;
}

export function validateHubHealthPayload(body, endpointLabel = "daemon") {
  if (!body || typeof body !== "object") {
    return {
      ok: false,
      kind: "invalid_response",
      portOccupied: true,
      message: `Unexpected /api/health payload from ${endpointLabel}.`,
    };
  }
  if (body.status !== "ok") {
    return {
      ok: false,
      kind: "unhealthy",
      portOccupied: true,
      message: `Harbor daemon at ${endpointLabel} reported status "${String(body.status ?? "unknown")}".`,
    };
  }
  if (body.mode !== "hub") {
    return {
      ok: false,
      kind: "wrong_mode",
      portOccupied: true,
      message: `Endpoint ${endpointLabel} is running in "${String(body.mode ?? "unknown")}" mode; Desktop requires a Harbor Hub ("hub").`,
    };
  }
  if (body.protocol_version !== SUPPORTED_PROTOCOL_VERSION) {
    return {
      ok: false,
      kind: "incompatible_protocol",
      portOccupied: true,
      message: `Incompatible Hub protocol v${String(body.protocol_version ?? "?")} at ${endpointLabel}; Desktop supports protocol v${SUPPORTED_PROTOCOL_VERSION}.`,
    };
  }
  return { ok: true, kind: "ok", portOccupied: true, health: body };
}

export async function probeHubHealth(
  host,
  port,
  { timeoutMs = 400, fetchImpl = fetch } = {},
) {
  const endpoint = `http://${host}:${port}`;
  try {
    const res = await fetchImpl(`${endpoint}/api/health`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    });
    if (!res.ok) {
      return {
        ok: false,
        kind: "invalid_response",
        portOccupied: true,
        message: `${endpoint}/api/health returned HTTP ${res.status}.`,
      };
    }
    const body = await res.json();
    return validateHubHealthPayload(body, endpoint);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return {
        ok: false,
        kind: "invalid_response",
        portOccupied: true,
        message: `${endpoint}/api/health returned invalid JSON.`,
      };
    }
    return {
      ok: false,
      kind: "unreachable",
      portOccupied: false,
      message: `Unable to reach Harbor Hub at ${endpoint}.`,
    };
  }
}

export async function ensureDaemonRunning({
  host,
  port,
  totalTimeoutMs = 2500,
  probeTimeoutMs = 350,
  remoteTimeoutMs = 1500,
  pollIntervalMs = 50,
  devUrl,
  repoRoot,
  resourcesPath = "",
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
  spawnImpl = spawn,
  fetchImpl = fetch,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onSpawnedExit,
}) {
  if (env.HARBOR_REMOTE_HUB === "1") {
    return probeHubHealth(host, port, { timeoutMs: remoteTimeoutMs, fetchImpl });
  }

  const startedAt = now();
  const deadline = startedAt + Math.max(100, totalTimeoutMs);

  const initialBudget = Math.min(probeTimeoutMs, Math.max(50, deadline - now()));
  const initial = await probeHubHealth(host, port, { timeoutMs: initialBudget, fetchImpl });
  if (initial.ok || initial.portOccupied) {
    return initial;
  }

  const bin = findDaemonBinary({ devUrl, repoRoot, resourcesPath, platform, env, existsSync });
  let spawnFailure = null;
  let readyDelivered = false;
  try {
    const child = spawnImpl(bin, ["--mode", "hub"], {
      detached: true,
      stdio: "ignore",
      env,
    });
    child?.on?.("error", (err) => {
      spawnFailure = err?.message || String(err);
      console.error("[harbor-desktop] failed to spawn harbor-daemon:", bin, spawnFailure);
    });
    child?.once?.("exit", (code, signal) => {
      const exitDesc =
        code !== null && code !== undefined ? `code ${code}` : `signal ${signal ?? "unknown"}`;
      if (!spawnFailure) {
        spawnFailure = `harbor-daemon exited unexpectedly (${exitDesc})`;
      }
      if (readyDelivered) {
        onSpawnedExit?.({
          ok: false,
          kind: "exited",
          portOccupied: false,
          message: `Harbor Hub daemon exited unexpectedly (${exitDesc}).`,
        });
      }
    });
    child?.unref?.();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[harbor-desktop] error launching harbor-daemon:", bin, msg);
    return {
      ok: false,
      kind: "spawn_failed",
      portOccupied: false,
      message: `Failed to launch harbor-daemon (${bin}): ${msg}`,
    };
  }

  while (now() < deadline) {
    if (spawnFailure) {
      return {
        ok: false,
        kind: "spawn_failed",
        portOccupied: false,
        message: `Failed to launch harbor-daemon (${bin}): ${spawnFailure}`,
      };
    }
    const remainingBeforeSleep = deadline - now();
    if (remainingBeforeSleep <= 0) break;
    await sleep(Math.min(pollIntervalMs, remainingBeforeSleep));

    if (spawnFailure) {
      return {
        ok: false,
        kind: "spawn_failed",
        portOccupied: false,
        message: `Failed to launch harbor-daemon (${bin}): ${spawnFailure}`,
      };
    }

    const remainingForProbe = deadline - now();
    if (remainingForProbe <= 0) break;
    const probed = await probeHubHealth(host, port, {
      timeoutMs: Math.min(probeTimeoutMs, remainingForProbe),
      fetchImpl,
    });
    if (probed.ok || probed.portOccupied) {
      readyDelivered = true;
      return probed;
    }
  }

  return {
    ok: false,
    kind: "unreachable",
    portOccupied: false,
    message: `Harbor Hub at http://${host}:${port} did not become ready within ${totalTimeoutMs}ms.`,
  };
}

/** Coordinates concurrent daemon bootstrap checks and monitors unexpected spawned exits. */
export function createDaemonBootstrapController(getOptions, ensureDaemon = ensureDaemonRunning) {
  let lastStatus = null;
  let inFlight = null;
  let seq = 0;

  const refresh = () => {
    if (inFlight) return inFlight;
    const mySeq = ++seq;
    const opts = typeof getOptions === "function" ? getOptions() : getOptions;
    inFlight = Promise.resolve()
      .then(() =>
        ensureDaemon({
          ...opts,
          onSpawnedExit: (exitStatus) => {
            if (seq === mySeq && !inFlight) {
              lastStatus = exitStatus;
              opts?.onStatusChange?.(exitStatus);
            }
          },
        }),
      )
      .then((status) => {
        if (seq === mySeq) {
          lastStatus = status;
          opts?.onStatusChange?.(status);
        }
        return status;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  return {
    getStatus: () => lastStatus,
    refresh,
  };
}
