import { expect, test } from "@playwright/test";
import {
  createTempFixtures, ensureProjectRegistered, findFreePort, gotoHarbor,
  launchSessionAndWait, startIsolatedDaemon, startIsolatedVite,
  typeInActiveTerminal, waitForTerminalText,
  type RunningDaemon, type RunningVite,
} from "./helpers/harborEnv";

test("open pane follows a same-ID restart initiated by another client", async ({ page, request }) => {
  const fixtures = createTempFixtures();
  let daemon: RunningDaemon | undefined;
  let vite: RunningVite | undefined;
  try {
    daemon = await startIsolatedDaemon({ port: await findFreePort(), dataDir: fixtures.dataDir });
    const url = daemon.url;
    vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: url });
    await ensureProjectRegistered(url, fixtures.alphaPath, "restart-project");
    await gotoHarbor(page, vite.url);
    await page.locator(".project-card", { hasText: "restart-project" }).click();
    const id = await launchSessionAndWait(page, () =>
      page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
    );
    const pane = page.locator(`.terminal-pane-wrap[data-session-id="${id}"]`);
    const counts = async () => (await request.get(`${url}/api/runtime/status`)).json();
    const expectCount = async (live: number) => {
      await expect.poll(counts).toMatchObject({ total_session_count: 1, live_session_count: live });
    };

    // The expected markers are not present in the input; seeing the command echo is not enough.
    await typeInActiveTerminal(page, "printf 'before-%s\\n' restart", id);
    await waitForTerminalText(page, id, "before-restart");
    expect((await request.post(`${url}/api/sessions/${id}/stop`)).ok()).toBeTruthy();
    await expect(pane).toHaveAttribute("data-session-state", "stopped");
    await expectCount(0);
    const restarted = await request.post(`${url}/api/sessions/${id}/restart`);
    expect(restarted.ok()).toBeTruthy();
    expect((await restarted.json()).id).toBe(id);
    await expect(pane).not.toHaveAttribute("data-session-state", "stopped");
    await expectCount(1);
    await typeInActiveTerminal(page, "printf 'after-%s\\n' restart", id);
    await waitForTerminalText(page, id, "after-restart");
    await waitForTerminalText(page, id, "before-restart");

    await typeInActiveTerminal(page, "exit", id);
    await expect(pane).toHaveAttribute("data-session-state", "exited");
    await expectCount(0);
  } finally {
    await vite?.stop();
    await daemon?.stop();
    fixtures.cleanup();
  }
});
