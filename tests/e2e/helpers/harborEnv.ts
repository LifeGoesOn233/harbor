import { expect, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export const repoRoot = path.resolve(__dirname, "../../..");

export function resolveBinary(name: "harbor-daemon" | "harbor"): string {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const candidates = [
    path.join(repoRoot, "target", "debug", exe),
    path.join(repoRoot, "target", "release", exe),
  ].filter((candidate) => fs.existsSync(candidate));
  if (candidates.length > 0) {
    candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return candidates[0];
  }
  throw new Error(
    `Missing binary ${exe} in target/debug or target/release. Run: cargo build -p harbor-daemon -p harbor-cli`,
  );
}

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to resolve ephemeral port")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function initGitRepo(repoDir: string, fileName: string, content: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  const filePath = path.join(repoDir, fileName);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@harbor.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "HarborTest"], { cwd: repoDir });
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });
}

export interface TempFixtures {
  rootDir: string;
  alphaPath: string;
  betaPath: string;
  dataDir: string;
  cleanup: () => void;
}

export interface RemoteFixtureConfig {
  sshHost: string;
  remotePath: string;
  localForwardPort: number;
}

export function createTempFixtures(options?: { remote?: RemoteFixtureConfig }): TempFixtures {
  const rootDir = fs.mkdtempSync("/tmp/hb-e2e-");
  const alphaPath = path.join(rootDir, "proj-alpha");
  const betaPath = path.join(rootDir, "proj-beta");
  const dataDir = path.join(rootDir, "daemon-data");

  fs.mkdirSync(alphaPath, { recursive: true });
  fs.mkdirSync(betaPath, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const readmeLines = Array.from({ length: 12 }, (_, idx) => {
    const ln = idx + 1;
    if (ln === 1) return "Line 1: Harbor E2E Alpha";
    if (ln === 12) return "Line 12: End";
    return `Line ${ln}: Sample workspace documentation line ${ln}`;
  });
  fs.writeFileSync(path.join(alphaPath, "README.md"), readmeLines.join("\n") + "\n", "utf8");

  let toml = `name = "proj-alpha"\n\n[[commands]]\nname = "Echo Marker"\ncmd = "echo HARBOR_LOCAL_CMD_OK"\n`;
  if (options?.remote) {
    toml += `
[[remotes]]
id = "fake-gpu"
name = "Fake GPU"
ssh_host = "${options.remote.sshHost}"
remote_path = "${options.remote.remotePath}"

  [[remotes.forwards]]
  name = "Test API"
  remote_port = 8080
  local_port = ${options.remote.localForwardPort}

  [[remotes.commands]]
  name = "Remote Whoami"
  cmd = "whoami && pwd"
`;
  }
  fs.writeFileSync(path.join(alphaPath, ".harbor.toml"), toml, "utf8");

  const repoCore = path.join(alphaPath, "repo-core");
  initGitRepo(repoCore, "src/lib.rs", "pub fn alpha_core() -> i32 {\n    42\n}\n");
  // Leave an unstaged modification in repo-core for Git status & diff viewer assertions
  fs.appendFileSync(path.join(repoCore, "src/lib.rs"), "// e2e-unstaged-change\n", "utf8");

  const repoUi = path.join(alphaPath, "repo-ui");
  initGitRepo(repoUi, "index.ts", "export const uiVersion = 1;\n");

  initGitRepo(betaPath, "app.ts", "export const betaName = 'proj-beta';\n");

  return {
    rootDir,
    alphaPath,
    betaPath,
    dataDir,
    cleanup: () => {
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

export interface RunningDaemon {
  url: string;
  port: number;
  proc: ChildProcess;
  stop: () => Promise<void>;
}

async function stopChildProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function waitForHttpOk(url: string, label: string, getLogs: () => string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${label} at ${url} (${lastErr}). Logs:\n${getLogs()}`);
}

export async function startIsolatedDaemon(opts: {
  port: number;
  dataDir: string;
  extraEnv?: Record<string, string>;
}): Promise<RunningDaemon> {
  const bin = resolveBinary("harbor-daemon");
  const url = `http://127.0.0.1:${opts.port}`;
  let logs = "";
  const proc = spawn(bin, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HARBOR_HOST: "127.0.0.1",
      HARBOR_PORT: String(opts.port),
      HARBOR_DATA_DIR: opts.dataDir,
      RUST_LOG: "warn",
      ...opts.extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout?.on("data", (d) => {
    logs += d.toString();
  });
  proc.stderr?.on("data", (d) => {
    logs += d.toString();
  });

  try {
    await waitForHttpOk(`${url}/api/health`, "harbor-daemon", () => logs, 20000);
  } catch (err) {
    await stopChildProcess(proc);
    throw err;
  }

  return {
    url,
    port: opts.port,
    proc,
    stop: () => stopChildProcess(proc),
  };
}

export interface RunningVite {
  url: string;
  port: number;
  proc: ChildProcess;
  stop: () => Promise<void>;
}

export async function startIsolatedVite(opts: {
  webPort: number;
  daemonUrl: string;
  explicitDaemonUrl?: boolean;
}): Promise<RunningVite> {
  const url = `http://127.0.0.1:${opts.webPort}`;
  let logs = "";
  const proc = spawn(
    "pnpm",
    ["--filter", "@harbor/web", "exec", "vite", "--host", "127.0.0.1", "--port", String(opts.webPort), "--strictPort"],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        HARBOR_DAEMON_URL: opts.daemonUrl,
        ...(opts.explicitDaemonUrl && { VITE_HARBOR_DAEMON_URL: opts.daemonUrl }),
        HARBOR_WEB_PORT: String(opts.webPort),
        HARBOR_E2E: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  proc.stdout?.on("data", (d) => {
    logs += d.toString();
  });
  proc.stderr?.on("data", (d) => {
    logs += d.toString();
  });

  try {
    await waitForHttpOk(`${url}/`, "vite dev server", () => logs, 20000);
    // Pre-warm Vite's module graph so first browser navigation avoids cold chunk races
    await fetch(`${url}/src/main.tsx`).catch(() => {});
  } catch (err) {
    await stopChildProcess(proc);
    throw err;
  }

  return {
    url,
    port: opts.webPort,
    proc,
    stop: () => stopChildProcess(proc),
  };
}

export async function gotoHarbor(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const attached = await page
    .locator(".daemon-pill")
    .waitFor({ state: "attached", timeout: 4000 })
    .then(() => true)
    .catch(() => false);
  if (!attached) {
    await page.reload({ waitUntil: "domcontentloaded" });
  }
  await expect(page.locator(".daemon-pill .dot-ok")).toBeVisible();
}

export async function readTerminalBuffer(page: Page, sessionId: string): Promise<string> {
  return page.evaluate((id) => {
    const readers = (window as Window & { __HARBOR_TERM_READERS__?: Map<string, () => string> })
      .__HARBOR_TERM_READERS__;
    return readers?.get(id)?.() ?? "";
  }, sessionId);
}

export async function waitForTerminalText(
  page: Page,
  sessionId: string,
  substring: string,
  timeout = 15000,
): Promise<void> {
  await expect
    .poll(async () => await readTerminalBuffer(page, sessionId), {
      message: `Waiting for terminal ${sessionId} to contain ${JSON.stringify(substring)}`,
      timeout,
    })
    .toContain(substring);
}

export async function launchSessionAndWait(
  page: Page,
  trigger: () => Promise<void>,
): Promise<string> {
  const [resp] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.url().includes("/api/sessions") &&
        r.request().method() === "POST" &&
        r.ok(),
    ),
    trigger(),
  ]);
  const created = (await resp.json()) as { id: string };
  await expect(
    page.locator(`.terminal-pane-wrap[data-session-id="${created.id}"]`),
  ).toBeVisible();
  return created.id;
}

export async function typeInActiveTerminal(
  page: Page,
  command: string,
  sessionId?: string,
): Promise<void> {
  const activePane = sessionId
    ? page.locator(`.terminal-pane-wrap[data-session-id="${sessionId}"]`)
    : page.locator(".terminal-pane-wrap.focused").first();
  await expect(activePane).toBeVisible();
  await activePane.locator(".xterm-host").click();
  await page.keyboard.type(command, { delay: 5 });
  await page.keyboard.press("Enter");
}

export async function ensureProjectRegistered(
  daemonUrl: string,
  rootPath: string,
  name: string,
): Promise<void> {
  const listRes = await fetch(`${daemonUrl}/api/projects`);
  if (listRes.ok) {
    const existing = (await listRes.json()) as Array<{
      name: string;
      locations?: Array<{ root_path: string }>;
    }>;
    if (
      existing.some(
        (p) => p.name === name || p.locations?.some((l) => l.root_path === rootPath),
      )
    ) {
      return;
    }
  }
  const res = await fetch(`${daemonUrl}/api/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ root_path: rootPath, name }),
  });
  if (!res.ok) {
    throw new Error(`Failed to register ${name}: ${res.status} ${await res.text()}`);
  }
}

export async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(dims.scrollWidth).toBeLessThanOrEqual(dims.clientWidth);
}
