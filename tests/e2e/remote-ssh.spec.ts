import { expect, test } from "@playwright/test";
import {
  createTempFixtures,
  findFreePort,
  gotoHarbor,
  launchSessionAndWait,
  startIsolatedDaemon,
  startIsolatedVite,
  type RunningDaemon,
  type RunningVite,
  type TempFixtures,
  typeInActiveTerminal,
  waitForTerminalText,
} from "./helpers/harborEnv";
import { startFakeSsh, type FakeSshInstance } from "./helpers/fakeSsh";

let fakeSsh: FakeSshInstance;
let fixtures: TempFixtures;
let daemon: RunningDaemon;
let vite: RunningVite;
let localForwardPort: number;

test.beforeAll(async () => {
  localForwardPort = await findFreePort();
  fakeSsh = await startFakeSsh();
  fixtures = createTempFixtures({
    remote: {
      sshHost: fakeSsh.hostAlias,
      remotePath: fakeSsh.remotePath,
      localForwardPort,
    },
  });

  const daemonPort = await findFreePort();
  const webPort = await findFreePort();
  daemon = await startIsolatedDaemon({
    port: daemonPort,
    dataDir: fixtures.dataDir,
    extraEnv: {
      HARBOR_SSH_CONFIG: fakeSsh.sshConfigPath,
      HARBOR_SSH_CONTROL_DIR: fakeSsh.controlDir,
    },
  });
  vite = await startIsolatedVite({
    webPort,
    daemonUrl: daemon.url,
  });

  const regRes = await fetch(`${daemon.url}/api/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ root_path: fixtures.alphaPath, name: "proj-alpha" }),
  });
  if (!regRes.ok) {
    throw new Error(`Failed to register test project: ${regRes.status} ${await regRes.text()}`);
  }
});

test.afterAll(async () => {
  await vite?.stop();
  await daemon?.stop();
  fixtures?.cleanup();
  fakeSsh?.cleanup();
});

test.describe("Harbor Docker Fake SSH End-to-End", () => {
  test("discovers isolated SSH hosts and browses remote SFTP files, binary, and truncation", async ({
    page,
  }) => {
    const hostsRes = await fetch(`${daemon.url}/api/ssh/hosts`);
    expect(hostsRes.ok).toBe(true);
    const hosts = (await hostsRes.json()) as Array<{ host: string; port?: number | null }>;
    const matched = hosts.find((h) => h.host === fakeSsh.hostAlias);
    expect(matched).toBeTruthy();
    expect(matched?.port).toBe(fakeSsh.mappedPort);

    await gotoHarbor(page, vite.url);

    // Switch RightSidebar into Fake GPU remote SFTP mode via LeftSidebar
    const remoteItem = page.locator(".preset-item", { hasText: "Fake GPU" });
    await expect(remoteItem).toBeVisible();
    await remoteItem.click();

    await expect(page.locator(".pane-body .repo-card", { hasText: "fake-gpu:/home/harbor/workspace" })).toBeVisible();

    // Root SFTP entries should render
    await expect(page.locator(".tree-row", { hasText: "README.md" })).toBeVisible();
    await expect(page.locator(".tree-row", { hasText: "src" })).toBeVisible();
    await expect(page.locator(".tree-row", { hasText: "data" })).toBeVisible();

    // Preview remote README.md
    await page.locator(".tree-row", { hasText: "README.md" }).click();
    const preview = page.locator(".pane-preview");
    await expect(preview).toContainText("Harbor Remote Workspace Fixture");

    // Expand src/ -> app.py
    await page.locator(".tree-row", { hasText: /^src$/ }).click();
    await expect(page.locator(".tree-row", { hasText: "app.py" })).toBeVisible();
    await page.locator(".tree-row", { hasText: "app.py" }).click();
    await expect(preview).toContainText("harbor_remote_hello");

    // Expand data/ -> binary blob.bin + truncated large.log
    await page.locator(".tree-row", { hasText: /^data$/ }).click();
    await expect(page.locator(".tree-row", { hasText: "blob.bin" })).toBeVisible();
    await page.locator(".tree-row", { hasText: "blob.bin" }).click();
    await expect(preview).toContainText("Binary file");

    await expect(page.locator(".tree-row", { hasText: "large.log" })).toBeVisible();
    await page.locator(".tree-row", { hasText: "large.log" }).click();
    await expect(preview.locator(".tag-accent", { hasText: "truncated" })).toBeVisible();
    await expect(preview).toContainText("HARBOR_LARGE_LOG_LINE");
  });

  test("runs interactive SSH PTY, remote command, and end-to-end SSH port forward", async ({
    page,
  }) => {
    await gotoHarbor(page, vite.url);

    // Launch interactive SSH PTY from LeftSidebar
    const sshBtn = page.locator('button[title="Open SSH Shell on fake-gpu"]');
    await expect(sshBtn).toBeVisible();
    const sshSessionId = await launchSessionAndWait(page, () => sshBtn.click());

    await typeInActiveTerminal(page, "echo REMOTE_SSH_PTY_OK && pwd", sshSessionId);
    await waitForTerminalText(page, sshSessionId, "REMOTE_SSH_PTY_OK");
    await waitForTerminalText(page, sshSessionId, "/home/harbor/workspace");

    // Switch to Fake GPU remote in RightSidebar -> Run tab
    await page.locator(".preset-item", { hasText: "Fake GPU" }).click();
    await page.locator(".seg-tabs button", { hasText: /^Run$/ }).click();

    // Execute remote command defined in .harbor.toml
    const cmdSessionId = await launchSessionAndWait(page, () =>
      page.locator(".repo-card", { hasText: "Remote Whoami" }).click(),
    );
    const cmdTab = page.locator(`.tab-btn[data-session-id="${cmdSessionId}"]`);
    await expect(cmdTab).toContainText("Remote Whoami");
    await waitForTerminalText(page, cmdSessionId, "harbor");
    await waitForTerminalText(page, cmdSessionId, "/home/harbor/workspace");

    // Start SSH Port Forward (127.0.0.1:localForwardPort -> container 127.0.0.1:8080)
    const fwdCard = page.locator(".repo-card", { hasText: "Test API" });
    await expect(fwdCard).toBeVisible();
    await fwdCard.getByRole("button", { name: "Start" }).click();
    await expect(fwdCard.getByRole("button", { name: "Stop" })).toBeVisible();
    await expect(fwdCard.locator(".dot-ok")).toBeVisible();

    // Verify real TCP traffic flows through ssh -N -L tunnel to Python HTTP server inside container
    const fwdRes = await fetch(`http://127.0.0.1:${localForwardPort}/`);
    expect(fwdRes.status).toBe(200);
    const body = (await fwdRes.json()) as { status: string; service: string; port: number };
    expect(body).toEqual({
      status: "ok",
      service: "harbor-fake-ssh-http",
      port: 8080,
    });

    // Stop Port Forward and confirm local port closes
    await fwdCard.getByRole("button", { name: "Stop" }).click();
    await expect(fwdCard.getByRole("button", { name: "Start" })).toBeVisible();
    await expect
      .poll(async () => {
        try {
          await fetch(`http://127.0.0.1:${localForwardPort}/`);
          return "open";
        } catch {
          return "closed";
        }
      })
      .toBe("closed");
  });
});
