import { _electron as electron, expect, test } from "@playwright/test";
import fs from "node:fs";
import { createRequire } from "node:module";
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
  test("launches packaged Electron shell, connects to isolated daemon, runs PTY, and handles notification click IPC", async () => {
    const require = createRequire(path.join(repoRoot, "apps", "desktop", "package.json"));
    const electronBin = require("electron") as string;

    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== "HARBOR_DEV_URL") {
        cleanEnv[k] = v;
      }
    }

    const electronApp = await electron.launch({
      executablePath: electronBin,
      args: [path.join(repoRoot, "apps", "desktop", "electron", "main.mjs"), "--no-sandbox"],
      env: {
        ...cleanEnv,
        HARBOR_HOST: "127.0.0.1",
        HARBOR_PORT: String(daemon.port),
        HARBOR_USER_DATA_DIR: userDataDir,
        HARBOR_ALLOW_MULTI_INSTANCE: "1",
      },
    });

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

      // Trigger preload notify bridge safely
      await win.evaluate(
        ({ pId, sId }) => {
          const b = (window as Window & {
            __HARBOR_DESKTOP__?: {
              notify?: (p: { title: string; body: string; projectId: string; sessionId: string }) => void;
            };
          }).__HARBOR_DESKTOP__;
          b?.notify?.({
            title: "Harbor Smoke",
            body: "Test notification",
            projectId: pId,
            sessionId: sId,
          });
        },
        { pId: projectId, sId: firstSessionId },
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
      expect(pageErrors).toEqual([]);
    } finally {
      await electronApp.close();
    }
  });
});
