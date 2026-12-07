import { expect, test } from "@playwright/test";
import { cpSync } from "node:fs";
import { createTempFixtures, ensureProjectRegistered, findFreePort, gotoHarbor,
  startIsolatedDaemon, startIsolatedVite, typeInActiveTerminal, waitForTerminalText,
  type RunningDaemon, type RunningVite } from "./helpers/harborEnv";

test("Project folds are Hub-local and only explicitly opened session tabs return", async ({ page, request }) => {
  const a = createTempFixtures(), b = createTempFixtures();
  let hubA: RunningDaemon | undefined, hubB: RunningDaemon | undefined, vite: RunningVite | undefined;
  try {
    const start = async (dataDir: string) => startIsolatedDaemon({ port: await findFreePort(), dataDir });
    hubA = await start(a.dataDir);
    await ensureProjectRegistered(hubA.url, a.alphaPath, "alpha");
    await ensureProjectRegistered(hubA.url, a.betaPath, "beta");
    const projects = await (await request.get(`${hubA.url}/api/projects`)).json();
    const projectId = (name: string) => projects.find((p: { name: string }) => p.name === name).id as string;
    expect((await request.post(`${hubA.url}/api/projects/reorder`, {
      data: { project_ids: [projectId("alpha"), projectId("beta")] },
    })).ok()).toBeTruthy();
    const shell = async (hub: RunningDaemon, name: string) => {
      const res = await request.post(`${hub.url}/api/sessions`, { data: {
        project_id: projectId(name), node: { kind: "local" }, root_path: name === "alpha" ? a.alphaPath : a.betaPath,
        preset_id: "shell", cols: 80, rows: 24,
      } });
      expect(res.ok(), await res.text()).toBeTruthy();
      return (await res.json()).id as string;
    };
    const one = await shell(hubA, "alpha");
    // Clone a stopped database so both Hub IDs and tab reconciliation are tested
    // against identical Project and Session IDs in independent daemons.
    await hubA.stop();
    cpSync(a.dataDir, b.dataDir, { recursive: true });
    hubA = await start(a.dataDir);
    hubB = await start(b.dataDir);
    const two = await shell(hubA, "alpha"), other = await shell(hubA, "beta");
    vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: hubA.url });
    await gotoHarbor(page, vite.url);
    const tab = (id: string) => page.locator(`.wb-pane-tabs [data-session-id="${id}"]`);
    const tabs = page.locator(".wb-pane-tabs [data-session-id]");
    const row = (id: string) => page.locator(`.sidebar-session-row[data-session-id="${id}"]`);
    const alpha = page.locator(`.project-card[data-project-id="${projectId("alpha")}"]`);
    await expect(row(one)).toBeVisible();
    await expect(tabs).toHaveCount(0);
    await row(one).dblclick();
    await expect(tab(one)).toHaveAttribute("data-tab-preview", "false");
    await expect(tabs).toHaveCount(1);
    await row(two).click();
    await typeInActiveTerminal(page, "export HARBOR_VIEW_MARKER=survived", two);
    await tab(two).click({ button: "middle" });
    await row(other).click();
    await row(one).click();
    await expect(tab(one)).toBeVisible();
    await expect(tabs).toHaveCount(1);
    const secondPage = await page.context().newPage();
    await gotoHarbor(secondPage, vite.url);
    await alpha.click();
    await expect(row(one)).toHaveCount(0);
    await secondPage.locator(`.project-card[data-project-id="${projectId("beta")}"]`).click();
    await expect(row(other)).toHaveCount(0);
    await secondPage.close();
    await page.reload();
    await expect(tab(one)).toBeVisible();
    await expect(tabs).toHaveCount(1);
    await expect(row(one)).toHaveCount(0);
    const extra = await shell(hubA, "alpha");
    await expect(page.locator(".seg-tab", { hasText: "States (4)" })).toBeVisible();
    await expect(row(extra)).toHaveCount(0);

    await page.getByTestId("daemon-pill-btn").click();
    await page.getByPlaceholder("Label (e.g. Lab GPU Hub)").fill("Hub B");
    await page.getByPlaceholder("http://10.0.0.5:4747").fill(hubB.url);
    await page.getByRole("button", { name: "Add & Switch" }).click();
    await expect(row(one)).toBeVisible();
    await expect(tabs).toHaveCount(0);
    await page.getByTestId("daemon-pill-btn").click();
    await page.getByRole("button", { name: /Default Hub/ }).click();
    await expect(tab(one)).toBeVisible();
    await expect(row(two)).toHaveCount(0);
    await alpha.click();
    await row(two).click();
    await expect(tabs).toHaveCount(2);
    await typeInActiveTerminal(page, "printf 'marker:%s\\n' \"$HARBOR_VIEW_MARKER\"", two);
    await waitForTerminalText(page, two, "marker:survived");

    await tab(two).click({ button: "middle" });
    await tab(one).click({ button: "middle" });
    await expect(tabs).toHaveCount(0);
    await page.reload();
    await expect(row(two)).toBeVisible();
    await expect(tabs).toHaveCount(0);
    await row(two).click();
    await expect(tab(two)).toBeVisible();
    await expect(tabs).toHaveCount(1);
  } finally {
    await vite?.stop(); await hubB?.stop(); await hubA?.stop();
    a.cleanup(); b.cleanup();
  }
});
