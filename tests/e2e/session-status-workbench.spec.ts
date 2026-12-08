import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { createTempFixtures, ensureProjectRegistered, findFreePort, gotoHarbor, startIsolatedDaemon, startIsolatedVite, type RunningDaemon, type RunningVite } from "./helpers/harborEnv";

test("native turn signals reach both clients; idle preserves each client's unread result", async ({ page, browser, request }, info) => {
  const fixtures = createTempFixtures();
  const observer = await browser.newContext();
  let hub: RunningDaemon | undefined;
  let vite: RunningVite | undefined;
  try {
    hub = await startIsolatedDaemon({ port: await findFreePort(), dataDir: fixtures.dataDir });
    vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: hub.url });
    await ensureProjectRegistered(hub.url, fixtures.alphaPath, "Signals");
    const [project] = await (await request.get(`${hub.url}/api/projects`)).json();
    // Gates let the test hold a real PTY frame on screen without depending on rendering speed.
    const frames = ["blocked:kind=auth", "blocked:kind=question", "working", "done", "idle"];
    const script = frames.map((state, index) =>
      `while [ ! -f step-${index} ]; do sleep .05; done\nprintf '\\033]7501;state=${state}:app=antigravity\\007'`,
    ).join("\n") + "\nwhile [ ! -f exit ]; do sleep .05; done\nexit 7";
    const response = await request.post(`${hub.url}/api/sessions`, { data: {
      project_id: project.id, node: { kind: "local" }, root_path: fixtures.alphaPath,
      command: "/bin/sh", args: ["-c", script], title: "Native events",
    } });
    expect(response.ok()).toBe(true);
    const { id } = await response.json();
    const viewer = await observer.newPage();
    await gotoHarbor(page, vite.url);
    await gotoHarbor(viewer, vite.url);
    const selector = `.sidebar-session-row[data-session-id="${id}"]`;
    const row = page.locator(selector);
    const otherRow = viewer.locator(selector);
    const step = (index: number) => writeFileSync(path.join(fixtures.alphaPath, `step-${index}`), "");
    step(0);
    await expect(row.locator(".state-pill")).toHaveText("Blocked");
    await page.getByRole("button", { name: "Collapse Signals", exact: true }).click();
    await expect(page.locator('.project-state-summary [title="1 needing attention"]')).toBeVisible();
    await page.getByRole("button", { name: "Expand Signals", exact: true }).click();
    step(1);
    await expect(row.locator(".state-pill")).toHaveText("Needs input");
    await expect(otherRow.locator(".state-pill")).toHaveText("Needs input");
    await row.screenshot({ path: info.outputPath("needs-input.png") });
    await viewer.setViewportSize({ width: 1024, height: 640 });
    await viewer.addStyleTag({ content: "html { filter: grayscale(1); }" });
    await viewer.getByRole("tab", { name: /^States/ }).click();
    const attention = viewer.locator('[data-state-group="needs_input"]');
    await expect(attention.getByRole("img", { name: "Needs input" })).toBeVisible();
    await expect(attention.locator(".state-pill")).toBeInViewport();
    await attention.screenshot({ path: info.outputPath("needs-input-grayscale.png") });
    await viewer.keyboard.press("Control+Shift+K");
    const palette = viewer.locator(".cmd-palette");
    await palette.locator("input").fill("Native events");
    await expect(palette.getByRole("img", { name: "Needs input" })).toBeVisible();
    await expect(palette.locator(".cmd-item-hint")).toContainText("Needs input");
    await viewer.keyboard.press("Escape");
    step(2);
    await expect(row.locator(".spin-icon")).toBeVisible();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(row.locator(".spin-icon")).toHaveCSS("animation-name", "none");
    step(3);
    await expect(row.locator(".state-pill")).toHaveText("Done");
    step(4);
    await expect.poll(async () => {
      const rows = await (await request.get(`${hub!.url}/api/sessions`)).json();
      return rows.find((s: { id: string }) => s.id === id)?.facts?.turn;
    }).toBe("idle");
    await expect(otherRow.locator(".state-pill")).toHaveText("Done");
    await page.bringToFront();
    await row.click();
    await expect(row.locator(".state-pill")).toHaveText("Idle");
    await expect(otherRow.locator(".state-pill")).toHaveText("Done");
    await page.reload();
    await expect(row.locator(".state-pill")).toHaveText("Idle");
    writeFileSync(path.join(fixtures.alphaPath, "exit"), "");
    await expect(row.locator(".state-pill")).toHaveText("Exit 7");
    await expect(otherRow.locator(".state-pill")).toHaveText("Exit 7");
  } finally {
    await observer.close();
    await vite?.stop();
    await hub?.stop();
    fixtures.cleanup();
  }
});
