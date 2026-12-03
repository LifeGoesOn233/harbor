import { expect, test } from "@playwright/test";
import {
  assertNoHorizontalOverflow,
  createTempFixtures,
  ensureProjectRegistered,
  findFreePort,
  gotoHarbor,
  launchSessionAndWait,
  resolveBinary,
  startIsolatedDaemon,
  startIsolatedVite,
  type RunningDaemon,
  type RunningVite,
  type TempFixtures,
  typeInActiveTerminal,
  waitForTerminalText,
} from "./helpers/harborEnv";

let fixtures: TempFixtures;
let daemon: RunningDaemon;
let vite: RunningVite;
let harborCliPath: string;

test.beforeAll(async () => {
  harborCliPath = resolveBinary("harbor");
  fixtures = createTempFixtures();
  const daemonPort = await findFreePort();
  const webPort = await findFreePort();
  daemon = await startIsolatedDaemon({
    port: daemonPort,
    dataDir: fixtures.dataDir,
  });
  vite = await startIsolatedVite({
    webPort,
    daemonUrl: daemon.url,
  });
});

test.afterAll(async () => {
  await vite?.stop();
  await daemon?.stop();
  fixtures?.cleanup();
});

test.describe("Harbor Web Workbench", () => {
  test("creates project, launches session, inspects files & git diff, and preserves layout bounds", async ({
    page,
  }) => {
    await gotoHarbor(page, vite.url);
    await expect(page.locator(".daemon-pill")).toContainText("daemon v");

    // Create proj-alpha (multi-repo) via modal
    await page.locator('button[title="Create Project"]').click();
    await page.fill("#project-path", fixtures.alphaPath);
    await page.fill("#project-name", "proj-alpha");
    await page
      .locator(".modal")
      .getByRole("button", { name: "Create Project", exact: true })
      .click();
    await expect(page.locator(".project-card", { hasText: "proj-alpha" })).toBeVisible();

    // Create proj-beta (single-repo) via modal
    await page.locator('button[title="Create Project"]').click();
    await page.fill("#project-path", fixtures.betaPath);
    await page.fill("#project-name", "proj-beta");
    await page
      .locator(".modal")
      .getByRole("button", { name: "Create Project", exact: true })
      .click();
    await expect(page.locator(".project-card", { hasText: "proj-beta" })).toBeVisible();

    // Select proj-alpha and launch a Shell session (Explorer follows active session)
    const alphaCard = page.locator(".project-card", { hasText: "proj-alpha" });
    await alphaCard.click();
    await launchSessionAndWait(page, () =>
      page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
    );

    // Click README.md in Explorer -> PreviewStage opens with file contents
    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    const preview = page.locator(".pane-preview");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Line 1: Harbor E2E Alpha");

    // Open Git tab in RightSidebar and inspect repo-core diff
    await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
    const repoCoreCard = page.locator(".repo-card", { hasText: "repo-core" });
    await expect(repoCoreCard).toBeVisible();
    await repoCoreCard.locator(".tree-row", { hasText: "src/lib.rs" }).click();
    await expect(preview).toContainText("e2e-unstaged-change");

    // Drag a pane resizer and verify layout never overflows horizontally
    const firstResizer = page.locator(".resizer").first();
    const box = await firstResizer.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 5 });
      await page.mouse.up();
    }
    await assertNoHorizontalOverflow(page);

    // Toggle preview via keyboard shortcut and verify no overflow
    await page.keyboard.press("Control+e");
    await expect(preview).toBeHidden();
    await page.keyboard.press("Control+e");
    await expect(preview).toBeVisible();
    await assertNoHorizontalOverflow(page);
  });

  test("preserves terminal keep-alive across project switches, split view, and Preview To TUI paste", async ({
    page,
  }) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await ensureProjectRegistered(daemon.url, fixtures.betaPath, "proj-beta");
    await gotoHarbor(page, vite.url);

    const alphaCard = page.locator(".project-card", { hasText: "proj-alpha" });
    await alphaCard.click();

    // Launch Shell #1 in proj-alpha (or attach if none exists yet)
    const emptyAlphaShell = page
      .locator(".agent-stage-body")
      .getByRole("button", { name: "Shell", exact: true });
    const alphaSessionId = await launchSessionAndWait(page, async () => {
      if (await emptyAlphaShell.isVisible().catch(() => false)) {
        await emptyAlphaShell.click();
      } else {
        await page.locator('button[title="New Shell in current directory"]').click();
      }
    });
    const alphaPane = page.locator(`.terminal-pane-wrap[data-session-id="${alphaSessionId}"]`);

    await typeInActiveTerminal(page, "echo HARBOR_ALPHA_KEEPALIVE_101", alphaSessionId);
    await waitForTerminalText(page, alphaSessionId, "HARBOR_ALPHA_KEEPALIVE_101");

    // Select line range L2-L4 on README.md in PreviewStage and click To TUI
    await page.locator(".seg-tabs button", { hasText: /^Files$/ }).click();
    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    const preview = page.locator(".pane-preview");
    await expect(preview).toContainText("Line 1: Harbor E2E Alpha");

    await preview.locator("button.code-ln", { hasText: /^2$/ }).click();
    await preview.locator("button.code-ln", { hasText: /^4$/ }).click({ modifiers: ["Shift"] });
    await preview.getByRole("button", { name: "To TUI" }).click();
    await waitForTerminalText(page, alphaSessionId, "@README.md#L2-L4");
    await alphaPane.locator(".xterm-host").click();
    await page.keyboard.press("Control+c");

    // Switch to proj-beta, spawn shell, write distinct output
    const betaCard = page.locator(".project-card", { hasText: "proj-beta" });
    await betaCard.click();
    const emptyBetaShell = page
      .locator(".agent-stage-body")
      .getByRole("button", { name: "Shell", exact: true });
    const betaSessionId = await launchSessionAndWait(page, async () => {
      if (await emptyBetaShell.isVisible().catch(() => false)) {
        await emptyBetaShell.click();
      } else {
        await page.locator('button[title="New Shell in current directory"]').click();
      }
    });
    expect(betaSessionId).not.toBe(alphaSessionId);

    await typeInActiveTerminal(page, "echo HARBOR_BETA_202", betaSessionId);
    await waitForTerminalText(page, betaSessionId, "HARBOR_BETA_202");

    // Switch back to proj-alpha -> original terminal buffer is still intact (Keep-Alive)
    await alphaCard.click();
    await expect(
      page.locator(`.terminal-pane-wrap[data-session-id="${alphaSessionId}"]`),
    ).toBeVisible();
    await waitForTerminalText(page, alphaSessionId, "HARBOR_ALPHA_KEEPALIVE_101");

    // Launch a second shell in proj-alpha and enable Split View
    await launchSessionAndWait(page, () =>
      page.locator('button[title="New Shell in current directory"]').click(),
    );
    await page.locator('button[title="Toggle Split TUI View (2 agents side by side)"]').click();

    await expect(page.locator(".terminal-grid.split")).toBeVisible();
    await expect(page.locator(".terminal-pane-wrap:visible")).toHaveCount(2);
    await assertNoHorizontalOverflow(page);
  });

  test("updates status lights via L1/L2 hooks, runs local commands, and supports Stop -> Restart", async ({
    page,
  }) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);

    const alphaCard = page.locator(".project-card", { hasText: "proj-alpha" });
    await alphaCard.click();

    const emptyShell = page
      .locator(".agent-stage-body")
      .getByRole("button", { name: "Shell", exact: true });
    const sessionId = await launchSessionAndWait(page, async () => {
      if (await emptyShell.isVisible().catch(() => false)) {
        await emptyShell.click();
      } else {
        await page.locator('button[title="New Shell in current directory"]').click();
      }
    });

    await typeInActiveTerminal(page, "echo HARBOR_HOOK_READY", sessionId);
    await waitForTerminalText(page, sessionId, "HARBOR_HOOK_READY");

    const sidebarRow = page.locator(`.sidebar-session-row[data-session-id="${sessionId}"]`);
    const tabBtn = page.locator(`.tab-btn[data-session-id="${sessionId}"]`);

    // L1 Explicit Hook via harbor CLI inside PTY
    await typeInActiveTerminal(
      page,
      `"${harborCliPath}" hook waiting_approval --message "E2E approval"`,
      sessionId,
    );
    await expect(sidebarRow).toHaveAttribute("data-session-state", "waiting_approval");
    await expect(tabBtn).toHaveAttribute("data-session-state", "waiting_approval");
    await expect(sidebarRow.locator(".dot-warn")).toBeVisible();

    // L2 OSC 7501 signal via printf inside PTY
    await typeInActiveTerminal(page, "printf '\\033]7501;state=done;msg=E2E+Done\\007'", sessionId);
    await expect(sidebarRow).toHaveAttribute("data-session-state", "done");
    await expect(tabBtn).toHaveAttribute("data-session-state", "done");
    await expect(sidebarRow.locator(".dot-done")).toBeVisible();

    // Soft-stop the session -> remains persisted & browsable in Explorer, then Restart under same ID
    const pane = page.locator(`.terminal-pane-wrap[data-session-id="${sessionId}"]`);
    await page.locator('.pane-agent button[title="Stop process (keep session)"]').first().click();
    await expect(sidebarRow).toHaveAttribute("data-session-state", "stopped");
    await expect(pane).toContainText("Session stopped");

    await page.locator(".seg-tabs button", { hasText: /^Files$/ }).click();
    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    await expect(page.locator(".pane-preview")).toContainText("Line 1: Harbor E2E Alpha");

    await pane.getByRole("button", { name: "Restart", exact: true }).click();
    await expect(sidebarRow).not.toHaveAttribute("data-session-state", "stopped");
    await typeInActiveTerminal(page, "echo HARBOR_RESTARTED_OK", sessionId);
    await waitForTerminalText(page, sessionId, "HARBOR_RESTARTED_OK");

    // Local .harbor.toml command via Run tab
    await page.locator(".seg-tabs button", { hasText: /^Run$/ }).click();
    const cmdSessionId = await launchSessionAndWait(page, () =>
      page.locator(".repo-card", { hasText: "Echo Marker" }).click(),
    );

    const cmdTab = page.locator(`.tab-btn[data-session-id="${cmdSessionId}"]`);
    await expect(cmdTab).toContainText("Echo Marker");
    await waitForTerminalText(page, cmdSessionId, "HARBOR_LOCAL_CMD_OK");
  });
});
