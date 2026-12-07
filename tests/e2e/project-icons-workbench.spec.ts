import { expect, test } from "@playwright/test";
import { createTempFixtures, ensureProjectRegistered, findFreePort, gotoHarbor, startIsolatedDaemon, startIsolatedVite, type RunningDaemon, type RunningVite } from "./helpers/harborEnv";

test("project icons follow the project across browsers and can return to its initial", async ({ page, browser, request }, info) => {
  const f = createTempFixtures();
  let hub: RunningDaemon | undefined, vite: RunningVite | undefined;
  const other = await browser.newContext();
  try {
    hub = await startIsolatedDaemon({ port: await findFreePort(), dataDir: f.dataDir });
    vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: hub.url });
    await ensureProjectRegistered(hub.url, f.alphaPath, "Harbor");
    await ensureProjectRegistered(hub.url, f.betaPath, "星图");
    const projects = await (await request.get(`${hub.url}/api/projects`)).json();
    const id = projects.find((p: { name: string }) => p.name === "Harbor").id;
    expect((await request.post(`${hub.url}/api/sessions`, { data: { project_id: id, node: { kind: "local" }, root_path: f.alphaPath, preset_id: "shell", title: "Workbench", cols: 80, rows: 24 } })).ok()).toBeTruthy();
    await gotoHarbor(page, vite.url);
    const card = page.locator(`.project-card[data-project-id="${id}"]`);
    const tile = card.locator(".project-icon-tile");
    await expect(tile).toHaveText("H");
    await expect(page.locator(".project-card", { hasText: "星图" }).locator(".project-icon-tile")).toHaveText("星");
    const choose = async () => {
      await card.click({ button: "right" });
      await page.getByRole("button", { name: "Change Icon…" }).click();
    };
    const dialog = page.getByRole("dialog", { name: "Project icon" });
    await choose();
    await dialog.getByRole("button", { name: "panda", exact: true }).click();
    await dialog.screenshot({ path: info.outputPath("project-icon-picker.png") });
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => tile.locator("img").evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(72);
    await page.locator(".project-group", { has: card }).screenshot({ path: info.outputPath("project-with-session.png") });
    const viewer = await other.newPage();
    await gotoHarbor(viewer, vite.url);
    const viewerTile = viewer.locator(`.project-card[data-project-id="${id}"] .project-icon-tile`);
    await expect.poll(() => viewerTile.locator("img").evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(72);
    await choose();
    await dialog.getByLabel("Project image").setInputFiles({ name: "broken.png", mimeType: "image/png", buffer: Buffer.from("not a picture") });
    await expect(dialog.getByRole("alert")).toBeVisible();
    const local = await page.evaluate(() => {
      const canvas = document.createElement("canvas"); canvas.width = 240; canvas.height = 100;
      const ctx = canvas.getContext("2d")!; ctx.fillStyle = "blue"; ctx.fillRect(0, 0, 240, 100); ctx.fillStyle = "red"; ctx.fillRect(70, 0, 100, 100);
      return canvas.toDataURL().split(",")[1];
    });
    await dialog.getByLabel("Project image").setInputFiles({ name: "local.png", mimeType: "image/png", buffer: Buffer.from(local, "base64") });
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => viewerTile.locator("img").evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(96);
    await page.reload();
    await expect.poll(() => tile.locator("img").evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(96);
    const uploaded = await request.get(`${hub.url}/api/projects/${id}/icon`);
    expect(uploaded.headers()["content-type"]).toBe("image/png");
    expect((await uploaded.body()).length).toBeLessThan(65536);
    await choose();
    await dialog.getByRole("button", { name: "Use initial" }).click();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(viewerTile).toHaveText("H");
  } finally { await other.close(); await vite?.stop(); await hub?.stop(); f.cleanup(); }
});
