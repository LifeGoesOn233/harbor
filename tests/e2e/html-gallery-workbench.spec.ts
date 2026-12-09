import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { buildGalleryHtml } from "./helpers/gallery";
import {
  createTempFixtures, ensureProjectRegistered, findFreePort, gotoHarbor, launchSessionAndWait,
  startIsolatedDaemon, startIsolatedVite, type RunningDaemon, type RunningVite,
} from "./helpers/harborEnv";

for (const remote of [false, true]) {
  test(`static screenshot gallery renders safely and switches to source (${remote ? "Remote Node" : "local"})`, async ({ page, context }) => {
    const fixtures = createTempFixtures();
    let hub: RunningDaemon | undefined;
    let node: RunningDaemon | undefined;
    let vite: RunningVite | undefined;
    try {
      const nodeAuthToken = "gallery-node-secret";
      hub = await startIsolatedDaemon({
        port: await findFreePort(),
        dataDir: fixtures.dataDir,
        extraEnv: remote ? { HARBOR_NODE_AUTH_TOKEN: nodeAuthToken } : undefined,
      });
      vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: hub.url });
      const project = remote ? fixtures.betaPath : fixtures.alphaPath;
      const gallery = path.join(project, "gallery");
      fs.mkdirSync(path.join(gallery, "styles"), { recursive: true });
      fs.writeFileSync(path.join(gallery, "styles", "screen.css"), `@import url('./cards.css');`);
      fs.writeFileSync(path.join(gallery, "styles", "cards.css"), `@import 'screen.css'; body.gallery .badge { color: rgb(18, 52, 86); background-image: url('../workbench%20shot.png') }`);
      const outside = path.join(fixtures.rootDir, "outside.css");
      fs.writeFileSync(outside, "h1 { visibility: hidden }");
      fs.symlinkSync(outside, path.join(gallery, "escape.css"));
      const probe = "https://gallery-probe.invalid/check";
      const shots = [{ file: "./workbench%20shot.png", title: "Workbench screenshot", notes: "Current session", viewport: "1440×900" }];
      const document = buildGalleryHtml(shots).replace("<body>", '<body class="gallery">').replace(/(<img [^>]+\/>)/, "<picture>$1</picture>").replace("</head>", `
        <style media="print">.grid { display: none }</style>
        <link rel="stylesheet" href="styles/screen.css"><link rel="stylesheet" href="escape.css">
        <link rel="preconnect" href="${probe}"><meta http-equiv="refresh" content="0; url=${probe}">
        <style>@import '${probe}'; .notes { background: image-set('${probe}' 1x) }</style>
        <script>document.documentElement.dataset.executed = 'yes'; parent.postMessage('gallery-script', '*')</script>
        </head>`).replace("</body>", `<img src="${probe}" onerror="document.documentElement.dataset.executed='yes'">
        <iframe src="${probe}"></iframe><a href="${probe}" target="_blank">Project link</a></body>`);
      fs.writeFileSync(path.join(gallery, "index.html"), document);
      if (remote) {
        node = await startIsolatedDaemon({
          port: await findFreePort(),
          dataDir: path.join(fixtures.rootDir, "node-data"),
          extraEnv: { HARBOR_MODE: "node", HARBOR_NODE_AUTH_TOKEN: nodeAuthToken },
        });
      } else {
        await ensureProjectRegistered(hub.url, project, "Gallery fixture");
      }
      const assetResponses: { path: string | null; url: string; status: number }[] = [];
      page.on("response", response => {
        const url = new URL(response.url());
        if (url.pathname.endsWith("/gallery-asset")) {
          assetResponses.push({ path: url.searchParams.get("path"), url: url.href, status: response.status() });
        }
      });
      const requests: string[] = [];
      await context.route("https://gallery-probe.invalid/**", route => { requests.push(route.request().url()); return route.abort(); });
      await gotoHarbor(page, vite.url);
      if (node) {
        await page.locator('button[title="Create Project"]').click();
        await page.locator(".modal .seg-tab", { hasText: "Harbor Node" }).click();
        await page.locator("#project-node-endpoint").fill(node.url);
        await page.locator("#project-path").fill(project);
        await page.locator("#project-name").fill("Gallery fixture");
        await page.locator(".modal").getByRole("button", { name: "Create Project", exact: true }).click();
      } else {
        await page.locator(".project-card", { hasText: "Gallery fixture" }).click();
      }
      await launchSessionAndWait(page, () => page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click());
      await page.screenshot({ path: path.join(gallery, "workbench shot.png") });
      await page.locator('.tree-row[title="gallery"]').click();
      let releaseStyle!: () => void;
      const delayedStyle = new Promise<void>(resolve => { releaseStyle = resolve; });
      await page.route(url => url.pathname.endsWith("/gallery-asset") && url.searchParams.get("path") === "gallery/styles/screen.css", async route => {
        await delayedStyle;
        await route.continue();
      });
      await page.locator('.tree-row[title="gallery/index.html"]').click();
      const frame = page.frameLocator('iframe[title="Static HTML preview"]');
      const title = frame.getByRole("heading", { name: "Harbor UI Visual Gallery" });
      try {
        await expect(title).toBeVisible();
      } finally {
        releaseStyle();
      }
      await expect(frame.locator(".grid")).toHaveCSS("display", "grid");
      await expect(frame.locator(".badge")).toHaveCSS("color", "rgb(18, 52, 86)");
      await expect(frame.locator(".badge")).toHaveCSS("background-image", /data:image\/png/);
      await expect(frame.getByAltText("Workbench screenshot")).toHaveJSProperty("naturalWidth", 1440);
      const images = assetResponses.filter(response => response.path === "gallery/workbench shot.png");
      expect(images).toHaveLength(1);
      expect(assetResponses.find(response => response.path === "gallery/escape.css")?.status).toBe(400);
      await expect(frame.locator("html")).not.toHaveAttribute("data-executed", "yes");
      expect(await title.evaluate(() => { try { return !!window.parent.document; } catch { return false; } })).toBe(false);
      await frame.getByText("Project link").click();
      expect(context.pages()).toHaveLength(1);
      await expect(title).toBeVisible();
      await page.getByRole("button", { name: "Source", exact: true }).click();
      await expect(page.locator(".cm-content")).toContainText("<!doctype html>");
      await page.getByRole("button", { name: "Preview", exact: true }).click();
      await expect(title).toBeVisible();
      await expect(frame.getByAltText("Workbench screenshot")).toHaveJSProperty("naturalWidth", 1440);
      expect(requests).toEqual([]);
      if (node) {
        await node.stop();
        node = undefined;
        expect((await page.request.get(images[0].url)).status()).toBe(502);
      }
    } finally {
      await vite?.stop();
      await hub?.stop();
      await node?.stop();
      fixtures.cleanup();
    }
  });
}
