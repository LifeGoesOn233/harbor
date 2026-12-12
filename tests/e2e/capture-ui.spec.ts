import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { launchTestElectron } from "./helpers/electron";
import path from "node:path";
import { startFakeSsh, type FakeSshInstance } from "./helpers/fakeSsh";
import {
  createTempFixtures,
  ensureProjectRegistered,
  findFreePort,
  gotoHarbor,
  launchSessionAndWait,
  repoRoot,
  resolveBinary,
  startIsolatedDaemon,
  startIsolatedVite,
  type RunningDaemon,
  type RunningVite,
  type TempFixtures,
  typeInActiveTerminal,
  waitForTerminalText,
} from "./helpers/harborEnv";

import { buildGalleryHtml, type CapturedShot } from "./helpers/gallery";

const outDir = path.resolve(
  repoRoot,
  process.env.HARBOR_UI_SNAPSHOT_DIR?.trim() || "artifacts/ui-snapshots",
);
const captured: CapturedShot[] = [];

let fakeSsh: FakeSshInstance | null = null;
let localForwardPort = 0;
let fixtures: TempFixtures;
let daemon: RunningDaemon;
let vite: RunningVite;
let harborCliPath: string;
let userDataDir: string;

function isDockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function snap(
  page: Page,
  file: string,
  title: string,
  notes: string,
): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(180);
  const vp = page.viewportSize();
  const viewport = vp ? `${vp.width}×${vp.height}` : "native";
  await page.screenshot({ path: path.join(outDir, file) });
  captured.push({ file, title, viewport, notes });
  console.log(`[capture:ui] saved ${file} (${viewport})`);
}

test.beforeAll(async () => {
  fs.mkdirSync(outDir, { recursive: true });

  harborCliPath = resolveBinary("harbor");
  if (isDockerAvailable()) {
    localForwardPort = await findFreePort();
    fakeSsh = await startFakeSsh();
  } else {
    console.warn("[capture:ui] Docker unavailable — skipping 06-remote-ssh-forwards.png");
  }

  fixtures = createTempFixtures(
    fakeSsh
      ? {
          remote: {
            sshHost: fakeSsh.hostAlias,
            remotePath: fakeSsh.remotePath,
            localForwardPort,
          },
        }
      : undefined,
  );
  userDataDir = path.join(fixtures.rootDir, "electron-user-data");
  fs.mkdirSync(userDataDir, { recursive: true });

  const daemonPort = await findFreePort();
  const webPort = await findFreePort();
  daemon = await startIsolatedDaemon({
    port: daemonPort,
    dataDir: fixtures.dataDir,
    extraEnv: fakeSsh
      ? {
          HARBOR_SSH_CONFIG: fakeSsh.sshConfigPath,
          HARBOR_SSH_CONTROL_DIR: fakeSsh.controlDir,
        }
      : undefined,
  });
  vite = await startIsolatedVite({
    webPort,
    daemonUrl: daemon.url,
  });
});

test.afterAll(async () => {
  fs.writeFileSync(path.join(outDir, "index.html"), buildGalleryHtml(captured), "utf8");
  console.log(`[capture:ui] gallery written to ${path.join(outDir, "index.html")}`);
  await vite?.stop();
  await daemon?.stop();
  fixtures?.cleanup();
  fakeSsh?.cleanup();
});

test.describe("Harbor UI Snapshot Gallery", () => {
  test("captures full Harbor web & remote UI gallery", async ({ page }) => {
    test.setTimeout(90_000);

    // 01: Empty state before registering any projects
    await gotoHarbor(page, vite.url);
    await snap(
      page,
      "01-empty-state.png",
      "01 · Empty State Workbench",
      "Initial empty layout with daemon online pill and zero docked projects.",
    );

    // 02: Create Project modal
    await page.locator('button[title="Create Project"]').click();
    await page.fill("#project-path", fixtures.alphaPath);
    await page.fill("#project-name", "proj-alpha");
    await snap(
      page,
      "02-add-project-modal.png",
      "02 · Create Project Modal",
      "Create project dialog populated with a multi-repo project folder.",
    );

    await page
      .locator(".modal")
      .getByRole("button", { name: "Create Project", exact: true })
      .click();
    await expect(page.locator(".project-card", { hasText: "proj-alpha" })).toBeVisible();
    await ensureProjectRegistered(daemon.url, fixtures.betaPath, "proj-beta");
    await page.locator(".project-card", { hasText: "proj-beta" }).waitFor({ state: "visible" });
    await page.locator(".project-card", { hasText: "proj-alpha" }).click();

    // 03: Four-pane workbench with active PTY + code preview line selection
    const shell1 = await launchSessionAndWait(page, () =>
      page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
    );
    await typeInActiveTerminal(page, 'echo "Harbor Agent Ready — Multi-Repo Workspace"', shell1);
    await waitForTerminalText(page, shell1, "Harbor Agent Ready");

    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    const preview = page.locator(".pane-preview");
    await expect(preview.locator(".markdown-preview")).toContainText("Line 1: Harbor E2E Alpha");
    await preview.getByRole("button", { name: "Source", exact: true }).click();
    await expect(preview).toContainText("Line 1: Harbor E2E Alpha");
    await preview.locator("button.code-ln", { hasText: /^2$/ }).click();
    await preview.locator("button.code-ln", { hasText: /^4$/ }).click({ modifiers: ["Shift"] });

    await snap(
      page,
      "03-workbench-code-preview.png",
      "03 · 4-Pane Workbench + Line Selection",
      "Multi-repo sidebar, live WebGL terminal, highlighted README with L2–L4 selection, and explorer.",
    );

    // 04: Multi-repo Git status & Unified Diff viewer
    await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
    const repoCoreCard = page.locator(".repo-card", { hasText: "repo-core" });
    await expect(repoCoreCard).toBeVisible();
    await repoCoreCard.locator(".tree-row", { hasText: "src/lib.rs" }).click();
    await expect(preview).toContainText("e2e-unstaged-change");

    await snap(
      page,
      "04-git-diff.png",
      "04 · Multi-Repo Git & Unified Diff",
      "Git tab listing modified repo-core alongside unified diff viewer in PreviewStage.",
    );

    // 05: Split view + L1 Hook / L2 OSC / Exited status dots
    await page.keyboard.press("Control+Shift+K");
    const palette = page.locator(".cmd-palette");
    await expect(palette).toBeVisible();
    await palette.locator("input.cmd-input").fill("Toggle Preview Stage");
    await palette.locator(".cmd-item", { hasText: "Toggle Preview Stage" }).click();
    await expect(preview).toBeHidden();

    const shell2 = await launchSessionAndWait(page, () =>
      page.locator('button[title="New Shell in current directory"]').click(),
    );
    await typeInActiveTerminal(page, 'echo "Secondary Agent Pane Ready"', shell2);
    await waitForTerminalText(page, shell2, "Secondary Agent Pane Ready");

    // Run short local command that exits cleanly so sidebar also displays an exited dot
    await page.locator(".statusbar button.status-btn", { hasText: /^Commands$/ }).click();
    const cmdId = await launchSessionAndWait(page, () =>
      page.locator(".status-popover .repo-card", { hasText: "Echo Marker" }).click(),
    );
    await expect(page.locator(`.sidebar-session-row[data-session-id="${cmdId}"]`)).toHaveAttribute(
      "data-session-state",
      "exited",
    );

    // Enable split view between shell1 & shell2 and set distinct hook/OSC states
    await page.locator(`.tab-btn[data-session-id="${shell1}"]`).click();
    await page.locator('button[aria-label="Split Right"]').first().click();
    await expect(page.locator('.wb-split[data-split-direction="horizontal"]')).toBeVisible();

    await typeInActiveTerminal(
      page,
      `"${harborCliPath}" hook waiting_approval --message "Awaiting review"`,
      shell1,
    );
    await expect(page.locator(`.tab-btn[data-session-id="${shell1}"]`)).toHaveAttribute(
      "data-session-state",
      "waiting_approval",
    );

    await typeInActiveTerminal(page, "printf '\\033]7501;state=done;msg=Build+Green\\007'", shell2);
    await expect(page.locator(`.tab-btn[data-session-id="${shell2}"]`)).toHaveAttribute(
      "data-session-state",
      "done",
    );

    await snap(
      page,
      "05-split-and-status-dots.png",
      "05 · Split PTY & Status Lights",
      "Side-by-side split terminals showing waiting_approval (amber hook), done (cyan OSC), and exited states.",
    );

    // 06: Docker Fake SSH + SFTP browsing + active Port Forward
    if (fakeSsh) {
      await page.locator('button[aria-label="New Session"]').first().click();
      await page.locator(".modal .location-chip", { hasText: "Fake GPU" }).click();
      const sshSessionId = await launchSessionAndWait(page, () =>
        page.locator(".modal").getByRole("button", { name: "Launch Session", exact: true }).click(),
      );
      await typeInActiveTerminal(page, 'echo "Remote GPU Shell Connected"', sshSessionId);
      await waitForTerminalText(page, sshSessionId, "Remote GPU Shell Connected");

      await page.locator(".seg-tabs button", { hasText: /^Files$/ }).click();
      await page.locator(".tree-row", { hasText: "README.md" }).first().click();
      await expect(preview).toContainText("Harbor Remote Workspace Fixture");

      await page.locator(".statusbar button.status-btn", { hasText: /^Forwards & Run$/ }).click();
      const fwdCard = page.locator(".status-popover .repo-card", { hasText: "Test API" });
      await fwdCard.getByRole("button", { name: "Start" }).click();
      await expect(fwdCard.getByRole("button", { name: "Stop" })).toBeVisible();
      await expect(fwdCard.locator(".dot-ok")).toBeVisible();

      await snap(
        page,
        "06-remote-ssh-forwards.png",
        "06 · Remote SSH + Harbor Node + Port Forward",
        "Docker fake-ssh target with live SSH PTY, NodeCore README preview, and active 127.0.0.1->:8080 tunnel.",
      );

      await fwdCard.getByRole("button", { name: "Stop" }).click();
      await expect(fwdCard.getByRole("button", { name: "Start" })).toBeVisible();
    }

    // 07: Compact minimum viewport (1024×640) with 4 panes open
    await page.locator(`.sidebar-session-row[data-session-id="${shell1}"]`).click();
    await page.locator(".seg-tabs button", { hasText: /^Files$/ }).click();
    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    await expect(preview).toContainText("Line 1: Harbor E2E Alpha");

    await page.setViewportSize({ width: 1024, height: 640 });
    await page.waitForTimeout(250);
    await snap(
      page,
      "07-min-viewport-1024x640.png",
      "07 · Minimum Viewport Stress (1024×640)",
      "All 4 panes open at Electron minWidth/minHeight bounds (1024×640) verifying clamping and legibility.",
    );
  });

  test("captures real Electron desktop window", async () => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    const distHtml = path.join(repoRoot, "apps", "web", "dist", "index.html");
    if (!fs.existsSync(distHtml)) {
      throw new Error(`Missing ${distHtml}. Run: pnpm build:web`);
    }

    const electronApp = await launchTestElectron(daemon.port, userDataDir);

    try {
      const win = await electronApp.firstWindow();
      await win.waitForLoadState("domcontentloaded");
      await expect(win.locator(".daemon-pill .dot-ok")).toBeVisible();

      const alphaGroup = win.locator(".project-group", { hasText: "proj-alpha" });
      const alphaCard = alphaGroup.locator(".project-card");
      await expect(alphaCard).toBeVisible();
      const existingSessionRow = alphaGroup.locator(".sidebar-session-row").first();
      if (await existingSessionRow.isVisible().catch(() => false)) {
        await existingSessionRow.click();
      } else {
        await alphaCard.click();
      }
      const emptyShell = win
        .locator(".agent-stage-body")
        .getByRole("button", { name: "Shell", exact: true });
      if (await emptyShell.isVisible().catch(() => false)) {
        await launchSessionAndWait(win, () => emptyShell.click());
      }
      await win.locator(".tree-row", { hasText: "README.md" }).first().click();
      await expect(win.locator(".pane-preview .markdown-preview")).toContainText(
        "Line 1: Harbor E2E Alpha",
      );

      await snap(
        win,
        "08-electron-window.png",
        "08 · Electron Desktop Window",
        "Real Chromium Electron shell (file:// production bundle) connected to isolated harbor-daemon.",
      );
    } finally {
      await electronApp.close();
    }
  });
});
