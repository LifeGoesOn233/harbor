import { expect, test } from "@playwright/test";
import path from "node:path";
import {
  createTempFixtures, ensureProjectRegistered, findFreePort, gotoHarbor, launchSessionAndWait,
  startIsolatedDaemon, startIsolatedVite, type RunningDaemon, type RunningVite, type TempFixtures,
} from "./helpers/harborEnv";

let fixtures: TempFixtures;
let daemon: RunningDaemon;
let vite: RunningVite;

test.beforeAll(async () => {
  fixtures = createTempFixtures();
  daemon = await startIsolatedDaemon({ port: await findFreePort(), dataDir: fixtures.dataDir });
  vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: daemon.url, explicitDaemonUrl: true });
  await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
});

test.afterAll(async () => {
  await vite?.stop();
  await daemon?.stop();
  fixtures?.cleanup();
});

for (const mode of ["browser", "owned desktop", "custom desktop profile", "desktop with remote node"] as const) {
  test(`file context actions target the clicked tree row and inactive tab (${mode})`, async ({ page, context }, info) => {
    const nativeCalls: string[][] = [];
    if (mode !== "browser") {
      await page.exposeFunction("recordShellCall", (method: string, file: string) => {
        nativeCalls.push([method, file]);
        return "";
      });
      await page.addInitScript(({ endpoint, custom }) => {
        const record = (window as unknown as Window & { recordShellCall(method: string, file: string): Promise<string> }).recordShellCall;
        Object.assign(window, { __HARBOR_DESKTOP__: {
          runtime: "electron", platform: "linux", daemonUrl: endpoint,
          shell: {
            openPath: (file: string) => record("open", file),
            showItemInFolder: (file: string) => record("show", file),
          },
        } });
        // Even an identical loopback URL is not proof that a custom profile owns these files.
        if (custom) {
          localStorage.setItem("harbor.daemonProfiles.v1", JSON.stringify([{ id: "custom", name: "Other Hub", url: endpoint }]));
          sessionStorage.setItem("harbor.activeDaemonProfileId.v1", "custom");
        }
      }, { endpoint: daemon.url, custom: mode === "custom desktop profile" });
    }
    const remoteRoot = "/srv/remote workspace";
    if (mode === "desktop with remote node") {
      // The isolated daemon supplies the file contents; model a session whose root is on a node.
      await page.route(url => url.pathname === "/api/sessions", async route => {
        const response = await route.fetch();
        const data = await response.json();
        const remote = (session: object) => ({ ...session, root_path: remoteRoot, node: { kind: "remote_daemon", endpoint: "http://node.invalid" } });
        await route.fulfill({ response, json: Array.isArray(data) ? data.map(remote) : remote(data) });
      });
    }
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: vite.url });
    await gotoHarbor(page, vite.url);
    if (mode === "custom desktop profile") await expect(page.getByTestId("daemon-pill-btn")).toContainText("Other Hub");
    const group = page.locator(".project-group", { hasText: "proj-alpha" });
    await group.locator(".project-card").click();
    if (await group.locator(".sidebar-session-row").count()) {
      await group.locator(".sidebar-session-row").first().click();
    } else {
      await launchSessionAndWait(page, () => page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click());
    }

    const rel = "repo-ui/index.ts";
    const abs = mode === "desktop with remote node" ? `${remoteRoot}/${rel}` : path.join(fixtures.alphaPath, rel);
    const row = page.locator(`.tree-row[title="${rel}"]`);
    await page.locator('.tree-row[title="repo-ui"]').click();
    await row.dblclick(); // Pin the target so selecting README leaves it open but inactive.
    const tab = page.locator(".wb-tab-preview", { hasText: "index.ts" });
    const readmeRow = page.locator('.tree-row[title="README.md"]');
    const activeTab = page.locator(".wb-tab-preview.active", { hasText: "README.md" });
    const copyRel = page.getByText(/^copy relative path$/i);
    const copyAbs = page.getByText(/^copy absolute path$/i);
    const show = page.getByText(/^show in file manager$/i);
    const open = page.getByText(/^open with default app$/i);
    for (const target of [row, tab]) {
      const openMenu = async () => {
        await readmeRow.click();
        await expect(activeTab).toBeVisible();
        await target.click({ button: "right" });
        await expect(copyRel).toBeVisible();
        await expect(copyAbs).toBeVisible();
      };
      await openMenu();
      if (mode === "owned desktop") {
        await expect(show).toBeVisible();
        await expect(open).toBeVisible();
        const previous = [...nativeCalls];
        await show.click();
        await expect.poll(() => nativeCalls).toEqual([...previous, ["show", abs]]);
        await openMenu();
        await open.click();
        await expect.poll(() => nativeCalls).toEqual([...previous, ["show", abs], ["open", abs]]);
        await openMenu();
      } else {
        await expect(show).toBeHidden();
        await expect(open).toBeHidden();
      }
      await copyRel.click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(rel);
      await openMenu();
      await copyAbs.click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(abs);
    }
    await readmeRow.click();
    await expect(activeTab).toBeVisible();
    const folder = page.locator('.tree-row[title="repo-ui"]');
    const openFolder = page.getByRole("button", { name: "Open in File Manager", exact: true });
    for (const expanded of [true, false]) {
      if (!expanded) await folder.click();
      await folder.click({ button: "right" });
      await expect(row).toHaveCount(expanded ? 1 : 0);
      await expect(activeTab).toBeVisible();
      const menu = page.locator(".wb-tab-context-menu");
      await expect(menu.locator("button > svg")).toHaveCount(mode === "owned desktop" ? 3 : 2);
      if (mode === "owned desktop") {
        await page.screenshot({ path: info.outputPath(`folder-${expanded ? "expanded" : "collapsed"}.png`) });
        const previous = nativeCalls.length;
        await openFolder.click();
        await expect.poll(() => nativeCalls.slice(previous)).toEqual([["open", path.dirname(abs)]]);
        await folder.click({ button: "right" });
      } else await expect(openFolder).toHaveCount(0);
      await copyAbs.click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(path.dirname(abs));
      await folder.click({ button: "right" });
      await copyRel.click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("repo-ui");
    }
    if (mode === "owned desktop") {
      await readmeRow.click({ button: "right" });
      const menu = page.locator(".wb-tab-context-menu");
      await expect(menu.locator("button > svg")).toHaveCount(4);
      await menu.screenshot({ path: info.outputPath("file-actions.png") });
      await page.keyboard.press("Escape");
    }
    if (mode !== "owned desktop") expect(nativeCalls).toEqual([]);
    await readmeRow.click();
    await tab.click({ button: "right" });
    await page.getByRole("button", { name: /^close tab$/i }).click();
    await expect(tab).toHaveCount(0);
    await expect(activeTab).toBeVisible();
  });
}
