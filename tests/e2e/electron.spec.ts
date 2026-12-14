import { expect, test } from "@playwright/test";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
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
    const cspViolations: string[] = [];
    try {
      const win = await electronApp.firstWindow();
      win.on("pageerror", (err) => pageErrors.push(err.message));
      win.on("console", (msg) => {
        if (msg.type() === "error" && /Content Security Policy|Refused to/i.test(msg.text())) {
          cspViolations.push(msg.text());
        }
      });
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

      // Regression guard for Electron Ctrl/Cmd+Click on external http(s) OSC 8 links
      // (Chromium reports disposition: "background-tab" under modifier-click).
      await electronApp.evaluate(({ shell }) => {
        const g = globalThis as typeof globalThis & {
          __openedExternalUrls?: string[];
          __origOpenExternal?: typeof shell.openExternal;
        };
        g.__openedExternalUrls = [];
        g.__origOpenExternal = shell.openExternal.bind(shell);
        shell.openExternal = async (url: string) => {
          g.__openedExternalUrls!.push(url);
        };
      });
      await typeInActiveTerminal(
        win,
        "printf '\\033[2J\\033[H\\033]8;id=mr45;http://example.com/mr/45\\033\\\\http://example.com/mr/45\\033]8;;\\033\\\\ %s%s\\nELECTRON_SMOKE_OK_77\\n' LINK READY",
        firstSessionId,
      );
      await waitForTerminalText(win, firstSessionId, "LINKREADY");
      const firstPane = win.locator(`.terminal-pane-wrap[data-session-id="${firstSessionId}"]`);
      const screenBox = (await firstPane.locator(".xterm-screen").boundingBox())!;
      const linkX = screenBox.x + 24;
      const linkY = screenBox.y + 9;
      const modKey = process.platform === "darwin" ? "Meta" : "Control";
      await win.mouse.move(linkX, linkY);
      await expect(firstPane.locator(".term-link-hint")).toBeVisible();
      await win.keyboard.down(modKey);
      await win.mouse.click(linkX, linkY);
      await win.keyboard.up(modKey);
      await expect
        .poll(() =>
          electronApp.evaluate(
            () =>
              (globalThis as typeof globalThis & { __openedExternalUrls?: string[] })
                .__openedExternalUrls ?? [],
          ),
        )
        .toEqual(["http://example.com/mr/45"]);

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

      // Verify production dist Mermaid sequence diagram preview inside Electron file:// shell
      const invalidSeq = "sequenceDiagram\nnot a valid message";
      const validSeq = "sequenceDiagram\nClient->>Server: Request\nServer-->>Client: Response";
      fs.writeFileSync(
        path.join(fixtures.alphaPath, "electron-seq.md"),
        `\`\`\`mermaid\n${invalidSeq}\n\`\`\`\n\n\`\`\`mermaid\n${validSeq}\n\`\`\`\n`,
      );
      await win.getByRole("button", { name: "Refresh Explorer" }).click();
      await win.locator('.tree-row', { hasText: "electron-seq.md" }).click();
      const preview = win.locator(".pane-preview");
      const seqImg = preview.getByRole("img", { name: "Mermaid sequence diagram" });
      await expect(seqImg).toBeVisible();
      const seqInfo = await seqImg.evaluate((img: HTMLImageElement) => ({
        width: img.naturalWidth,
      }));
      expect(seqInfo.width).toBeGreaterThan(0);
      await expect(preview.locator("pre code")).toHaveText([invalidSeq]);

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
      expect(cspViolations).toEqual([]);
    } finally {
      await electronApp
        .evaluate(({ shell }) => {
          const g = globalThis as typeof globalThis & {
            __origOpenExternal?: typeof shell.openExternal;
          };
          if (g.__origOpenExternal) {
            shell.openExternal = g.__origOpenExternal;
          }
        })
        .catch(() => {});
      await electronApp.close();
    }
  });

  test("grants real local-fonts and clipboard permissions to packaged main frame while denying child frames", async () => {
    const electronApp = await launchTestElectron(
      daemon.port,
      path.join(fixtures.rootDir, "perm-user-data"),
    );
    try {
      const win = await electronApp.firstWindow();
      await expect(win.locator(".daemon-pill .dot-ok")).toBeVisible();

      // 1. Real Settings modal click -> local-fonts enumerates >0 installed system fonts cleanly.
      await win.getByRole("button", { name: "Settings" }).click();
      await expect(win.getByTestId("settings-font-source")).toHaveText("Installed local fonts");
      const optionCount = await win.locator("#harbor-system-fonts option").count();
      expect(optionCount).toBeGreaterThan(0);

      const realFontCount = await win.evaluate(async () => {
        const fn = (window as Window & { queryLocalFonts?: () => Promise<Array<{ family: string }>> })
          .queryLocalFonts;
        if (typeof fn !== "function") return -1;
        const list = await fn();
        return list.length;
      });
      expect(realFontCount).toBeGreaterThan(0);
      await win.keyboard.press("Escape");

      // 2. Real clipboard write & read succeed in the packaged main frame.
      const clipboardResult = await win.evaluate(async () => {
        const token = "HARBOR_CLIPBOARD_OK_42";
        await navigator.clipboard.writeText(token);
        return await navigator.clipboard.readText();
      });
      expect(clipboardResult).toBe("HARBOR_CLIPBOARD_OK_42");

      // 3. Child iframe permission boundary: a subframe in the same window must NOT inherit local-fonts or clipboard access.
      const childProbe = await win.evaluate(async () => {
        const iframe = document.createElement("iframe");
        iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
        iframe.setAttribute("allow", "local-fonts *; clipboard-read *; clipboard-write *");
        document.body.appendChild(iframe);
        const childWin = iframe.contentWindow as
          | (Window & {
              queryLocalFonts?: () => Promise<unknown[]>;
              navigator: Navigator;
            })
          | null;
        if (!childWin) {
          iframe.remove();
          throw new Error("Missing childWindow");
        }
        const results: Record<string, string> = {};
        try {
          const st = await childWin.navigator.permissions.query({
            name: "local-fonts" as PermissionName,
          });
          results.localFontsPerm = st.state;
        } catch (err) {
          results.localFontsPerm = `err:${err instanceof Error ? err.name : String(err)}`;
        }
        try {
          const fonts = (await childWin.queryLocalFonts?.()) ?? [];
          results.localFontsCall = `ok:${fonts.length}`;
        } catch (err) {
          results.localFontsCall = `err:${err instanceof Error ? err.name : String(err)}`;
        }
        try {
          const st = await childWin.navigator.permissions.query({
            name: "clipboard-read" as PermissionName,
          });
          results.clipboardPerm = st.state;
        } catch (err) {
          results.clipboardPerm = `err:${err instanceof Error ? err.name : String(err)}`;
        }
        try {
          await childWin.navigator.clipboard.readText();
          results.clipboardRead = "ok";
        } catch (err) {
          results.clipboardRead = `err:${err instanceof Error ? err.name : String(err)}`;
        }
        iframe.remove();
        return results;
      });
      expect(childProbe.localFontsPerm).toBe("denied");
      // Chromium resolves queryLocalFonts() to [] when local-fonts permission is denied.
      expect(childProbe.localFontsCall).toBe("ok:0");
      expect(childProbe.clipboardPerm).toBe("denied");
      expect(childProbe.clipboardRead).toMatch(/^err:/);
    } finally {
      await electronApp.close();
    }
  });

  for (const [label, healthPayload, expectedFragment] of [
    [
      "rejects a Harbor Node endpoint without issuing business requests",
      { status: "ok", mode: "node", protocol_version: 5, version: "0.2.1", pid: 1, uptime_secs: 1, data_dir: "/tmp" },
      "mode",
    ],
    [
      "rejects an incompatible protocol Hub without issuing business requests",
      { status: "ok", mode: "hub", protocol_version: 3, version: "0.1.0", pid: 1, uptime_secs: 1, data_dir: "/tmp" },
      "Incompatible",
    ],
  ] as const) {
    test(label, async () => {
      const port = await findFreePort();
      const businessRequests: string[] = [];
      const server = http.createServer((req, res) => {
        const reqPath = (req.url ?? "/").split("?", 1)[0];
        if (reqPath === "/api/health") {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(healthPayload));
          return;
        }
        businessRequests.push(reqPath);
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
      const electronApp = await launchTestElectron(port, path.join(fixtures.rootDir, `bad-hub-${port}`));
      try {
        const win = await electronApp.firstWindow();
        const banner = win.getByTestId("hub-connection-error");
        await expect(banner).toBeVisible();
        await expect(banner).toContainText(expectedFragment);
        await expect(banner.getByRole("button", { name: "Retry" })).toBeVisible();
        expect(businessRequests).toEqual([]);
      } finally {
        await electronApp.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  }

  test("bounds unresponsive daemon wait and shows recoverable error UI", async () => {
    const port = await findFreePort();
    const openSockets = new Set<net.Socket>();
    const server = net.createServer((sock) => {
      openSockets.add(sock);
      sock.on("close", () => openSockets.delete(sock));
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

    const started = Date.now();
    const electronApp = await launchTestElectron(port, path.join(fixtures.rootDir, `hang-hub-${port}`));
    try {
      const win = await electronApp.firstWindow();
      const banner = win.getByTestId("hub-connection-error");
      await expect(banner).toBeVisible({ timeout: 10_000 });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(12_000);
      await expect(banner.getByRole("button", { name: "Retry" })).toBeVisible();
      await expect(banner.getByRole("button", { name: "Switch Hub" })).toBeVisible();
    } finally {
      for (const s of openSockets) s.destroy();
      await electronApp.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
