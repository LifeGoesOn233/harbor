import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { expect, test as base, type Page } from "@playwright/test";
import { startFakeNode } from "./helpers/fakeNode";
import {
  createTempFixtures,
  ensureProjectRegistered,
  findFreePort,
  gotoHarbor,
  launchSessionAndWait,
  repoRoot,
  startIsolatedDaemon,
  startIsolatedVite,
  typeInActiveTerminal,
  waitForTerminalText,
} from "./helpers/harborEnv";

type RemoteWorkbench = {
  fakeNode: Awaited<ReturnType<typeof startFakeNode>>;
  fixtures: ReturnType<typeof createTempFixtures>;
  daemonUrl: string;
  webUrl: string;
};

const test = base.extend<{ remote: RemoteWorkbench }>({
  remote: async ({}, use) => {
    const fixtures = createTempFixtures();
    let fakeNode: RemoteWorkbench["fakeNode"] | undefined;
    let daemon: Awaited<ReturnType<typeof startIsolatedDaemon>> | undefined;
    let vite: Awaited<ReturnType<typeof startIsolatedVite>> | undefined;
    try {
      fakeNode = await startFakeNode();
      daemon = await startIsolatedDaemon({
        port: await findFreePort(),
        dataDir: fixtures.dataDir,
        extraEnv: { HARBOR_NODE_AUTH_TOKEN: fakeNode.authToken },
      });
      vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: daemon.url });
      await use({ fakeNode, fixtures, daemonUrl: daemon.url, webUrl: vite.url });
    } finally {
      await vite?.stop();
      await daemon?.stop();
      fakeNode?.cleanup();
      fixtures.cleanup();
    }
  },
});

async function openRemoteProject(page: Page, { fakeNode, webUrl }: RemoteWorkbench) {
  await gotoHarbor(page, webUrl);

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

  return launchSessionAndWait(page, () =>
    page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
  );
}

test.describe("Harbor Docker remote-node workbench", () => {
  test("enforces Bearer token auth on /node/* and /node/ws while keeping health public", async ({
    remote,
  }) => {
    const { endpoint, authToken } = remote.fakeNode;

    const healthRes = await fetch(`${endpoint}/node/health`);
    expect(healthRes.status).toBe(200);
    expect((await healthRes.json()) as { mode: string; protocol_version: number }).toMatchObject({
      mode: "node",
      protocol_version: 4,
    });

    const unauthSessions = await fetch(`${endpoint}/node/sessions`);
    expect(unauthSessions.status).toBe(401);
    expect((await unauthSessions.json()) as { code: string }).toMatchObject({
      code: "unauthorized",
    });

    const wrongTokenRes = await fetch(`${endpoint}/node/sessions`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(wrongTokenRes.status).toBe(401);

    const validRes = await fetch(`${endpoint}/node/sessions`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    expect(validRes.status).toBe(200);

    // Unauthenticated WebSocket upgrade must be rejected with HTTP 401.
    const wsUrl = endpoint.replace(/^http:/, "ws:") + "/node/ws";
    const wsRejectStatus = await new Promise<number>((resolve, reject) => {
      import("node:http").then(({ default: http }) => {
        const u = new URL(endpoint);
        const req = http.request({
          hostname: u.hostname,
          port: Number(u.port),
          path: "/node/ws",
          method: "GET",
          headers: {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": Buffer.from("harbor-test-key-0").toString("base64"),
          },
        });
        req.on("response", (res) => {
          resolve(res.statusCode ?? 0);
          req.destroy();
        });
        req.on("error", (err) => {
          reject(err);
        });
        req.end();
      });
    });
    expect(wsRejectStatus, `Expected 401 rejecting WS ${wsUrl}`).toBe(401);
  });

  test("standalone MP4 decodes, plays, pauses and seeks on a remote node", async ({ page, remote }) => {
    // A private MP4 sample-entry type (hbrX) marks the MPEG-2 negative fixture,
    // so its rejection does not depend on the browser's optional decoders.
    for (const name of ["clip.mp4", "unsupported-codec.mp4"]) {
      execFileSync("docker", [
        "cp",
        path.join(repoRoot, "tests/e2e/fixtures", name),
        `${remote.fakeNode.containerName}:${remote.fakeNode.remotePath}/${name}`,
      ]);
    }
    const sid = await openRemoteProject(page, remote);
    await page.locator(".tree-row", { hasText: "clip.mp4" }).click();
    const stage = page.getByTestId("video-preview-stage");
    const video = stage.locator("video");
    const rawUrl = await video.evaluate((el: HTMLVideoElement) => el.src);
    expect(new URL(rawUrl).pathname).toBe(`/api/sessions/${sid}/fs/raw`);
    const range = await page.request.get(rawUrl, { headers: { Range: "bytes=4-7" } });
    expect(range.status()).toBe(206);
    const clipSize = statSync(path.join(repoRoot, "tests/e2e/fixtures/clip.mp4")).size;
    expect(range.headers()["content-range"]).toBe(`bytes 4-7/${clipSize}`);
    expect(range.headers()["content-type"]).toBe("video/mp4");
    expect((await range.body()).toString()).toBe("ftyp");

    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => {
      if (el.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !el.paused) return false;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(el, 0, 0, 1, 1);
      return el.videoWidth === 96 && el.videoHeight === 64 &&
        ctx.getImageData(0, 0, 1, 1).data.slice(0, 3).some(channel => channel > 0);
    })).toBe(true);
    await video.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true;
      await el.play();
    });
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused && el.currentTime > 0)).toBe(true);
    await video.evaluate((el: HTMLVideoElement) => {
      el.pause();
      el.currentTime = 1;
    });
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) =>
      el.paused && !el.seeking && el.currentTime === 1 && el.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA,
    )).toBe(true);

    // A failed HTTP request can also raise MEDIA_ERR_SRC_NOT_SUPPORTED. Verify the browser
    // actually received the MPEG-2 fixture before accepting the codec message.
    const unsupportedResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === new URL(rawUrl).pathname && url.searchParams.get("path") === "unsupported-codec.mp4";
    });
    await page.locator(".tree-row", { hasText: "unsupported-codec.mp4" }).click();
    expect((await unsupportedResponse).ok()).toBe(true);
    await expect(stage.getByRole("status")).toContainText("unsupported codec");
  });

  test("pure-remote project, mixed local+node sessions, split focus -> Explorer & remote hook", async ({
    page, remote,
  }) => {
    const { fakeNode, fixtures, daemonUrl, webUrl } = remote;
    await openRemoteProject(page, remote);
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
    await ensureProjectRegistered(daemonUrl, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, webUrl);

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
      extraEnv: { HARBOR_NODE_AUTH_TOKEN: fakeNode.authToken },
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

      const remoteRow = page.locator(`.sidebar-session-row[data-session-id="${remoteSessionId}"]`);
      const snapshots = async () => (await (await page.request.get(`${daemon.url}/api/sessions`)).json()) as Array<{
        id: string; facts?: { generation: string; last_turn_outcome?: { id: string } };
      }>;
      const originalLocal = (await snapshots()).find(s => s.id === localSessionId)?.facts?.generation;
      expect(originalLocal).toBeTruthy();
      await typeInActiveTerminal(page, "printf '\\033]7501;state=done:app=codex\\007'", remoteSessionId);
      await expect(remoteRow).toHaveAttribute("data-session-status", "done");
      const before = (await snapshots()).find(s => s.id === remoteSessionId)?.facts;
      expect(before?.last_turn_outcome?.id).toBeTruthy();

      // Stop Hub ONLY while remote Docker node keeps running.
      await daemon.stop();
      await expect(remoteRow).toHaveAttribute("data-session-status", "offline");

      // Restart Hub on the exact same port & SQLite dataDir
      daemon = await startIsolatedDaemon({
        port: daemonPort,
        dataDir: fixtures.dataDir,
        extraEnv: { HARBOR_NODE_AUTH_TOKEN: fakeNode.authToken },
      });

      await gotoHarbor(page, vite.url);

      // Remote-node session survived with identical generation, result and scrollback.
      await expect(remoteRow).toHaveAttribute("data-session-status", "done");
      const restored = (await snapshots()).find(s => s.id === remoteSessionId)?.facts;
      expect(restored?.generation).toBe(before?.generation);
      expect(restored?.last_turn_outcome?.id).toBe(before?.last_turn_outcome?.id);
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
      const restarted = (await snapshots()).find(s => s.id === localSessionId)?.facts?.generation;
      expect(restarted).toBeTruthy();
      expect(restarted).not.toBe(originalLocal);
    } finally {
      await vite.stop();
      await daemon.stop();
      fakeNode.cleanup();
      fixtures.cleanup();
    }
  });
});
