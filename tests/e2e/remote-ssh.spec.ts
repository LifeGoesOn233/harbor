import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { startFakeSsh, type FakeSshInstance } from "./helpers/fakeSsh";
import {
  createTempFixtures,
  ensureProjectRegistered,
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

let fakeSsh: FakeSshInstance;
let fixtures: TempFixtures;
let daemon: RunningDaemon;
let vite: RunningVite;
let localForwardPort: number;

test.beforeAll(async () => {
  fakeSsh = await startFakeSsh();
  localForwardPort = await findFreePort();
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

  await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
});

test.afterAll(async () => {
  await vite?.stop();
  await daemon?.stop();
  fakeSsh?.cleanup();
  fixtures?.cleanup();
});

test.describe("Harbor Docker fake-ssh remote workbench", () => {
  test("discovers isolated SSH hosts and browses remote SFTP files, binary, and truncation", async ({
    page,
  }) => {
    const hostsRes = await fetch(`${daemon.url}/api/ssh/hosts`);
    expect(hostsRes.ok).toBe(true);
    const hosts = (await hostsRes.json()) as Array<{ host: string; port?: number }>;
    const matched = hosts.find((h) => h.host === fakeSsh.hostAlias);
    expect(matched).toBeDefined();
    expect(matched?.port).toBe(fakeSsh.mappedPort);

    await gotoHarbor(page, vite.url);

    // Launch an SSH session on Fake GPU from New Session modal
    await page.locator('button[aria-label^="Quick New Session"]').click();
    await page.locator(".modal .location-chip", { hasText: "Fake GPU" }).click();
    await launchSessionAndWait(page, () =>
      page.locator(".modal").getByRole("button", { name: "Launch Session", exact: true }).click(),
    );

    await expect(page.locator(".statusbar .status-item")).toContainText("ssh · fake-gpu");
    await expect(page.locator(".statusbar .status-item")).toHaveAttribute(
      "title",
      "/home/harbor/workspace",
    );

    // Root SFTP entries should render
    await expect(page.locator(".tree-row", { hasText: "README.md" })).toBeVisible();
    await expect(page.locator(".tree-row", { hasText: "src" })).toBeVisible();
    await expect(page.locator(".tree-row", { hasText: "data" })).toBeVisible();

    await page.locator(".seg-tabs button", { hasText: /^TODO$/ }).click();
    await expect(page.getByText("TODO.md not found", { exact: true })).toBeVisible();
    await expect(page.locator(".error-banner")).toHaveCount(0);
    await expect(page.getByText(/checklist items .* are complete/)).toHaveCount(0);
    execFileSync("docker", ["exec", fakeSsh.containerName, "touch", `${fakeSsh.remotePath}/TODO.md`]);
    await page.getByRole("button", { name: "Reload TODO" }).click();
    await expect(page.getByText("No checklist items in TODO.md.")).toBeVisible();
    await page.locator(".seg-tabs button", { hasText: /^Files$/ }).click();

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

  test("SSH defaults to the login home in both dialogs and opens that directory", async ({ page }) => {
    await gotoHarbor(page, vite.url);
    await page.locator('button[title="Create Project"]').click();
    const modal = page.locator(".modal");
    await modal.locator("#project-path").fill(fixtures.alphaPath);
    await modal.getByRole("button", { name: "Remote SSH", exact: true }).click();
    await expect(modal.locator("#project-path")).toHaveValue("~/");
    await modal.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator('button[aria-label^="Quick New Session"]').click();
    await modal.getByTitle(fixtures.alphaPath, { exact: true }).click();
    await modal.getByRole("button", { name: "SSH Host", exact: true }).click();
    const directory = modal.locator("#session-path");
    await expect(directory).toHaveValue("~/");
    await directory.fill("~/workspace");
    await modal.getByRole("button", { name: "Local", exact: true }).click();
    await modal.getByRole("button", { name: "SSH Host", exact: true }).click();
    await expect(directory).toHaveValue("~/workspace");
    await directory.fill("~/");
    await modal.locator("#session-ssh-host").fill(fakeSsh.hostAlias);
    const id = await launchSessionAndWait(page, () => modal.getByRole("button", { name: "Launch Session", exact: true }).click());
    await typeInActiveTerminal(page, 'test "$PWD" = "$HOME" && printf "LOGIN%s\\n" _HOME_OK', id);
    await waitForTerminalText(page, id, "LOGIN_HOME_OK");
    const workspace = page.locator(".tree-row", { hasText: /^workspace$/ });
    await workspace.click({ button: "right" });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: vite.url });
    await page.getByRole("button", { name: "Copy Absolute Path" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(fakeSsh.remotePath);
  });

  test("runs interactive SSH PTY, remote command, and end-to-end SSH port forward", async ({
    page,
  }) => {
    await gotoHarbor(page, vite.url);

    // Launch a fresh SSH PTY via New Session modal using remembered Fake GPU location
    await page.locator('button[aria-label^="Quick New Session"]').click();
    await page.locator(".modal .location-chip", { hasText: "Fake GPU" }).click();
    const sshSessionId = await launchSessionAndWait(page, () =>
      page.locator(".modal").getByRole("button", { name: "Launch Session", exact: true }).click(),
    );

    await typeInActiveTerminal(page, "echo REMOTE_SSH_PTY_OK && pwd", sshSessionId);
    await waitForTerminalText(page, sshSessionId, "REMOTE_SSH_PTY_OK");
    await waitForTerminalText(page, sshSessionId, "/home/harbor/workspace");

    // Statusbar Forwards & Run popover displays remote commands & port forwards for the focused SSH session
    await page.locator(".statusbar button.status-btn", { hasText: /^Forwards & Run$/ }).click();

    const cmdSessionId = await launchSessionAndWait(page, () =>
      page.locator(".status-popover .repo-card", { hasText: "Remote Whoami" }).click(),
    );
    const cmdTab = page.locator(`.tab-btn[data-session-id="${cmdSessionId}"]`);
    await expect(cmdTab).toContainText("Remote Whoami");
    await waitForTerminalText(page, cmdSessionId, "harbor");
    await waitForTerminalText(page, cmdSessionId, "/home/harbor/workspace");

    // Start SSH Port Forward (127.0.0.1:localForwardPort -> container 127.0.0.1:8080)
    await page.locator(".statusbar button.status-btn", { hasText: /^Forwards & Run$/ }).click();
    const fwdCard = page.locator(".status-popover .repo-card", { hasText: "Test API" });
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
