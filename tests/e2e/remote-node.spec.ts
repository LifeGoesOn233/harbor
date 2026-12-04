import { expect, test } from "@playwright/test";
import { startFakeNode } from "./helpers/fakeNode";
import {
  createTempFixtures,
  ensureProjectRegistered,
  findFreePort,
  gotoHarbor,
  launchSessionAndWait,
  startIsolatedDaemon,
  startIsolatedVite,
  typeInActiveTerminal,
  waitForTerminalText,
} from "./helpers/harborEnv";

test.describe("Harbor Docker remote-node workbench", () => {
  test("pure-remote project, mixed local+node sessions, split focus -> Explorer & remote hook", async ({
    page,
  }) => {
    const fakeNode = await startFakeNode();
    const fixtures = createTempFixtures();
    const daemonPort = await findFreePort();
    const webPort = await findFreePort();
    const daemon = await startIsolatedDaemon({
      port: daemonPort,
      dataDir: fixtures.dataDir,
    });
    const vite = await startIsolatedVite({
      webPort,
      daemonUrl: daemon.url,
    });

    try {
      await gotoHarbor(page, vite.url);

      // 1. Create a pure-remote Harbor Node project via UI modal and launch a Shell session
      await page.locator('button[title="Create Project"]').click();
      await page.locator(".modal .seg-tab", { hasText: "Harbor Node" }).click();
      await page.locator("#project-node-endpoint").fill(fakeNode.endpoint);
      await page.locator("#project-path").fill(fakeNode.remotePath);
      await page.locator("#project-name").fill("remote-only");
      await page
        .locator(".modal")
        .getByRole("button", { name: "Create Project", exact: true })
        .click();

      const remoteProjCard = page.locator(".project-card", { hasText: "remote-only" });
      await expect(remoteProjCard).toBeVisible({ timeout: 10000 });
      await expect(remoteProjCard).toHaveClass(/selected/);

      await launchSessionAndWait(page, () =>
        page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
      );

      // Explorer displays remote README.md & PreviewStage displays remote content
      await page.locator(".tree-row", { hasText: "README.md" }).first().click();
      const preview = page.locator(".pane-preview");
      await expect(preview).toContainText("Harbor Remote Node Fixture");

      // Git tab displays remote git repo & unstaged unified diff
      await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
      const gitRow = page.locator(".repo-card .tree-row", { hasText: "src/remote.rs" }).first();
      await expect(gitRow).toBeVisible({ timeout: 10000 });
      await gitRow.click();
      await expect(preview).toContainText("remote-node-unstaged-diff");

      // 2. Register local proj-alpha and launch both a Local shell and a Docker-node shell under it
      await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
      await gotoHarbor(page, vite.url);

      const alphaCard = page.locator(".project-card", { hasText: "proj-alpha" });
      await expect(alphaCard).toBeVisible({ timeout: 10000 });
      await alphaCard.click();
      await expect(alphaCard).toHaveClass(/selected/);

      const localSessionId = await launchSessionAndWait(page, () =>
        page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
      );
      await typeInActiveTerminal(page, 'echo "LOCAL_PWD:$PWD"', localSessionId);
      await waitForTerminalText(page, localSessionId, `LOCAL_PWD:${fixtures.alphaPath}`);

      await page.locator('button[aria-label^="Quick New Session"]').click();
      await page.locator(".modal .seg-tab", { hasText: "Harbor Node" }).click();
      await page.locator(".modal .location-chip", { hasText: /^Shell$/ }).click();
      await page.locator("#session-node-endpoint").fill(fakeNode.endpoint);
      await page.locator("#session-path").fill(fakeNode.remotePath);
      await page.locator("#session-title").fill("Node GPU");
      const remoteSessionId = await launchSessionAndWait(page, () =>
        page.locator(".modal").getByRole("button", { name: "Launch Session", exact: true }).click(),
      );
      await typeInActiveTerminal(page, 'echo "REMOTE_PWD:$PWD"', remoteSessionId);
      await waitForTerminalText(page, remoteSessionId, `REMOTE_PWD:${fakeNode.remotePath}`);

      // 3. Split Right and verify RightSidebar Explorer strictly follows the focused pane
      await page.locator('button[aria-label="Split Right"]').first().click();
      await expect(
        page.locator('.wb-split[data-split-direction="horizontal"]').first(),
      ).toBeVisible();

      const localPane = page.locator(`.terminal-pane-wrap[data-session-id="${localSessionId}"]`);
      const remotePane = page.locator(`.terminal-pane-wrap[data-session-id="${remoteSessionId}"]`);

      await localPane.locator(".xterm-host").click();
      await expect(page.locator(".statusbar .status-item")).toHaveAttribute(
        "title",
        fixtures.alphaPath,
      );
      await expect(page.locator(".tree-row", { hasText: "repo-core" })).toBeVisible();

      await remotePane.locator(".xterm-host").click();
      await expect(page.locator(".statusbar .status-item")).toHaveAttribute(
        "title",
        fakeNode.remotePath,
      );
      await page.locator(".tree-row", { hasText: "README.md" }).first().click();
      await expect(preview).toContainText("Harbor Remote Node Fixture");

      // 4. Run `harbor hook` inside the remote Docker container PTY -> updates Hub state dot
      await typeInActiveTerminal(
        page,
        'harbor hook waiting_approval --message "Node hook"',
        remoteSessionId,
      );
      const remoteTab = page.locator(`.tab-btn[data-session-id="${remoteSessionId}"]`);
      await expect(remoteTab).toHaveAttribute("data-session-state", "waiting_approval", {
        timeout: 10000,
      });
      await expect(remoteTab.locator(".dot-warn")).toBeVisible();
    } finally {
      await vite.stop();
      await daemon.stop();
      fakeNode.cleanup();
      fixtures.cleanup();
    }
  });

  test("remote node stays live with scrollback across Hub restart while local session becomes stopped & resumable", async ({
    page,
  }) => {
    const fakeNode = await startFakeNode();
    const fixtures = createTempFixtures();
    const daemonPort = await findFreePort();
    const webPort = await findFreePort();
    let daemon = await startIsolatedDaemon({
      port: daemonPort,
      dataDir: fixtures.dataDir,
    });
    const vite = await startIsolatedVite({
      webPort,
      daemonUrl: daemon.url,
    });

    try {
      await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "persist-proj");
      await gotoHarbor(page, vite.url);

      const projCard = page.locator(".project-card", { hasText: "persist-proj" });
      await expect(projCard).toHaveClass(/selected/, { timeout: 10000 });

      // Spawn both a Local shell and a Docker-node shell under persist-proj
      const localSessionId = await launchSessionAndWait(page, () =>
        page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
      );
      await typeInActiveTerminal(page, "echo LOCAL_BEFORE_HUB_RESTART", localSessionId);
      await waitForTerminalText(page, localSessionId, "LOCAL_BEFORE_HUB_RESTART");

      await page.locator('button[aria-label^="Quick New Session"]').click();
      await page.locator(".modal .seg-tab", { hasText: "Harbor Node" }).click();
      await page.locator(".modal .location-chip", { hasText: /^Shell$/ }).click();
      await page.locator("#session-node-endpoint").fill(fakeNode.endpoint);
      await page.locator("#session-path").fill(fakeNode.remotePath);
      await page.locator("#session-title").fill("Persist Node");
      const remoteSessionId = await launchSessionAndWait(page, () =>
        page.locator(".modal").getByRole("button", { name: "Launch Session", exact: true }).click(),
      );
      await typeInActiveTerminal(page, "echo BEFORE_HUB_RESTART_MARKER", remoteSessionId);
      await waitForTerminalText(page, remoteSessionId, "BEFORE_HUB_RESTART_MARKER");

      // Stop Hub ONLY while remote Docker node keeps running
      await daemon.stop();

      // Restart Hub on the exact same port & SQLite dataDir
      daemon = await startIsolatedDaemon({
        port: daemonPort,
        dataDir: fixtures.dataDir,
      });

      await gotoHarbor(page, vite.url);

      // Remote-node session survived with identical global UUID, live PTY & scrollback replay
      const remoteRow = page.locator(`.sidebar-session-row[data-session-id="${remoteSessionId}"]`);
      await expect(remoteRow).toBeVisible({ timeout: 10000 });
      await expect(remoteRow).not.toHaveAttribute("data-session-state", "stopped");
      await remoteRow.click();
      await waitForTerminalText(page, remoteSessionId, "BEFORE_HUB_RESTART_MARKER");
      await typeInActiveTerminal(page, "echo AFTER_HUB_RESTART_OK", remoteSessionId);
      await waitForTerminalText(page, remoteSessionId, "AFTER_HUB_RESTART_OK");

      // Local session persisted as `stopped`, stays browsable in Explorer, and restarts cleanly
      const localRow = page.locator(`.sidebar-session-row[data-session-id="${localSessionId}"]`);
      await expect(localRow).toHaveAttribute("data-session-state", "stopped");
      await localRow.click();

      await page.locator(".tree-row", { hasText: "README.md" }).first().click();
      await expect(page.locator(".pane-preview")).toContainText("Line 1: Harbor E2E Alpha");

      const localPane = page.locator(`.terminal-pane-wrap[data-session-id="${localSessionId}"]`);
      await localPane.getByRole("button", { name: "Restart", exact: true }).click();
      await expect(localRow).not.toHaveAttribute("data-session-state", "stopped");
      await typeInActiveTerminal(page, "echo LOCAL_RESTARTED_OK", localSessionId);
      await waitForTerminalText(page, localSessionId, "LOCAL_RESTARTED_OK");
    } finally {
      await vite.stop();
      await daemon.stop();
      fakeNode.cleanup();
      fixtures.cleanup();
    }
  });
});
