import { expect, test } from "@playwright/test";
import fs from "node:fs";
import { launchTestElectron } from "./helpers/electron";
import path from "node:path";
import {
  createTempFixtures,
  findFreePort,
  launchSessionAndWait,
  repoRoot,
  startIsolatedDaemon,
  type RunningDaemon,
  type TempFixtures,
  typeInActiveTerminal,
  waitForTerminalText,
} from "./helpers/harborEnv";

let fixtures: TempFixtures;
let daemon: RunningDaemon;
let userDataDir: string;

test.beforeAll(async () => {
  const distHtml = path.join(repoRoot, "apps", "web", "dist", "index.html");
  if (!fs.existsSync(distHtml)) {
    throw new Error(`Missing ${distHtml}. Run: pnpm build:web`);
  }

  fixtures = createTempFixtures();
  userDataDir = path.join(fixtures.rootDir, "electron-user-data");
  fs.mkdirSync(userDataDir, { recursive: true });

  const daemonPort = await findFreePort();
  daemon = await startIsolatedDaemon({
    port: daemonPort,
    dataDir: fixtures.dataDir,
  });
});

test.afterAll(async () => {
  await daemon?.stop();
  fixtures?.cleanup();
});

test.describe("Harbor Electron Desktop Shell", () => {
  test("restricts native paths to the desktop Hub and preserves a session draft across refresh", async () => {
    fs.copyFileSync(path.join(repoRoot, "tests/e2e/fixtures/clip.mp4"), path.join(fixtures.betaPath, "clip.mp4"));
    fs.copyFileSync(path.join(repoRoot, "apps/desktop/icons/32x32.png"), path.join(fixtures.betaPath, "icon.png"));
    fs.writeFileSync(path.join(fixtures.betaPath, "index.html"), '<img src="icon.png" alt="Project icon"><script>document.title="executed"</script>');
    const app = await launchTestElectron(daemon.port, path.join(fixtures.rootDir, "paths-user-data"));
    try {
      const win = await app.firstWindow();
      const browse = win.getByRole("button", { name: "Browse", exact: true });
      const createProject = win.getByTitle("Create Project", { exact: true });
      await createProject.click();
      await expect(browse).toBeVisible();
      await win.getByRole("button", { name: "Remote SSH", exact: true }).click();
      await expect(browse).toBeHidden();
      await win.getByRole("button", { name: "Local Folder" }).click();
      await win.fill("#project-path", fixtures.betaPath);
      await win.fill("#project-name", "path-owner");
      await win.locator(".modal").getByRole("button", { name: "Create Project" }).click();
      const card = win.locator(".project-card", { hasText: "path-owner" });
      const projectId = await card.getAttribute("data-project-id");
      await card.click();
      await launchSessionAndWait(win, () => win.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click());
      const openFolder = win.getByRole("button", { name: "Open directory in file manager" });
      await expect(openFolder).toBeVisible();
      await win.locator('.tree-row[title="index.html"]').click();
      const icon = win.frameLocator('iframe[title="Static HTML preview"]').getByAltText("Project icon");
      await expect(icon).toHaveJSProperty("naturalWidth", 32);
      expect(await icon.evaluate(() => ({
        hasBridge: "__HARBOR_DESKTOP__" in window,
        hasNode: "require" in window,
        ranScript: document.title === "executed",
      }))).toEqual({ hasBridge: false, hasNode: false, ranScript: false });
      const clip = win.locator(".tree-row", { hasText: "clip.mp4" });
      const video = win.getByTestId("video-preview-stage");
      const external = video.getByRole("button", { name: "Open Externally" });
      await clip.click();
      await expect(external).toBeVisible();
      await win.getByRole("button", { name: "Quick New Session in path-owner", exact: true }).click();
      await expect(browse).toBeVisible();
      await win.getByRole("button", { name: "Harbor Node", exact: true }).click();
      await expect(browse).toBeHidden();
      await win.fill("#session-path", "/draft/path");
      await win.fill("#session-title", "unsaved draft");
      // A project change broadcasts a real background refresh of projects, presets and sessions.
      expect((await win.request.patch(`${daemon.url}/api/projects/${projectId}`, { data: { name: "path-owner-renamed" } })).ok()).toBe(true);
      await expect(win.getByRole("heading", { name: "New Session in path-owner-renamed" })).toBeVisible();
      await expect(win.locator("#session-path")).toHaveValue("/draft/path");
      await expect(win.locator("#session-title")).toHaveValue("unsaved draft");
      await expect(browse).toBeHidden();
      await win.keyboard.press("Escape");
      // Even a custom URL identical to the preload's loopback endpoint isn't a trusted default profile.
      await win.locator(".daemon-pill").click();
      await win.getByPlaceholder("http://10.0.0.5:4747").fill(daemon.url);
      await win.getByRole("button", { name: "Add & Switch" }).click();
      await win.locator(".sidebar-session-row").first().click();
      await expect(openFolder).toBeHidden();
      await clip.click();
      await expect(video).toBeVisible();
      await expect(external).toBeHidden();
      await win.getByRole("button", { name: "Quick New Session in path-owner-renamed", exact: true }).click();
      await expect(win.locator("#session-path")).toHaveValue(fixtures.betaPath);
      await expect(browse).toBeHidden();
      await win.keyboard.press("Escape");
      await createProject.click();
      await expect(win.locator("#project-path")).toBeVisible();
      await expect(browse).toBeHidden();
    } finally {
      await app.close();
    }
  });

  test("launches packaged Electron shell, connects to isolated daemon, runs PTY, and handles notification click IPC", async () => {
    const electronApp = await launchTestElectron(daemon.port, userDataDir);

    const pageErrors: string[] = [];
    try {
      const win = await electronApp.firstWindow();
      win.on("pageerror", (err) => pageErrors.push(err.message));
      await win.waitForLoadState("domcontentloaded");
      await expect(win).toHaveTitle(/Harbor/);

      const bridgeInfo = await win.evaluate(() => {
        const b = (window as Window & {
          __HARBOR_DESKTOP__?: {
            runtime?: string;
            daemonUrl?: string;
            notify?: (p: unknown) => void;
            dialog?: { pickDirectory?: (p?: string) => Promise<string | null> };
            shell?: { openPath?: (p: string) => Promise<string | null> };
          };
        }).__HARBOR_DESKTOP__;
        return {
          runtime: b?.runtime ?? null,
          daemonUrl: b?.daemonUrl ?? null,
          hasNotify: typeof b?.notify === "function",
          hasPickDirectory: typeof b?.dialog?.pickDirectory === "function",
          hasOpenPath: typeof b?.shell?.openPath === "function",
        };
      });
      expect(bridgeInfo).toEqual({
        runtime: "electron",
        daemonUrl: daemon.url,
        hasNotify: true,
        hasPickDirectory: true,
        hasOpenPath: true,
      });

      await expect(win.locator(".daemon-pill")).toContainText("daemon v");
      await expect(win.locator(".daemon-pill .dot-ok")).toBeVisible();

      // Register proj-alpha and create two PTY sessions so we can test focus-session IPC switching
      await win.locator('button[title="Create Project"]').click();
      await win.fill("#project-path", fixtures.alphaPath);
      await win.fill("#project-name", "proj-alpha");
      await win
        .locator(".modal")
        .getByRole("button", { name: "Create Project", exact: true })
        .click();
      const alphaCard = win.locator(".project-card", { hasText: "proj-alpha" });
      await expect(alphaCard).toBeVisible();
      const projectId = (await alphaCard.getAttribute("data-project-id"))!;

      // Session 1
      const firstSessionId = await launchSessionAndWait(win, () =>
        win.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
      );
      await typeInActiveTerminal(win, "echo ELECTRON_SMOKE_OK_77", firstSessionId);
      await waitForTerminalText(win, firstSessionId, "ELECTRON_SMOKE_OK_77");
      // Regression guard for @xterm/xterm requestMode DECRQM minifier ReferenceError
      await typeInActiveTerminal(
        win,
        "printf '\\033[?2026$p\\033[?2027$pHARBOR_DECRQM_OK\\n'",
        firstSessionId,
      );
      await waitForTerminalText(win, firstSessionId, "HARBOR_DECRQM_OK");

      // Exercise the real notification click handler without opening an OS popup.
      await electronApp.evaluate(({ Notification }) => {
        Notification.isSupported = () => true;
        Notification.prototype.show = function () {
          Object.assign(globalThis, { clickHubNotification: () => this.emit("click") });
        };
      });
      await win.evaluate(
        ({ pId, sId, hubUrl }) => {
          const b = (window as Window & {
            __HARBOR_DESKTOP__?: {
              notify?: (p: { hubId: string; hubUrl: string; title: string; body: string; projectId: string; sessionId: string }) => void;
            };
          }).__HARBOR_DESKTOP__;
          b?.notify?.({
            hubId: "default",
            hubUrl,
            title: "Harbor Smoke",
            body: "Test notification",
            projectId: pId,
            sessionId: sId,
          });
        },
        { pId: projectId, sId: firstSessionId, hubUrl: daemon.url },
      );

      // Session 2 becomes active
      const secondSessionId = await launchSessionAndWait(win, () =>
        win.locator('button[title="New Shell in current directory"]').click(),
      );
      expect(secondSessionId).not.toBe(firstSessionId);
      await expect(
        win.locator(`.terminal-pane-wrap[data-session-id="${firstSessionId}"]`),
      ).toBeHidden();

      // Simulate notification click event from Electron main process -> focuses Session 1
      await electronApp.evaluate(
        ({ BrowserWindow }, payload) => {
          const w = BrowserWindow.getAllWindows()[0];
          w?.webContents.send("harbor:focus-session", payload);
        },
        { projectId, sessionId: firstSessionId },
      );

      await expect(
        win.locator(`.terminal-pane-wrap[data-session-id="${firstSessionId}"]`),
      ).toBeVisible();
      await waitForTerminalText(win, firstSessionId, "ELECTRON_SMOKE_OK_77");
      await win.locator(`.sidebar-session-row[data-session-id="${secondSessionId}"]`).click();
      await expect(win.locator(`.terminal-pane-wrap[data-session-id="${secondSessionId}"]`)).toBeVisible();
      await win.getByTestId("daemon-pill-btn").click();
      await win.getByPlaceholder("Label (e.g. Lab GPU Hub)").fill("Other Hub");
      await win.getByPlaceholder("http://10.0.0.5:4747").fill(`http://127.0.0.1:${await findFreePort()}`);
      await win.getByRole("button", { name: "Add & Switch" }).click();
      await expect(win.getByTestId("daemon-pill-btn")).toContainText("Other Hub");
      await electronApp.evaluate(() => (globalThis as typeof globalThis & { clickHubNotification: () => void }).clickHubNotification());
      await expect(win.getByTestId("daemon-pill-btn")).toContainText("daemon v");
      await expect(win.locator(`.terminal-pane-wrap[data-session-id="${firstSessionId}"]`)).toBeVisible();
      expect(pageErrors).toEqual([]);
    } finally {
      await electronApp.close();
    }
  });
});
