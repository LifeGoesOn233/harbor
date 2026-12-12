import { spawn } from "node:child_process";
import net from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const electronBin = require("electron");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

const DEV_HOST = "127.0.0.1";
const DEV_PORT = 5173;
const DEV_URL = `http://${DEV_HOST}:${DEV_PORT}`;

function probePort(host, port, timeoutMs = 200) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function waitForPort(host, port, timeoutMs = 15000, proc = null) {
  let exitedMsg = null;
  const onExit = (code, signal) => {
    exitedMsg = `Vite exited before opening ${host}:${port} (code ${code ?? signal ?? "unknown"})`;
  };
  const onErr = (err) => {
    exitedMsg = `Failed to spawn Vite dev server: ${err.message}`;
  };
  proc?.once("exit", onExit);
  proc?.once("error", onErr);
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (exitedMsg) {
        throw new Error(exitedMsg);
      }
      if (await probePort(host, port)) {
        return;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Timed out waiting for Vite dev server at ${host}:${port}`);
  } finally {
    proc?.off("exit", onExit);
    proc?.off("error", onErr);
  }
}

let viteProc = null;
let electronProc = null;

function cleanup() {
  const proc = viteProc;
  viteProc = null;
  if (!proc || proc.killed) return;
  try {
    if (process.platform !== "win32" && typeof proc.pid === "number") {
      process.kill(-proc.pid, "SIGTERM");
    } else {
      proc.kill("SIGTERM");
    }
  } catch {
    try {
      proc.kill("SIGTERM");
    } catch {
      // already exited
    }
  }
}

process.on("SIGINT", () => {
  cleanup();
  if (electronProc && !electronProc.killed) electronProc.kill("SIGTERM");
  process.exit(0);
});

process.on("SIGTERM", () => {
  cleanup();
  if (electronProc && !electronProc.killed) electronProc.kill("SIGTERM");
  process.exit(0);
});

try {
  if (!(await probePort(DEV_HOST, DEV_PORT))) {
    viteProc = spawn("pnpm", ["--filter", "@harbor/web", "dev"], {
      cwd: repoRoot,
      stdio: "inherit",
      detached: process.platform !== "win32",
    });
    await waitForPort(DEV_HOST, DEV_PORT, 15000, viteProc);
  }

  electronProc = spawn(electronBin, ["--class=Harbor", path.resolve(__dirname, "main.mjs")], {
    cwd: path.resolve(__dirname, ".."),
    stdio: "inherit",
    env: {
      ...process.env,
      HARBOR_DEV_URL: DEV_URL,
    },
  });

  electronProc.on("error", (err) => {
    console.error("[harbor-desktop] failed to launch Electron:", err);
    cleanup();
    process.exit(1);
  });

  electronProc.on("exit", (code) => {
    cleanup();
    process.exit(code ?? 0);
  });
} catch (err) {
  console.error("[harbor-desktop] dev startup failed:", err);
  cleanup();
  process.exit(1);
}
