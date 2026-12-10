import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  assertNoHorizontalOverflow,
  createTempFixtures,
  ensureProjectRegistered,
  findFreePort,
  gotoHarbor,
  launchSessionAndWait,
  readTerminalBuffer,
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

async function focusProject(page: import("@playwright/test").Page, projectName: string) {
  const group = page.locator(".project-group", { hasText: projectName });
  const existingRow = group.locator(".sidebar-session-row").first();
  if (await existingRow.isVisible().catch(() => false)) {
    await existingRow.click();
  } else {
    await group.locator(".project-card").click();
  }
}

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

    // Toggle preview via Command Palette (bare Ctrl+E passes through to terminal on Linux)
    await togglePreviewViaPalette(page);
    await expect(preview).toBeHidden();
    await togglePreviewViaPalette(page);
    await expect(preview).toBeVisible();
    await assertNoHorizontalOverflow(page);
  });

  test("lazily renders Mermaid sequences as inert images and preserves fallback and source", async ({ page }) => {
    const fence = (text: string) => `\`\`\`mermaid\n${text}\n\`\`\``;
    const invalid = "sequenceDiagram\nnot a valid message";
    const unsupported = "flowchart TD\nA --> B";
    const directive = 'sequenceDiagram\n%%{init: {"securityLevel":"loose"}}%%\nA->>B: disabled';
    const probe = "https://diagram-resource.invalid/image.png";
    const valid = `sequenceDiagram\nClient->>Server: Request\nNote over Client: <img src="${probe}">\nServer-->>Client: Response`;
    const externalRequests: string[] = [];
    await page.route(`${probe}*`, route => {
      externalRequests.push(route.request().url());
      return route.abort();
    });
    const source = [invalid, valid, unsupported, directive].map(fence).join("\n\n");
    fs.writeFileSync(path.join(fixtures.alphaPath, "sequences.md"), source);
    const rendererRequests: string[] = [];
    page.on("request", request => {
      if (/sequencePreview|mermaid\.tiny/.test(request.url())) rendererRequests.push(request.url());
    });
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    if (!(await page.locator(".terminal-pane-wrap:visible").count())) {
      await launchSessionAndWait(page, () => page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click());
    }
    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    const preview = page.locator(".pane-preview");
    await expect(preview.locator(".markdown-preview")).toBeVisible();
    expect(rendererRequests).toEqual([]);
    await page.locator(".tree-row", { hasText: "sequences.md" }).click();
    const image = preview.getByRole("img", { name: "Mermaid sequence diagram" });
    await expect(image).toBeVisible();
    expect(rendererRequests.length).toBeGreaterThan(0);
    const diagram = await image.evaluate((img: HTMLImageElement) => {
      const svg = new DOMParser().parseFromString(decodeURIComponent(img.src.split(",").slice(1).join(",")), "image/svg+xml");
      return { width: img.naturalWidth, labels: Array.from(svg.querySelectorAll("text"), el => el.textContent), messages: svg.querySelectorAll(".messageLine0, .messageLine1").length };
    });
    expect(diagram.width).toBeGreaterThan(0);
    expect(diagram.labels).toEqual(expect.arrayContaining(["Client", "Server", "Request", "Response"]));
    expect(diagram.messages).toBe(2);
    expect(externalRequests).toEqual([]);
    await expect(preview.locator(".markdown-preview svg, .markdown-preview iframe")).toHaveCount(0);
    await expect(preview.locator("pre code")).toHaveText([invalid, unsupported, directive]);
    await preview.getByRole("button", { name: "Source", exact: true }).click();
    expect((await preview.locator(".cm-line").allTextContents()).join("\n")).toBe(source);
    await preview.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(image).toBeVisible();
  });

  test("context menu action icons align across project, session and terminal", async ({ page }, info) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    if (!(await page.locator(".terminal-pane-wrap:visible").count())) {
      await launchSessionAndWait(page, () => page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click());
    }
    const group = page.locator(".project-group", { hasText: "proj-alpha" });
    const menu = page.getByRole("menu");
    for (const [trigger, name] of [
      [group.locator(".project-card"), "project"],
      [group.locator(".sidebar-session-row").first(), "session"],
      [page.locator(".xterm-host:visible").first(), "terminal"],
    ] as const) {
      await trigger.click({ button: "right" });
      await expect(menu).toBeVisible();
      const buttons = menu.getByRole("button");
      const icons = buttons.locator(':scope > svg:first-child[aria-hidden="true"]');
      await expect(icons).toHaveCount(await buttons.count());
      const positions = await icons.evaluateAll(elements => elements.map(element => {
        const icon = element.getBoundingClientRect();
        const row = element.parentElement!.getBoundingClientRect();
        return { left: icon.left, centerOffset: (icon.top + icon.bottom - row.top - row.bottom) / 2 };
      }));
      for (const position of positions) {
        expect(position.left).toBeCloseTo(positions[0].left, 1);
        expect(Math.abs(position.centerOffset)).toBeLessThan(1);
      }
      if (name === "terminal") {
        await expect(menu.getByRole("button", { name: /^Copy/ })).toBeDisabled();
        await expect(menu.getByRole("button", { name: /^Split Right/ }).locator("svg.lucide-columns-2")).toBeVisible();
        await expect(menu.getByRole("button", { name: /^Split Down/ }).locator("svg.lucide-rows-2")).toBeVisible();
        const edges = await menu.locator(".kbd").evaluateAll(keys => keys.map(key => key.getBoundingClientRect().right));
        expect(edges).toHaveLength(3);
        expect(Math.max(...edges) - Math.min(...edges)).toBeLessThan(1);
      } else {
        await expect(menu.getByRole("button", { name: /^Delete/ })).toHaveClass(/danger/);
      }
      await menu.screenshot({ path: info.outputPath(`${name}-menu.png`) });
      if (name === "terminal") {
        await menu.getByRole("button", { name: /^Find in Terminal/ }).click();
        await expect(page.getByPlaceholder("Find in terminal…")).toBeVisible();
      } else {
        await page.keyboard.press("Escape");
      }
      await expect(menu).toBeHidden();
    }

    const created = await page.request.post(`${daemon.url}/api/sessions`, { data: {
      project_id: await group.locator(".project-card").getAttribute("data-project-id"),
      node: { kind: "local" }, root_path: fixtures.alphaPath, preset_id: "shell", title: "Inactive target", cols: 80, rows: 24,
    } });
    expect(created.ok()).toBeTruthy();
    const { id } = await created.json();
    try {
      const inactive = group.locator(`.sidebar-session-row[data-session-id="${id}"]`);
      await inactive.click({ button: "right" });
      await menu.getByRole("button", { name: "Rename Session" }).click();
      await expect(inactive.getByRole("textbox")).toHaveValue("Inactive target");
      await expect(inactive).not.toHaveClass(/\bactive\b/);
    } finally {
      await page.request.delete(`${daemon.url}/api/sessions/${id}`);
    }
  });

  test("workbench font family and size preview, persist and reset independently of terminal, code and zoom", async ({ page }, info) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    if (!(await page.locator(".terminal-pane-wrap:visible").count())) {
      await launchSessionAndWait(page, () => page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click());
    }
    const family = page.getByLabel("Workbench Font Family", { exact: true });
    const settings = page.getByRole("button", { name: "Appearance, Font and Shortcuts Settings" });
    const ui = page.locator("#settings-ui-font-size");
    const term = page.locator(".terminal-pane-wrap:visible .xterm-rows").first();
    const tab = page.locator(".tab-btn.active:visible").first();
    const sidebar = page.locator(".project-title").first();
    const done = page.getByRole("button", { name: "Done", exact: true });
    await settings.click();
    await expect(ui).toHaveValue("13");
    await page.getByRole("button", { name: "DOM", exact: true }).click();
    const codeFamily = '"Harbor Test Mono", monospace';
    const defaultFamily = await tab.evaluate(node => getComputedStyle(node).fontFamily);
    await page.locator("#settings-font-family").fill(codeFamily);
    await expect(tab).toHaveCSS("font-family", defaultFamily);
    await family.fill("Georgia, serif");
    await expect(sidebar).toHaveCSS("font-family", "Georgia, serif");
    await expect(tab).toHaveCSS("font-family", "Georgia, serif");
    await expect(page.locator(".statusbar")).toHaveCSS("font-family", "Georgia, serif");
    await expect(term).toHaveCSS("font-family", codeFamily);
    await page.locator("#settings-font-size").press("ArrowRight");
    await page.getByTitle("Zoom In", { exact: true }).click();
    await expect(term).toHaveCSS("font-size", "15px");
    await expect(page.locator("html")).toHaveCSS("zoom", "1.1");
    const fontSize = (el: typeof tab) => el.evaluate(node => parseFloat(getComputedStyle(node).fontSize));
    const initialTab = await fontSize(tab);
    const initialSidebar = await fontSize(sidebar);
    await ui.press("End");
    await expect(ui).toHaveValue("18");
    expect(await fontSize(tab)).toBeCloseTo(initialTab * 18 / 13, 2);
    expect(await fontSize(sidebar)).toBeCloseTo(initialSidebar * 18 / 13, 2);
    await expect(term).toHaveCSS("font-size", "15px");
    await expect(page.locator("html")).toHaveCSS("zoom", "1.1");
    await done.click();
    await page.locator(".xterm-host:visible").first().evaluate(el => el.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: innerWidth - 2, clientY: innerHeight - 2, button: 2,
    })));
    const terminalMenu = page.getByRole("menu", { name: "Terminal Context Menu" });
    await expect(terminalMenu.getByText("Export Session Log", { exact: false })).toBeInViewport({ ratio: 1 });
    expect(await terminalMenu.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(terminalMenu).toBeHidden();
    await tab.click({ button: "right" });
    const menu = page.getByRole("button", { name: "Close Other Tabs", exact: true });
    await expect(menu).toBeVisible();
    await expect(menu).toHaveCSS("font-family", "Georgia, serif");
    const largeMenu = await fontSize(menu);
    await page.screenshot({ path: info.outputPath("workbench-font-size.png") });
    const sessionId = await tab.getAttribute("data-session-id");
    await page.keyboard.press("Escape");
    await page.locator(".tree-row", { hasText: ".harbor.toml" }).first().click();
    await expect(page.locator(".pane-preview .cm-content")).toHaveCSS("font-family", codeFamily);
    await page.reload();
    await page.locator(".seg-tab", { hasText: /^States/ }).click();
    await page.locator(`.sidebar-session-row[data-session-id="${sessionId}"]`).click();
    await page.locator(".seg-tab", { hasText: /^Projects$/ }).click();
    await settings.click();
    await expect(ui).toHaveValue("18");
    expect(await fontSize(sidebar)).toBeCloseTo(initialSidebar * 18 / 13, 2);
    await expect(family).toHaveValue("Georgia, serif");
    await expect(tab).toHaveCSS("font-family", "Georgia, serif");
    await page.getByRole("button", { name: "Reset Workbench Font Family" }).click();
    await expect(tab).toHaveCSS("font-family", defaultFamily);
    await expect(sidebar).toHaveCSS("font-family", defaultFamily);
    await expect(term).toHaveCSS("font-family", codeFamily);
    await expect(ui).toHaveValue("18");
    await page.getByRole("button", { name: "Reset Workbench Font Size" }).click();
    await expect(ui).toHaveValue("13");
    expect(await fontSize(tab)).toBeCloseTo(initialTab, 2);
    expect(await fontSize(sidebar)).toBeCloseTo(initialSidebar, 2);
    await expect(term).toHaveCSS("font-size", "15px");
    await expect(page.locator("html")).toHaveCSS("zoom", "1.1");
    await done.click();
    await tab.click({ button: "right" });
    expect(await fontSize(menu)).toBeCloseTo(largeMenu * 13 / 18, 2);
  });

  test("solid focus indicators follow the selected split pane", async ({ page }, info) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    if (!(await page.locator(".terminal-pane-wrap:visible").count())) {
      await launchSessionAndWait(page, () => page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click());
    }
    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    for (const [name, selector] of [["preview", ".pane-preview"], ["terminal", ":not(.pane-preview)"]] as const) {
      const pane = page.locator(`.wb-pane-split${selector}`);
      await pane.locator(".tab-btn.active").click();
      await expect(pane).toHaveClass(/focused/);
      const bars = await page.evaluate(() => [
        [".wb-pane.focused > .wb-pane-header", "::before"],
        [".wb-pane.focused .tab-btn.active", "::after"],
        [".sidebar-session-row.active", "::before"],
      ].map(([selector, pseudo]) => {
        const style = getComputedStyle(document.querySelector(selector)!, pseudo);
        return [style.backgroundColor, style.backgroundImage, style.opacity];
      }));
      expect(bars[0][0]).not.toBe("rgba(0, 0, 0, 0)");
      for (const bar of bars) expect(bar).toEqual([bars[0][0], "none", "1"]);
      expect(await page.locator(".wb-pane-split:not(.focused) > .wb-pane-header").evaluate(el => getComputedStyle(el, "::before").content)).toBe("none");
      const screenshot = info.outputPath(`${name}-focused.png`);
      await page.screenshot({ path: screenshot });
      await info.attach(`${name}-focused`, { path: screenshot, contentType: "image/png" });
    }
  });

  test("tab context menu anchors to a split preview and stays inside the viewport", async ({ page }, info) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    if (!(await page.locator(".terminal-pane-wrap:visible").count())) {
      await launchSessionAndWait(page, () => page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click());
    }
    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    const tab = page.locator(".pane-preview .wb-tab-preview", { hasText: "README.md" });
    const menu = page.getByRole("button", { name: "Close Other Tabs", exact: true }).locator("..");
    const tabBox = (await tab.boundingBox())!;
    const point = { x: Math.floor(tabBox.x + 12), y: Math.floor(tabBox.y + tabBox.height / 2) };
    await page.mouse.click(point.x, point.y, { button: "right" });
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    expect(Math.abs(box.x - point.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(box.y - point.y)).toBeLessThanOrEqual(2);
    const screenshot = info.outputPath("split-tab-menu.png");
    await page.screenshot({ path: screenshot });
    await info.attach("split-tab-menu", { path: screenshot, contentType: "image/png" });
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    // Exercise the same handler at a viewport corner independently of tab-strip placement.
    await page.evaluate(() => { document.documentElement.style.zoom = "1.25"; });
    const viewport = page.viewportSize()!;
    await tab.evaluate((el, { width, height }) => el.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: width - 2, clientY: height - 2, button: 2,
    })), viewport);
    const edge = (await menu.boundingBox())!;
    expect(edge.x).toBeGreaterThan(0);
    expect(edge.y).toBeGreaterThan(0);
    expect(edge.x + edge.width).toBeLessThanOrEqual(viewport.width);
    expect(edge.y + edge.height).toBeLessThanOrEqual(viewport.height);
    expect(viewport.width - (edge.x + edge.width)).toBeLessThan(10);
    expect(viewport.height - (edge.y + edge.height)).toBeLessThan(10);
    await menu.getByRole("button", { name: "Keep Open" }).click();
    await expect(tab).toHaveAttribute("data-tab-preview", "false");
    await expect(menu).toBeHidden();
  });

  test("preserves terminal keep-alive across project switches, split view, and Preview To TUI paste", async ({
    page,
  }) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await ensureProjectRegistered(daemon.url, fixtures.betaPath, "proj-beta");
    await gotoHarbor(page, vite.url);

    await focusProject(page, "proj-alpha");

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

    // README.md single-click opens as VS Code-style ephemeral italic preview; Preview toolbar actions live in .wb-pane-header (no redundant .preview-toolbar)
    await page.locator(".seg-tabs button", { hasText: /^Files$/ }).click();
    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    const preview = page.locator(".pane-preview");
    await expect(preview.locator(".markdown-preview")).toContainText("Line 1: Harbor E2E Alpha");
    await expect(preview.locator(".preview-toolbar")).toHaveCount(0);
    await expect(preview.locator(".wb-pane-header").getByRole("button", { name: "To TUI" })).toBeVisible();

    const readmeTabBtn = preview.locator(".wb-pane-tabs .wb-tab-preview", { hasText: "README.md" });
    await expect(readmeTabBtn).toHaveAttribute("data-tab-preview", "true");

    // Single-clicking .harbor.toml replaces the ephemeral preview tab in-place
    await page.locator(".tree-row", { hasText: ".harbor.toml" }).first().click();
    await expect(preview.locator(".wb-tab-preview")).toHaveCount(1);
    const tomlTabBtn = preview.locator(".wb-pane-tabs .wb-tab-preview", { hasText: ".harbor.toml" });
    await expect(tomlTabBtn).toHaveAttribute("data-tab-preview", "true");

    // Double-clicking README.md in Explorer pins it as permanent (non-preview), so single-clicking .harbor.toml opens beside it
    await page.locator(".tree-row", { hasText: "README.md" }).first().dblclick();
    await expect(readmeTabBtn).toHaveAttribute("data-tab-preview", "false");
    await page.locator(".tree-row", { hasText: ".harbor.toml" }).first().click();
    await expect(preview.locator(".wb-tab-preview")).toHaveCount(2);
    await expect(readmeTabBtn).toHaveAttribute("data-tab-preview", "false");
    await expect(tomlTabBtn).toHaveAttribute("data-tab-preview", "true");

    // Double-clicking the preview tab header promotes it to permanent, then close .harbor.toml so README.md is focused
    await tomlTabBtn.dblclick();
    await expect(tomlTabBtn).toHaveAttribute("data-tab-preview", "false");
    await tomlTabBtn.locator(".tab-close-btn").click();
    await expect(preview.locator(".wb-tab-preview")).toHaveCount(1);

    await preview.getByRole("button", { name: "Source", exact: true }).click();
    await expect(preview).toContainText("Line 1: Harbor E2E Alpha");

    await preview.locator("button.code-ln", { hasText: /^2$/ }).click();
    await preview.locator("button.code-ln", { hasText: /^4$/ }).click({ modifiers: ["Shift"] });
    await preview.locator(".wb-pane-header").getByRole("button", { name: "To TUI" }).click();
    await waitForTerminalText(page, alphaSessionId, "@README.md#L2-L4");
    await alphaPane.locator(".xterm-host").click();
    await page.keyboard.press("Control+c");

    // Switch to proj-beta -> per-project isolation keeps proj-alpha tabs & preview separate
    await focusProject(page, "proj-beta");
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
    await expect(preview).toBeHidden();
    await expect(page.locator(`.wb-pane .tab-btn[data-session-id="${alphaSessionId}"]`)).toBeHidden();

    // Switch back to proj-alpha via its session row -> original terminal buffer AND preview file + L2-L4 selection are preserved
    const alphaSidebarRow = page.locator(`.sidebar-session-row[data-session-id="${alphaSessionId}"]`);
    await alphaSidebarRow.click();
    await expect(
      page.locator(`.terminal-pane-wrap[data-session-id="${alphaSessionId}"]`),
    ).toBeVisible();
    await waitForTerminalText(page, alphaSessionId, "HARBOR_ALPHA_KEEPALIVE_101");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Line 1: Harbor E2E Alpha");
    await expect(preview.locator(".code-line.selected")).toHaveCount(3);

    // Closing and reopening Preview via tab close + Command Palette preserves the file
    await preview.locator(".wb-tab-preview.active .tab-close-btn").click();
    await expect(preview).toBeHidden();
    await togglePreviewViaPalette(page);
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Line 1: Harbor E2E Alpha");

    // Wait for localStorage save, reload page, re-select alpha session -> layout v3 + preview & L2-L4 re-hydrate
    await expect
      .poll(() =>
        page.evaluate(() => window.localStorage.getItem("harbor.sessionPreviews.v1") ?? ""),
      )
      .toContain("README.md");
    await expect
      .poll(() =>
        page.evaluate(() => window.localStorage.getItem("harbor.workbenchLayouts.v3") ?? ""),
      )
      .toContain(alphaSessionId);
    await page.reload();
    await expect(page.locator(".daemon-pill .dot-ok")).toBeVisible();
    await alphaSidebarRow.click();
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Line 1: Harbor E2E Alpha");
    await expect(preview.locator(".code-line.selected")).toHaveCount(3);

    // Ctrl+Click a plain-text file link (README.md:5) in terminal -> jumps to Preview line 5
    await preview.locator(".wb-tab-preview.active .tab-close-btn").click();
    await expect(preview).toBeHidden();
    await page.locator(`.wb-pane .tab-btn[data-session-id="${alphaSessionId}"]`).click();
    await typeInActiveTerminal(
      page,
      "printf '\\033[2J\\033[HREADME.md:5 %s%s\\n' LINK READY",
      alphaSessionId,
    );
    await waitForTerminalText(page, alphaSessionId, "LINKREADY");
    const screenBox = await alphaPane.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    if (screenBox) {
      const linkX = screenBox.x + 24;
      const linkY = screenBox.y + 9;
      await page.mouse.move(linkX + 120, linkY + 40);
      await page.mouse.move(linkX, linkY, { steps: 4 });
      await expect(alphaPane.locator(".term-link-hint")).toContainText("README.md#L5");
      await page.keyboard.down("Control");
      await page.mouse.click(linkX, linkY);
      await page.keyboard.up("Control");
      await expect(preview).toBeVisible();
      const selectedLines = preview.locator(".code-line.selected");
      // Wait for the previous multi-line selection to be replaced after the file read.
      await expect(selectedLines).toHaveCount(1);
      await expect(selectedLines).toHaveAttribute("data-line", "5");
    }

    // Launch a second shell in proj-alpha, then verify non-destructive tab close & VS Code session preview/pinned tabs
    const secondAlphaId = await launchSessionAndWait(page, () =>
      page.locator('button[title="New Shell in current directory"]').click(),
    );
    expect(secondAlphaId).not.toBe(alphaSessionId);

    const alphaTabBtn = page.locator(`.wb-pane .tab-btn[data-session-id="${alphaSessionId}"]`);
    const secondTabBtn = page.locator(`.wb-pane .tab-btn[data-session-id="${secondAlphaId}"]`);
    const secondSidebarRow = page.locator(`.sidebar-session-row[data-session-id="${secondAlphaId}"]`);

    // Close both tabs via × (sessions keep running in LeftSidebar!)
    await alphaTabBtn.locator('button[aria-label^="Close tab "]').click();
    await expect(alphaTabBtn).toBeHidden();
    await expect(alphaSidebarRow).toBeVisible();
    await expect(alphaSidebarRow).not.toHaveAttribute("data-session-state", "stopped");
    await secondTabBtn.locator('button[aria-label^="Close tab "]').click();
    await expect(secondTabBtn).toBeHidden();

    // Single-click alphaSidebarRow -> opens as ephemeral preview tab with keep-alive buffer intact
    await alphaSidebarRow.click();
    await expect(alphaTabBtn).toHaveAttribute("data-tab-preview", "true");
    await waitForTerminalText(page, alphaSessionId, "LINKREADY");

    // Single-click secondSidebarRow -> replaces alpha's preview tab in-place
    await secondSidebarRow.click();
    await expect(alphaTabBtn).toBeHidden();
    await expect(secondTabBtn).toHaveAttribute("data-tab-preview", "true");

    // Double-click secondSidebarRow -> pins secondTabBtn; single-click alphaSidebarRow -> both coexist!
    await secondSidebarRow.dblclick();
    await expect(secondTabBtn).toHaveAttribute("data-tab-preview", "false");
    await alphaSidebarRow.click();
    await expect(secondTabBtn).toBeVisible();
    await expect(alphaTabBtn).toHaveAttribute("data-tab-preview", "true");

    // Portal-safe Drag & Drop: drag README.md preview tab over active portaled TerminalPane center -> mixed pinned tabs
    const alphaTermPane = page.locator(".wb-pane", {
      has: page.locator(`.tab-btn[data-session-id="${alphaSessionId}"]`),
    });
    const readmeTab = page.locator(".wb-pane .wb-tab-preview", { hasText: "README.md" }).first();
    const termBodyBox = await alphaTermPane.locator(".wb-pane-body").boundingBox();
    expect(termBodyBox).not.toBeNull();
    if (termBodyBox) {
      await readmeTab.dragTo(alphaTermPane.locator(".wb-pane-body"), {
        targetPosition: {
          x: Math.round(termBodyBox.width / 2),
          y: Math.round(termBodyBox.height / 2),
        },
      });
    }
    await expect(alphaTermPane.locator(".wb-tab-preview", { hasText: "README.md" })).toBeVisible();

    // Focus alpha terminal again, then drag same-project secondSidebarRow onto terminal pane bottom edge -> vertical split
    await alphaTermPane.locator(`.tab-btn[data-session-id="${alphaSessionId}"]`).click();
    await expect(
      page.locator(`.terminal-pane-wrap[data-session-id="${alphaSessionId}"]`),
    ).toBeVisible();
    const postMergeBox = await alphaTermPane.locator(".wb-pane-body").boundingBox();
    expect(postMergeBox).not.toBeNull();
    if (postMergeBox) {
      await secondSidebarRow.dragTo(alphaTermPane.locator(".wb-pane-body"), {
        targetPosition: {
          x: Math.round(postMergeBox.width / 2),
          y: Math.round(postMergeBox.height * 0.88),
        },
      });
    }
    await expect(page.locator('.wb-split[data-split-direction="vertical"]').first()).toBeVisible();
    await expect(page.locator(".terminal-pane-wrap:visible")).toHaveCount(2);

    // Split Right on the focused terminal pane -> horizontal split also works
    await alphaTermPane.locator('button[aria-label="Split Right"]').click();
    await expect(page.locator('.wb-split[data-split-direction="horizontal"]').first()).toBeVisible();
    await assertNoHorizontalOverflow(page);
  });

  test("updates status lights via L1/L2 hooks, runs local commands, and supports Stop -> Restart", async ({
    page,
  }) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);

    await focusProject(page, "proj-alpha");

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
    const warnGlyphColor = await sidebarRow
      .locator(".dot-warn")
      .evaluate((el) => getComputedStyle(el).color);

    // L2 OSC 7501 signal via printf inside PTY
    await typeInActiveTerminal(page, "printf '\\033]7501;state=done;msg=E2E+Done\\007'", sessionId);
    await expect(sidebarRow).toHaveAttribute("data-session-state", "done");
    await expect(tabBtn).toHaveAttribute("data-session-state", "done");
    await expect(sidebarRow.locator(".dot-done")).toBeVisible();
    await expect(sidebarRow.locator('[data-state-glyph="done"]')).toBeVisible();
    const doneGlyphColor = await sidebarRow
      .locator(".dot-done")
      .evaluate((el) => getComputedStyle(el).color);
    expect(doneGlyphColor).not.toBe(warnGlyphColor);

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

    // Local .harbor.toml command via StatusBar Commands popover
    await page.locator(".statusbar button.status-btn", { hasText: /^Commands$/ }).click();
    const statusPopover = page.locator(".status-popover");
    await expect(statusPopover).toBeVisible();
    const cmdSessionId = await launchSessionAndWait(page, () =>
      statusPopover.locator(".repo-card", { hasText: "Echo Marker" }).click(),
    );

    const cmdTab = page.locator(`.tab-btn[data-session-id="${cmdSessionId}"]`);
    await expect(cmdTab).toContainText("Echo Marker");
    await waitForTerminalText(page, cmdSessionId, "HARBOR_LOCAL_CMD_OK");
  });

  test("pins/renames projects and sessions persistently, searches terminal, splits vertically, maximizes stage, and jumps to approval", async ({
    page,
    request,
  }) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await ensureProjectRegistered(daemon.url, fixtures.betaPath, "proj-beta");
    await gotoHarbor(page, vite.url);

    // Pin & rename proj-beta
    const betaCard = page.locator(".project-card", { hasText: "proj-beta" });
    await betaCard.hover();
    await betaCard.locator('button[aria-label="Pin proj-beta"]').click();
    await expect(page.locator(".project-card").first()).toContainText("proj-beta");

    await page.locator(".project-card").first().hover();
    await page.locator(".project-card").first().locator('button[aria-label="Rename project proj-beta"]').click();
    await page.locator(".project-card .inline-rename-input").fill("proj-beta-pinned");
    await page.locator(".project-card .inline-rename-input").press("Enter");
    await expect(page.locator(".project-card").first()).toContainText("proj-beta-pinned");

    // Ensure a session on proj-beta-pinned so we can jump to its approval later
    const betaGroup = page.locator(".project-group", { hasText: "proj-beta-pinned" });
    const betaExistingRow = betaGroup.locator(".sidebar-session-row").first();
    if (await betaExistingRow.isVisible().catch(() => false)) {
      await betaExistingRow.click();
    } else {
      await betaGroup.locator(".project-card").click();
    }
    const emptyBetaPinShell = page
      .locator(".agent-stage-body")
      .getByRole("button", { name: "Shell", exact: true });
    const betaSessionId = await launchSessionAndWait(page, async () => {
      if (await emptyBetaPinShell.isVisible().catch(() => false)) {
        await emptyBetaPinShell.click();
      } else {
        await page.locator('button[title="New Shell in current directory"]').click();
      }
    });

    // Switch to proj-alpha via an existing session if present, launch session, verify CLI/OSC 7501 dynamic title, then manual rename locks title
    const alphaGroup = page.locator(".project-group", { hasText: "proj-alpha" });
    const alphaExistingRow = alphaGroup.locator(".sidebar-session-row").first();
    if (await alphaExistingRow.isVisible().catch(() => false)) {
      await alphaExistingRow.click();
    } else {
      await alphaGroup.locator(".project-card").click();
    }
    const alphaSessionId = await launchSessionAndWait(page, () =>
      page.locator('button[title="New Shell in current directory"]').click(),
    );
    const alphaTab = page.locator(`.tab-btn[data-session-id="${alphaSessionId}"]`);
    const alphaRow = page.locator(`.sidebar-session-row[data-session-id="${alphaSessionId}"]`);
    await typeInActiveTerminal(page, "printf '\\033]7501;title=Agy · Fix Velocity\\007'", alphaSessionId);
    await expect(alphaTab).toContainText("Agy · Fix Velocity");
    await expect(alphaRow).toContainText("Agy · Fix Velocity");

    // Manual inline rename persists & locks against subsequent CLI/OSC overwrites
    await alphaTab.locator(".tree-name").dblclick();
    await alphaTab.locator(".inline-rename-input").fill("Primary Build");
    await alphaTab.locator(".inline-rename-input").press("Enter");
    await expect(alphaTab).toContainText("Primary Build");
    await typeInActiveTerminal(page, "printf '\\033]7501;title=Should Not Override\\007'", alphaSessionId);
    await expect(alphaTab).toContainText("Primary Build");

    // Click active project row to collapse sessions, click again to expand
    const alphaCardSelected = page.locator(".project-card", { hasText: "proj-alpha" });
    await expect(alphaRow).toBeVisible();
    await alphaCardSelected.click();
    await expect(alphaRow).toBeHidden();
    await alphaCardSelected.click();
    await expect(alphaRow).toBeVisible();

    // Reload and confirm pin + renames + reorder persisted in Hub SQLite
    await page.reload();
    await expect(page.locator(".daemon-pill")).toContainText("daemon v");
    await expect(page.locator(".project-card").first()).toContainText("proj-beta-pinned");

    const alphaId = await page.locator(".project-card", { hasText: "proj-alpha" }).getAttribute("data-project-id");
    const betaId = await page.locator(".project-card", { hasText: "proj-beta-pinned" }).getAttribute("data-project-id");
    expect(alphaId && betaId).toBeTruthy();
    await betaCard.hover();
    await betaCard.locator('button[aria-label="Unpin proj-beta-pinned"]').click();
    await expect(betaCard.locator('button[aria-label="Pin proj-beta-pinned"]')).toBeVisible();
    const reorderRes = await request.post(`${daemon.url}/api/projects/reorder`, {
      data: { project_ids: [alphaId!, betaId!] },
    });
    expect(reorderRes.ok()).toBeTruthy();
    await page.reload();
    await expect(page.locator(".project-card").first()).toContainText("proj-alpha");

    await page.locator(`.sidebar-session-row[data-session-id="${alphaSessionId}"]`).click();
    await expect(page.locator(`.tab-btn[data-session-id="${alphaSessionId}"]`)).toContainText(
      "Primary Build",
    );

    // In-terminal search (isolated per session)
    await typeInActiveTerminal(page, "echo HARBOR_SEARCH_MARKER_991", alphaSessionId);
    await waitForTerminalText(page, alphaSessionId, "HARBOR_SEARCH_MARKER_991");
    await page.locator('button[aria-label="Find in terminal"]').click();
    const alphaPane = page.locator(`.terminal-pane-wrap[data-session-id="${alphaSessionId}"]`);
    const searchInput = alphaPane.locator(".term-search-input");
    await expect(searchInput).toBeVisible();
    await searchInput.fill("HARBOR_SEARCH_MARKER_991");
    await expect(alphaPane.locator(".term-search-count")).toContainText(/^1\/[1-9]/);

    // Switching to another session must keep that session's Find closed (#9)
    await page.locator(`.sidebar-session-row[data-session-id="${betaSessionId}"]`).click();
    const betaPane = page.locator(`.terminal-pane-wrap[data-session-id="${betaSessionId}"]`);
    await expect(betaPane.locator(".term-search-bar")).toBeHidden();

    // Switch back to alpha -> Find was open there -> press Escape to close cleanly
    await page.locator(`.sidebar-session-row[data-session-id="${alphaSessionId}"]`).click();
    await expect(searchInput).toBeVisible();
    await searchInput.press("Escape");
    await expect(alphaPane.locator(".term-search-bar")).toBeHidden();

    // Vertical split (Split Down) & stage maximize/restore
    const alphaPaneBox = page.locator(".wb-pane", {
      has: page.locator(`.tab-btn[data-session-id="${alphaSessionId}"]`),
    });
    await alphaPaneBox.locator('button[aria-label="Split Down"]').click();
    await expect(page.locator('.wb-split[data-split-direction="vertical"]')).toBeVisible();

    const beforeSplit = await page.locator(".wb-pane:visible").count();
    // Nest a horizontal split inside the vertical one so both axes must expand.
    await page.locator(".wb-pane:visible").last().getByRole("button", { name: "Split Right" }).click();
    await expect(page.locator(".wb-pane:visible")).toHaveCount(beforeSplit + 1);
    const panesBefore = await page.locator(".wb-pane:visible").count();
    const target = page.locator(".wb-pane:visible").last();
    const targetId = await target.getAttribute("data-pane-id");
    await target.getByRole("button", { name: "Maximize current tab" }).click();
    await expect(page.locator(".wb-pane:visible")).toHaveCount(1);
    await expect(page.locator(".wb-pane:visible")).toHaveAttribute("data-pane-id", targetId!);
    await expect(page.locator(".wb-resizer:visible")).toHaveCount(0);
    const bounds = (el: Element) => {
      const { width, height } = el.getBoundingClientRect();
      return [Math.round(width), Math.round(height)];
    };
    await expect.poll(() => page.locator(".wb-pane:visible").evaluate(bounds)).toEqual(
      await page.locator(".wb-root").evaluate(bounds),
    );
    await expect(page.locator('aside[aria-label="Projects and Sessions"]')).toBeHidden();
    await page.getByRole("button", { name: "Restore layout" }).click();
    await expect(page.locator(".wb-pane:visible")).toHaveCount(panesBefore);
    await expect(page.locator('aside[aria-label="Projects and Sessions"]')).toBeVisible();

    // Approval jump from footer chip back to proj-beta-pinned's waiting session
    const sessBetaList = (await (
      await request.get(`${daemon.url}/api/sessions?project_id=${betaId}`)
    ).json()) as Array<{ id: string; facts: { generation: string } }>;
    const betaGeneration = sessBetaList.find((s) => s.id === betaSessionId)!.facts.generation;
    const hookRes = await request.post(`${daemon.url}/api/hooks/agent`, {
      data: {
        session_id: betaSessionId,
        generation: betaGeneration,
        state: "approval",
        message: "Phase 1A approval jump check",
      },
    });
    expect(hookRes.ok()).toBeTruthy();

    const approvalBtn = page.locator(".status-btn.status-approval");
    await expect(approvalBtn).toBeVisible();
    // State-driven badge appears on the project row right edge without idle [0] box
    await expect(
      page.locator(".project-card", { hasText: "proj-beta-pinned" }).locator(".state-chip-warn"),
    ).toBeVisible();
    await approvalBtn.click();
    await expect(page.locator(".project-card.selected")).toContainText("proj-beta-pinned");
    await expect(
      page.locator(`.terminal-pane-wrap[data-session-id="${betaSessionId}"]`),
    ).toBeVisible();

    // Terminal color theme picker in Settings updates --bg-terminal CSS var live
    await page.locator('button[aria-label="Appearance, Font and Shortcuts Settings"]').click();
    const modal = page.locator(".modal");
    await expect(modal).toBeVisible();
    await modal.getByRole("button", { name: "Tokyo Night" }).click();
    const bgTerm = await page.evaluate(() =>
      document.documentElement.style.getPropertyValue("--bg-terminal").trim(),
    );
    expect(bgTerm).toBe("#1a1b26");
    await modal.getByRole("button", { name: "Done" }).click();
  });

  test("maximizing a single-column CSV preview hides the terminal and preserves quoted empty fields", async ({ page }) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    fs.writeFileSync(path.join(fixtures.alphaPath, "quoted-empty.csv"), 'value\r\n""\r\n\r\nmiddle\n\n""');
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    if (!(await page.locator(".terminal-pane-wrap:visible").count())) {
      await launchSessionAndWait(page, () => page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click());
    }
    const terminalId = await page.locator(".terminal-pane-wrap:visible").first().getAttribute("data-session-id");
    const terminal = page.locator(`.terminal-pane-wrap[data-session-id="${terminalId}"]`);
    await page.locator(".tree-row", { hasText: "quoted-empty.csv" }).click();
    const values = page.getByTestId("csv-table-viewer").locator("tbody tr td:last-child");
    await expect(values).toHaveText(["", "middle", ""]);
    await expect(terminal).toBeVisible();
    await expect(terminal).toHaveCSS("visibility", "visible");
    const preview = page.locator(".wb-pane.pane-preview");
    await preview.getByRole("button", { name: "Maximize current tab" }).click();
    // Check the terminal's own visible prop, even when its split parent is hidden.
    await expect(terminal).toBeHidden();
    await expect(terminal).toHaveCSS("visibility", "hidden");
    await preview.getByRole("button", { name: "Restore layout" }).click();
    await expect(terminal).toBeVisible();
    await expect(terminal).toHaveCSS("visibility", "visible");
  });

  for (const kind of ["ssh", "remote_daemon"] as const) {
    test(`new session inherits commands and forwards from the same ${kind} target`, async ({ page }) => {
      const root = "/workspace/shared";
      const nodes = kind === "ssh"
        ? [{ kind, ssh_host: "builder-a" }, { kind, ssh_host: "builder-b" }]
        : [{ kind, endpoint: "https://builder-b:4748" }, { kind, endpoint: "http://builder-b:4748" }];
      const locations = nodes.map((node, i) => ({
        id: `location-${i}`, label: `Location ${i}`, node, root_path: root,
        commands: [{ name: "Build", cmd: `build-${i}` }],
        forwards: [{ name: "web", remote_port: 8000 + i, local_port: 9000 + i }],
      }));
      const project = { id: "same-path", name: "Same path", locations, archived: false, pinned: false };
      const node = kind === "ssh" ? nodes[1] : { kind, endpoint: "builder-b:4748///" };
      const capabilities = kind === "ssh"
        ? { fs_list: true, fs_read: true, fs_write: false, fs_raw: false, fs_search: false, paste_image: false, git: false, forwards: true }
        : { fs_list: true, fs_read: true, fs_write: true, fs_raw: true, fs_search: true, paste_image: true, git: true, forwards: false };
      const session = { id: "origin", project_id: project.id, title: "Origin", node, root_path: root,
        workload: "shell", capabilities,
        facts: { generation: "g1", seq: 1, process: "running", turn: "idle", source: "none" },
        archived: false, args: [], commands: [], repos: [], forwards: [], command: "sh", cwd: root };
      await page.route("**/api/projects", route => route.fulfill({ json: [project] }));
      await page.route("**/api/sessions", route => route.request().method() === "POST"
        ? route.fulfill({ status: 400, json: { message: "Test captured launch" } })
        : route.fulfill({ json: [session] }));
      await gotoHarbor(page, vite.url);
      const row = page.locator('.sidebar-session-row[data-session-id="origin"]');
      await row.hover();
      await row.getByRole("button", { name: `New session in ${root}` }).click();
      const [launch] = await Promise.all([
        page.waitForRequest(req => req.url().endsWith("/api/sessions") && req.method() === "POST"),
        page.getByRole("button", { name: "Launch Session" }).click(),
      ]);
      expect(launch.postDataJSON()).toMatchObject({ node, root_path: root,
        commands: locations[1].commands, forwards: locations[1].forwards });
    });
  }

  test("a TUI receives ordinary clicks but not the Ctrl-click used to open a link", async ({ page }) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    const shell = page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true });
    const sid = await launchSessionAndWait(page, async () => {
      if (await shell.isVisible()) await shell.click();
      else await page.locator('button[title="New Shell in current directory"]').click();
    });
    const opened: string[] = [];
    await page.exposeFunction("recordOpen", (url: string) => opened.push(url));
    await page.evaluate(() => { window.open = (url) => {
      void (window as unknown as { recordOpen(url: string): void }).recordOpen(String(url));
      return null;
    }; });
    const inputLog = `mouse-${sid}.log`;
    const url = "https://example.org/guide";
    // A raw foreground process enables the same VT mouse protocol as a TUI.
    await typeInActiveTerminal(page,
      `stty raw -echo; printf '\\033[?1000h\\033[?1006h\\033[2J\\033[H${url}    READY'; cat > ${inputLog}`, sid);
    const pane = page.locator(`.terminal-pane-wrap[data-session-id="${sid}"]`);
    await expect(pane.locator(".xterm.enable-mouse-events")).toBeVisible();
    const box = (await pane.locator(".xterm-screen").boundingBox())!;
    const x = box.x + 24, y = box.y + 8;
    await page.mouse.move(x, y);
    await expect(pane.locator(".term-link-hint")).toBeVisible();
    await page.keyboard.down("Control");
    await page.mouse.click(x, y);
    await page.keyboard.up("Control");
    await expect.poll(() => opened).toEqual([url]);
    await page.mouse.click(x, y);
    await page.keyboard.down("Control");
    await page.mouse.click(box.x + box.width - 15, y);
    await page.keyboard.up("Control");
    await page.keyboard.type("END");
    const captured = () => fs.readFileSync(path.join(fixtures.alphaPath, inputLog), "utf8");
    await expect.poll(captured).toContain("END");
    // Exactly one plain press/release on the link, then one Ctrl press/release on blank space.
    expect(captured()).toMatch(/^\x1b\[<0;(\d+);1M\x1b\[<0;\1;1m\x1b\[<16;(\d+);1M\x1b\[<16;\2;1mEND$/);
    expect(opened).toEqual([url]);
  });

  test("deduplicates overlapping OSC 8 Ctrl+Click links, constrains/zooms Markdown images, and drives multi-repo Git actions", async ({
    page,
  }) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");

    // Prepare an oversized SVG & valid 1x1 PNG + Markdown report referencing workspace images
    fs.writeFileSync(
      path.join(fixtures.alphaPath, "chart.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="240"><rect width="1600" height="240" fill="#38bdd4"/></svg>\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(fixtures.alphaPath, "pixel.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X8sAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    fs.writeFileSync(
      path.join(fixtures.alphaPath, "plot-report.md"),
      "# Plot Report\n\n![oversized chart](chart.svg)\n",
      "utf8",
    );

    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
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
    const pane = page.locator(`.terminal-pane-wrap[data-session-id="${sessionId}"]`);

    // 1. P0-1: Overlapping OSC 8 file:// hyperlink + plain text must trigger /fs/read ONLY ONCE on Ctrl+Click
    let readCount = 0;
    const onReq = (req: import("@playwright/test").Request) => {
      if (req.url().includes("/fs/read") && req.url().includes("README.md")) {
        readCount += 1;
      }
    };
    page.on("request", onReq);

    await typeInActiveTerminal(
      page,
      `printf '\\033[2J\\033[H\\033]8;;file://${fixtures.alphaPath}/README.md#L3\\033\\\\README.md:3\\033]8;;\\033\\\\ %s%s\\n' OSC READY`,
      sessionId,
    );
    await waitForTerminalText(page, sessionId, "OSCREADY");
    const preview = page.locator(".pane-preview");
    if (await preview.isVisible().catch(() => false)) {
      await preview.locator(".wb-tab-preview.active .tab-close-btn").click();
      await expect(preview).toBeHidden();
    }

    readCount = 0;
    const screenBox = await pane.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    if (screenBox) {
      const linkX = screenBox.x + 24;
      const linkY = screenBox.y + 9;
      await page.mouse.move(linkX, linkY);
      await page.keyboard.down("Control");
      await page.mouse.click(linkX, linkY);
      await page.keyboard.up("Control");
      await expect(preview).toBeVisible();
      await expect(preview.locator(".code-line.selected")).toHaveAttribute("data-line", "3");
      await page.waitForTimeout(150);
      expect(readCount).toBe(1);

      // xterm paints DOM selection highlights on animation frames. After opening a
      // split, use the current pane bounds rather than the pre-navigation bounds.
      const selection = pane.locator(".xterm-selection > div");
      const box = (await pane.locator(".xterm-screen").boundingBox())!;
      const x = box.x + 16, y = box.y + 8;
      await page.mouse.move(x + 80, y + 18, { steps: 6 }); // no buttons pressed
      await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      await expect(selection, "hover after Ctrl+Click must not drag-select").toHaveCount(0);
      // Positive control: an intentional drag still selects the printed link text.
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 55, y, { steps: 5 });
      await page.mouse.up();
      await expect(selection.first()).toBeVisible();
    }
    page.off("request", onReq);

    // 2. P0-2: Markdown image loads via /fs/raw, fits container bounds, opens lightbox, and standalone PNG renders
    await page.locator(".seg-tabs button", { hasText: /^Files$/ }).click();
    await page.locator('button[aria-label="Refresh Explorer"]').click();
    await page.locator(".tree-row", { hasText: "plot-report.md" }).first().click();

    const mdImg = preview.locator(".markdown-preview img");
    await expect(mdImg).toBeVisible();
    await expect
      .poll(() => mdImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
      .toBeTruthy();

    const mdContainerBox = await preview.locator(".markdown-preview").boundingBox();
    const mdImgBox = await mdImg.boundingBox();
    expect(mdContainerBox && mdImgBox).toBeTruthy();
    if (mdContainerBox && mdImgBox) {
      expect(mdImgBox.width).toBeLessThanOrEqual(mdContainerBox.width);
      expect(mdImgBox.height).toBeLessThanOrEqual(465);
    }

    await mdImg.click();
    await expect(page.locator(".image-lightbox-backdrop")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".image-lightbox-backdrop")).toBeHidden();

    await page.locator(".tree-row", { hasText: "pixel.png" }).first().click();
    const standaloneImg = preview.locator(".image-preview-stage img");
    await expect(standaloneImg).toBeVisible();
    await expect
      .poll(() =>
        standaloneImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
      )
      .toBeTruthy();

    // 3. P0-3: Multi-repo Git panel interactions (expand clean repo -> commit diff, stage/unstage/commit, branch create)
    await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
    const repoUiCard = page.locator('.repo-card[data-repo-path="repo-ui"]');
    const repoCoreCard = page.locator('.repo-card[data-repo-path="repo-core"]');
    await expect(repoUiCard.locator(".repo-name")).toHaveText("repo-ui");
    await expect(repoCoreCard.locator(".repo-name")).toHaveText("repo-core");

    // Expand clean repo-ui -> view initial commit -> click to open commit diff in PreviewStage
    await repoUiCard.locator(".repo-header-row").click();
    const initCommitBtn = repoUiCard.locator(".git-commit-row", { hasText: "initial" });
    await expect(initCommitBtn).toBeVisible();
    await initCommitBtn.click();
    await expect(preview).toContainText("uiVersion = 1");

    // Stage -> Unstage -> Stage & Commit on dirty repo-core
    await repoCoreCard.locator('button[aria-label="Stage src/lib.rs"]').click();
    await expect(repoCoreCard.locator('[data-git-section="staged"] .tree-row')).toContainText(
      "src/lib.rs",
    );
    await repoCoreCard.locator('button[aria-label="Unstage src/lib.rs"]').click();
    await expect(repoCoreCard.locator('[data-git-section="changes"] .tree-row')).toContainText(
      "src/lib.rs",
    );

    await repoCoreCard
      .locator('input[aria-label="Commit message for repo-core"]')
      .fill("e2e: commit core changes");
    await repoCoreCard.getByRole("button", { name: "Stage & Commit" }).click();
    await expect(repoCoreCard).toContainText("Working tree clean");
    await expect(
      repoCoreCard.locator(".git-commit-row", { hasText: "e2e: commit core changes" }),
    ).toBeVisible();

    // Create & switch branch inline on repo-core
    await repoCoreCard.locator(".repo-branch-pill").click();
    await expect(repoCoreCard.locator(".git-branch-popover")).toBeVisible();
    await repoCoreCard
      .locator('.git-branch-popover input[placeholder="New branch name…"]')
      .fill("feat/e2e-branch");
    await repoCoreCard.locator(".git-branch-popover").getByRole("button", { name: "Create" }).click();
    await expect(repoCoreCard.locator(".repo-branch-pill")).toContainText("feat/e2e-branch");
  });

  test("covers Wave 1-4 features: fold-only projects, state views/archive, terminal polish, SSH parser, Quick Open, multi-tab preview, JSON tree, split diff, review annotations, and inline CodeMirror edit/save", async ({
    page,
    request,
  }) => {
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await ensureProjectRegistered(daemon.url, fixtures.betaPath, "proj-beta");

    // Prepare JSON fixture & fresh unstaged edit in repo-core so Wave 4 JSON Tree & Split Diff have deterministic inputs
    fs.writeFileSync(
      path.join(fixtures.alphaPath, "config.json"),
      JSON.stringify({ app: "harbor", features: { splitDiff: true, port: 4747 } }, null, 2),
    );
    fs.writeFileSync(
      path.join(fixtures.alphaPath, "notes.cpp"),
      "#include <iostream>\nint main() {\n  return 0;\n}\n",
    );
    fs.writeFileSync(
      path.join(fixtures.alphaPath, "metrics.csv"),
      "metric,value,unit\nlatency,12.4,ms\n" + "short\n".repeat(199) + ",".repeat(50) + "late-field," + ",".repeat(2000),
    );
    fs.writeFileSync(
      path.join(fixtures.alphaPath, "sample.pdf"),
      "%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n",
    );
    fs.copyFileSync(path.join(repoRoot, "tests/e2e/fixtures/clip.mp4"), path.join(fixtures.alphaPath, "clip.mp4"));
    const libPath = path.join(fixtures.alphaPath, "repo-core", "src", "lib.rs");
    fs.writeFileSync(
      libPath,
      `${fs.readFileSync(libPath, "utf8").replace("    42", "    43")}\npub fn wave4_marker() -> &'static str { "wave4-search-token" }\n`,
    );

    await gotoHarbor(page, vite.url);

    // Ensure proj-alpha has an active session selected
    const alphaGroup = page.locator(".project-group", { hasText: "proj-alpha" });
    const alphaCard = alphaGroup.locator(".project-card");
    const existingAlphaSession = alphaGroup.locator(".sidebar-session-row").first();
    let alphaSid: string;
    if (await existingAlphaSession.isVisible().catch(() => false)) {
      alphaSid = (await existingAlphaSession.getAttribute("data-session-id"))!;
      await existingAlphaSession.click();
    } else {
      await alphaCard.click();
      alphaSid = await launchSessionAndWait(page, () =>
        page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
      );
    }

    // Also ensure a second session exists on proj-alpha for Archive/Unarchive & State Views
    const secondSid = await launchSessionAndWait(page, () =>
      page.locator('button[title="New Shell in current directory"]').click(),
    );

    // Switch back to alphaSid via sidebar row and verify clicking populated .project-card only folds/unfolds
    await page.locator(`.sidebar-session-row[data-session-id="${alphaSid}"]`).click();
    await expect(
      page.locator(`.terminal-pane-wrap[data-session-id="${alphaSid}"]`),
    ).toBeVisible();
    await alphaCard.click(); // collapse
    await expect(page.locator(`.sidebar-session-row[data-session-id="${alphaSid}"]`)).toBeHidden();
    await expect(
      page.locator(`.terminal-pane-wrap[data-session-id="${alphaSid}"]`),
    ).toBeVisible();
    await alphaCard.click(); // expand
    await expect(page.locator(`.sidebar-session-row[data-session-id="${alphaSid}"]`)).toBeVisible();

    // Wave 1: State Views (Needs Input / Done) & Session Archive -> Archived tab -> Unarchive
    const alphaSessions = (await (
      await request.get(`${daemon.url}/api/sessions`)
    ).json()) as Array<{ id: string; facts: { generation: string } }>;
    const alphaGen = alphaSessions.find((s) => s.id === alphaSid)!.facts.generation;
    const secondGen = alphaSessions.find((s) => s.id === secondSid)!.facts.generation;
    const hookWaitRes = await request.post(`${daemon.url}/api/hooks/agent`, {
      data: {
        session_id: alphaSid,
        generation: alphaGen,
        state: "approval",
        message: "Review wave4",
      },
    });
    expect(hookWaitRes.ok()).toBeTruthy();
    const hookDoneRes = await request.post(`${daemon.url}/api/hooks/agent`, {
      data: {
        session_id: secondSid,
        generation: secondGen,
        state: "ended",
        message: "Wave4 ready",
      },
    });
    expect(hookDoneRes.ok()).toBeTruthy();

    const sidebar = page.locator('aside[aria-label="Projects and Sessions"]');
    await sidebar.getByRole("tab", { name: /^States/ }).click();
    await expect(
      sidebar.locator('[data-state-group="needs_input"] .sidebar-session-row', {
        hasText: /.*/,
      }).first(),
    ).toBeVisible();
    await expect(
      sidebar.locator(`[data-state-group="needs_input"] [data-session-id="${alphaSid}"]`),
    ).toBeVisible();
    await expect(
      sidebar.locator(`[data-state-group="done"] [data-session-id="${secondSid}"]`),
    ).toBeVisible();

    // Archive secondSid -> moves to Archived tab & stops -> Unarchive restores it
    await sidebar.getByRole("tab", { name: /^Projects$/ }).click();
    const secondRow = sidebar.locator(`.sidebar-session-row[data-session-id="${secondSid}"]`);
    await secondRow.hover();
    await secondRow.locator('button[aria-label^="Archive "]').click();
    await expect(secondRow).toBeHidden();

    await sidebar.getByRole("tab", { name: /^Archived/ }).click();
    const archivedRow = sidebar.locator(`.sidebar-session-row[data-session-id="${secondSid}"]`);
    await expect(archivedRow).toBeVisible();
    await expect(archivedRow).toHaveAttribute("data-session-state", "stopped");
    await archivedRow.hover();
    await archivedRow.locator('button[aria-label^="Unarchive "]').click();
    await sidebar.getByRole("tab", { name: /^Projects$/ }).click();
    await expect(sidebar.locator(`.sidebar-session-row[data-session-id="${secondSid}"]`)).toBeVisible();

    // Keep alphaSid focused
    await sidebar.locator(`.sidebar-session-row[data-session-id="${alphaSid}"]`).click();

    // Wave 2: Settings Modal (10 themes, ligatures toggle, cursor style) + Terminal Right-Click Context Menu
    await page.locator('button[aria-label="Appearance, Font and Shortcuts Settings"]').click();
    const settingsModal = page.locator(".modal", { hasText: "Settings" });
    await expect(settingsModal).toBeVisible();
    await expect(settingsModal.getByRole("button", { name: "Gruvbox Dark" })).toBeVisible();
    await expect(settingsModal.getByRole("button", { name: "Dracula" })).toBeVisible();
    const lineHeightInput = settingsModal.locator("#settings-line-height");
    await expect(lineHeightInput).toHaveAttribute("min", "1");
    await expect(lineHeightInput).toHaveValue("1");
    await settingsModal.getByRole("checkbox", { name: "Enable font ligatures" }).click();
    await settingsModal.getByRole("button", { name: "Block", exact: true }).click();
    await settingsModal.getByRole("button", { name: "Done", exact: true }).click();
    await expect(settingsModal).toBeHidden();

    const activeTermHost = page
      .locator(`.terminal-pane-wrap[data-session-id="${alphaSid}"] .xterm-host`)
      .first();
    const termGeometryOk = await activeTermHost.evaluate((host) => {
      const mount = host.querySelector(".xterm-mount");
      const xterm = host.querySelector(".xterm");
      if (!mount || !xterm) return false;
      const hRect = host.getBoundingClientRect();
      const mRect = mount.getBoundingClientRect();
      const xRect = xterm.getBoundingClientRect();
      return (
        mRect.right <= hRect.right + 1 &&
        mRect.bottom <= hRect.bottom + 1 &&
        xRect.right <= hRect.right + 1 &&
        xRect.bottom <= hRect.bottom + 1
      );
    });
    expect(termGeometryOk).toBe(true);
    await activeTermHost.click({ button: "right" });
    const ctxMenu = page.locator(".term-context-menu");
    await expect(ctxMenu).toBeVisible();
    await ctxMenu.getByRole("button", { name: "Find in Terminal" }).click();
    await expect(page.locator(".term-search-bar")).toBeVisible();
    await page.locator(".term-search-input").press("Escape");

    // Wave 3: SSH Command Parser in Create Project modal
    await page.locator('button[title="Create Project"]').click();
    const addModal = page.locator(".modal");
    await addModal.getByRole("button", { name: "Remote SSH", exact: true }).click();
    await addModal
      .locator("#project-ssh-host")
      .fill("ssh -p 2222 ubuntu@10.0.0.5 -i ~/.ssh/id_ed25519");
    await expect(addModal.locator(".ssh-parsed-box")).toContainText("ubuntu@10.0.0.5:2222");
    await expect(addModal.locator(".ssh-parsed-box")).toContainText("~/.ssh/id_ed25519");
    await addModal.getByRole("button", { name: "Cancel", exact: true }).click();

    // Wave 4: Quick Open (Ctrl+Shift+O), Multi-Tab Preview, Full-Text Search (Ctrl+Shift+P), JSON Tree, Split Diff, Review Annotations, CodeMirror Edit & Save
    await page.keyboard.press("Control+Shift+O");
    const quickModal = page.locator(".quick-open-modal");
    await expect(quickModal).toBeVisible();
    await quickModal.locator('input[aria-label="Quick open file"]').fill("repo-core/src/lib.rs");
    const libItem = quickModal.locator(".cmd-item", { hasText: "repo-core/src/lib.rs" }).first();
    await expect(libItem).toBeVisible();
    await libItem.click();

    const preview = page.locator(".pane-preview");
    await expect(preview).toBeVisible();
    await expect(preview.locator('[data-testid="cm-code-viewer"]')).toBeVisible();
    await expect(preview).toContainText("wave4_marker");
    // Git gutter line marker appears on added line in repo-core/src/lib.rs (Source + CodeMirror Edit)
    await expect(preview.locator('.code-line[data-git-change="added"]').first()).toBeVisible();
    await preview.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(preview.locator('[data-testid="cm-editor-host"]')).toBeVisible();
    await expect(preview.locator('.cm-git-gutter [data-git-change="added"]').first()).toBeVisible();
    await preview.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(preview.locator('[data-testid="cm-editor-host"]')).toBeHidden();

    // Open README.md as second tab -> Option A reuses the existing right preview pane (still 2 .wb-pane total)
    await page.keyboard.press("Control+Shift+O");
    await quickModal.locator('input[aria-label="Quick open file"]').fill("README.md");
    const readmeItem = quickModal.locator(".cmd-item", { hasText: "README.md" }).first();
    await expect(readmeItem).toBeVisible();
    await readmeItem.click();
    await expect(page.locator(".wb-pane")).toHaveCount(2);
    await expect(page.locator(".wb-pane .wb-tab-preview")).toHaveCount(2);

    // Switch back to lib.rs tab
    await page.locator(".wb-pane .wb-tab-preview", { hasText: "lib.rs" }).click();
    await expect(preview).toContainText("wave4_marker");

    // Full-Text Workspace Search (Ctrl+Shift+P)
    await page.keyboard.press("Control+Shift+p");
    await expect(quickModal).toBeVisible();
    await quickModal
      .locator('input[aria-label="Search workspace text"]')
      .fill("wave4-search-token");
    const matchItem = quickModal.locator(".cmd-item", { hasText: "repo-core/src/lib.rs" }).first();
    await expect(matchItem).toBeVisible();
    await matchItem.click();
    await expect(preview.locator(".code-line.selected")).toContainText("wave4-search-token");

    // JSON Tree view + Source toggle
    await page.keyboard.press("Control+Shift+O");
    await quickModal.locator('input[aria-label="Quick open file"]').fill("config.json");
    await quickModal.locator(".cmd-item", { hasText: "config.json" }).first().click();
    await expect(preview.locator('[data-testid="json-tree-viewer"]')).toBeVisible();
    await expect(preview.locator('[data-testid="json-tree-viewer"]')).toContainText("harbor");
    await preview.getByRole("button", { name: "Source", exact: true }).click();
    await expect(preview.locator(".code-viewer")).toContainText('"splitDiff": true');

    // Zed/VS Code CodeMirror Merge Diff viewer (Unified & Split, no raw diff --git lines)
    await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
    const repoCoreCard = page.locator('.repo-card[data-repo-path="repo-core"]');
    await repoCoreCard.locator('[data-git-section="changes"] .tree-row', { hasText: "src/lib.rs" }).click();
    const cmDiff = preview.locator('[data-testid="cm-diff-viewer"]');
    await expect(cmDiff).toBeVisible();
    await expect(cmDiff).toContainText("wave4_marker");
    await expect(cmDiff).not.toContainText("diff --git");
    await preview.getByRole("button", { name: "Split", exact: true }).click();
    await expect(cmDiff.locator(".cm-mergeView")).toBeVisible();
    await expect(cmDiff.locator(".cm-changedText").first()).toBeVisible();
    const diffBgImages = await cmDiff
      .locator(".cm-changedText")
      .evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundImage));
    expect(diffBgImages.length).toBeGreaterThan(0);
    expect(diffBgImages.every((bg) => bg === "none")).toBe(true);

    // Inline Review Annotations -> Send Review (1) to TUI
    await page.locator(".wb-pane .wb-tab-preview", { hasText: "README.md" }).click();
    await expect(preview.locator(".markdown-preview")).toBeVisible();
    await preview.getByRole("button", { name: "Source", exact: true }).click();
    await preview.locator("button.code-ln", { hasText: /^1$/ }).click();
    await preview.getByRole("button", { name: "Annotate", exact: true }).click();
    await preview
      .locator('.annotation-composer input[placeholder*="review comment"]')
      .fill("Check header wording");
    await preview.locator(".annotation-composer").getByRole("button", { name: "Add", exact: true }).click();
    await expect(preview.locator(".preview-annotations-bar")).toContainText("@README.md#L1");
    await preview.getByRole("button", { name: /Send Review \(1\) to TUI/ }).click();
    await waitForTerminalText(page, alphaSid, "@README.md#L1: Check header wording");

    // Inline CodeMirror Edit + Save persists to disk
    await preview.getByRole("button", { name: "Edit", exact: true }).click();
    const cmContent = preview.locator('[data-testid="cm-editor-host"] .cm-content');
    await expect(cmContent).toBeVisible();
    await cmContent.click();
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText("# Updated by Wave 4 E2E\nSaved from Harbor PreviewStage.\n");
    await preview.getByRole("button", { name: "Save", exact: true }).click();
    await expect(preview.locator('[data-testid="cm-editor-host"]')).toBeHidden();
    await expect(preview).toContainText("Updated by Wave 4 E2E");
    await preview.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(preview.locator(".markdown-preview")).toContainText("Updated by Wave 4 E2E");
    expect(fs.readFileSync(path.join(fixtures.alphaPath, "README.md"), "utf8")).toContain(
      "Updated by Wave 4 E2E",
    );

    // Phase 1.5 TODO Panel (#5) & Project Archive/Unarchive (#6)
    fs.writeFileSync(
      path.join(fixtures.alphaPath, "TODO.md"),
      "# Sprint\n\n- [ ] Verify Phase 1.5 TODO toggle\n",
      "utf8",
    );
    const nestedTodo = "repo-core/src/TODO-release-checklist-for-the-next-workbench-version.md";
    fs.writeFileSync(path.join(fixtures.alphaPath, nestedTodo), "- [ ] Verify release candidate\n");
    await page.locator(".seg-tabs button", { hasText: /^TODO$/ }).click();
    const todoRow = page.locator(".todo-item-row", { hasText: "Verify Phase 1.5 TODO toggle" });
    await expect(todoRow).toBeVisible();
    const picker = page.getByRole("combobox", { name: "Select TODO markdown file" });
    await picker.click();
    const nestedOption = picker.getByRole("option", { name: nestedTodo });
    await expect(nestedOption).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath("todo-file-picker.png") });
    await nestedOption.click();
    await expect(page.locator(".todo-item-row")).toContainText("Verify release candidate");
    await picker.click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await expect(todoRow).toBeVisible();
    await todoRow.locator("button.todo-check-btn").click();
    await expect
      .poll(() => fs.readFileSync(path.join(fixtures.alphaPath, "TODO.md"), "utf8"))
      .toContain("- [x] Verify Phase 1.5 TODO toggle");
    // Re-show completed task via `+1 done` button, then send TODO ref to TUI
    await page.locator(".todo-panel-head .mini-toggle-btn").click();
    await expect(todoRow).toBeVisible();
    await todoRow.locator('button[aria-label^="Send TODO"]').click();
    await waitForTerminalText(page, alphaSid, "@TODO.md#L3");

    // Project Archive -> Archived tab -> Unarchive
    const betaCard = sidebar.locator(".project-card", { hasText: "proj-beta" });
    await betaCard.hover();
    await betaCard.locator('button[aria-label^="Archive project "]').click();
    await expect(betaCard).toBeHidden();
    await sidebar.getByRole("tab", { name: /^Archived/ }).click();
    const archivedProj = sidebar.locator('.project-card[data-project-archived="true"]', {
      hasText: "proj-beta",
    });
    await expect(archivedProj).toBeVisible();
    await archivedProj.hover();
    await archivedProj.locator('button[aria-label^="Unarchive project "]').click();
    await sidebar.getByRole("tab", { name: /^Projects$/ }).click();
    await expect(sidebar.locator(".project-card", { hasText: "proj-beta" })).toBeVisible();

    // Wave B: Multi-language lazy CM6 + Right-Click Send to Specific Session + HTTP Range & Native Media/CSV Preview
    await sidebar.locator(`.sidebar-session-row[data-session-id="${alphaSid}"]`).click();
    const targetSid = await launchSessionAndWait(page, () =>
      page.locator('button[title="New Shell in current directory"]').click(),
    );
    await sidebar.locator(`.sidebar-session-row[data-session-id="${alphaSid}"]`).click();

    await page.keyboard.press("Control+Shift+O");
    await quickModal.locator('input[aria-label="Quick open file"]').fill("notes.cpp");
    await quickModal.locator(".cmd-item", { hasText: "notes.cpp" }).first().click();
    await expect(preview.locator('[data-testid="cm-code-viewer"]')).toBeVisible();
    await expect(preview).toContainText("iostream");
    // Wave C: CodeMirror gutters must follow Warm Obsidian chrome tokens (not Atom One Dark #282c34)
    const gutterBg = await preview
      .locator('[data-testid="cm-code-viewer"] .cm-gutters')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(gutterBg).not.toBe("rgb(40, 44, 52)");

    await preview.locator("button.code-ln", { hasText: /^1$/ }).click();
    await preview.locator('[data-testid="cm-code-viewer"] .cm-content').click({ button: "right" });
    const sendMenu = page.locator('.send-session-menu[aria-label="Send to Session Menu"]');
    await expect(sendMenu).toBeVisible();
    await expect(sendMenu.locator(`[data-send-session-id="${targetSid}"]`)).toBeVisible();
    await sendMenu.locator(`[data-send-session-id="${targetSid}"]`).click();
    await waitForTerminalText(page, targetSid, "@notes.cpp#L1");

    const rangeRes = await request.get(
      `${daemon.url}/api/sessions/${encodeURIComponent(alphaSid)}/fs/raw?path=clip.mp4`,
      { headers: { Range: "bytes=0-15" } },
    );
    expect(rangeRes.status()).toBe(206);
    expect(rangeRes.headers()["accept-ranges"]).toBe("bytes");
    expect(rangeRes.headers()["content-type"]).toContain("video/mp4");
    expect(rangeRes.headers()["content-range"]).toMatch(/^bytes 0-15\/\d+$/);
    expect((await rangeRes.body()).byteLength).toBe(16);

    await page.keyboard.press("Control+Shift+O");
    await quickModal.locator('input[aria-label="Quick open file"]').fill("metrics.csv");
    await quickModal.locator(".cmd-item", { hasText: "metrics.csv" }).first().click();
    await expect(preview.locator('[data-testid="csv-table-viewer"]')).toBeVisible();
    await expect(preview.locator('[data-testid="csv-table-viewer"]')).toContainText("latency");
    const csv = preview.locator('[data-testid="csv-table-viewer"]');
    expect(await csv.locator("tbody td").count()).toBeLessThanOrEqual(5000);
    await csv.getByRole("button", { name: "Next rows" }).click();
    await csv.getByRole("button", { name: "Next rows" }).click();
    await csv.getByRole("button", { name: "Next columns" }).click();
    await expect(csv.getByRole("cell", { name: "late-field", exact: true })).toBeVisible();

    await page.keyboard.press("Control+Shift+O");
    await quickModal.locator('input[aria-label="Quick open file"]').fill("sample.pdf");
    await quickModal.locator(".cmd-item", { hasText: "sample.pdf" }).first().click();
    await expect(preview.locator('[data-testid="pdf-preview-stage"] iframe')).toBeVisible();

    await page.keyboard.press("Control+Shift+O");
    await quickModal.locator('input[aria-label="Quick open file"]').fill("clip.mp4");
    await quickModal.locator(".cmd-item", { hasText: "clip.mp4" }).first().click();
    const video = preview.locator('[data-testid="video-preview-stage"] video');
    await expect(video).toBeVisible();
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBe(96);
    await video.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true;
      await el.play();
    });
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(0);
    await video.evaluate((el: HTMLVideoElement) => { el.pause(); el.currentTime = 1; });
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused && !el.seeking && el.currentTime === 1)).toBe(true);

    // Wave C: Bare Ctrl+A..Z passthrough when terminal is focused; Ctrl+Shift+K opens Command Palette
    await page.locator(`.terminal-pane-wrap[data-session-id="${alphaSid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press("Control+k");
    await page.keyboard.press("Control+b");
    await page.keyboard.press("Control+e");
    await expect(page.locator(".cmd-palette")).toBeHidden();
    await expect(sidebar).toBeVisible();
    await expect(preview).toBeVisible();

    await page.keyboard.press("Control+Shift+K");
    await expect(page.locator(".cmd-palette")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".cmd-palette")).toBeHidden();

    // Wave C: Refactored Status Bar metrics, Daemon Switcher, Nodes Popover & Settings Shortcuts tab
    await expect(page.locator('[data-testid="status-session-counts"]')).toHaveText(/\d+\/\d+ live/);
    await page.locator('[data-testid="daemon-pill-btn"]').click();
    await expect(page.locator('[data-testid="daemon-switcher-popover"]')).toBeVisible();
    await expect(page.locator('[data-testid="daemon-switcher-popover"]')).toContainText("Default Hub");
    await page.locator('[data-testid="nodes-status-btn"]').click();
    await expect(page.locator('[data-testid="nodes-status-popover"]')).toBeVisible();
    await page.keyboard.press("Escape");

    await page.locator(".statusbar button.status-btn", { hasText: /^Shortcuts$/ }).click();
    const shortcutsPanel = page.locator('[data-testid="settings-shortcuts-panel"]');
    await expect(shortcutsPanel).toBeVisible();
    await expect(shortcutsPanel).toContainText("Ctrl+Shift+K");
    await expect(shortcutsPanel).toContainText("Passed to PTY");
    await page.keyboard.press("Escape");

    // Wave D: Typed vector icons, semantic session state colors & fused focus bar geometry
    await page.locator(".seg-tabs button", { hasText: /^Files$/ }).click();
    await expect(
      page.locator('[aria-label="Context Explorer"] [data-file-icon-kind="markdown"]').first(),
    ).toBeVisible();
    await expect(
      page.locator('[aria-label="Context Explorer"] [data-file-icon-kind="cpp"]').first(),
    ).toBeVisible();
    await expect(
      page.locator('[aria-label="Context Explorer"] [data-file-icon-kind="json"]').first(),
    ).toBeVisible();
    await expect(sidebar.locator("[data-preset-icon]").first()).toBeVisible();

    const wbPaneBorderTop = await page
      .locator(".wb-pane")
      .first()
      .evaluate((el) => getComputedStyle(el).borderTopWidth);
    expect(wbPaneBorderTop).toBe("0px");

    const semanticColors = await page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      return {
        working: cs.getPropertyValue("--status-working").trim(),
        done: cs.getPropertyValue("--status-done").trim(),
        warn: cs.getPropertyValue("--status-warn").trim(),
      };
    });
    expect(semanticColors.working).not.toBe(semanticColors.done);
    expect(semanticColors.done).not.toBe(semanticColors.warn);
  });
});

async function togglePreviewViaPalette(page: Page) {
  await page.keyboard.press("Control+Shift+K");
  const palette = page.locator(".cmd-palette");
  await expect(palette).toBeVisible();
  await palette.locator("input.cmd-input").fill("Toggle Preview Stage");
  await palette.locator(".cmd-item", { hasText: "Toggle Preview Stage" }).click();
}

test("Git diff retains syntax across whole-line changes and isolates word replacements", async ({ page }, info) => {
  const repo = path.join(fixtures.alphaPath, "repo-core");
  const file = "src/retry_policy.ts";
  const filePath = path.join(repo, file);
  const removed = ["const previousPolicy = {", '  mode: "legacy",', "  retries: 2,", "  jitter: false,", "};"];
  const added = ["const retryPolicy = {", '  mode: "adaptive",', "  retries: 4,", "  jitter: true,", "};"];
  const readPolicy = ["export function readPolicy() {", "  return loadPolicy();", "}", ""];
  const defaults = ["", "export function defaultDelay() {", "  return 100;", "}"];
  const mode = (value: string) => `export const transport = "${value}";`;
  fs.writeFileSync(filePath, [...removed, ...readPolicy, mode("poll"), ...defaults, ""].join("\n"));
  const catalog = "src/transport_catalog.ts";
  const catalogPath = path.join(repo, catalog);
  const routes = Array.from({ length: 96 }, (_, i) => `export const legacyRoute${i} = register("poll", ${i});`);
  fs.writeFileSync(catalogPath, [...routes, ...readPolicy, ...defaults, ""].join("\n"));
  execFileSync("git", ["add", "--", file, catalog], { cwd: repo });
  try {
    fs.writeFileSync(catalogPath, [...readPolicy, ...defaults, ""].join("\n"));
    fs.writeFileSync(filePath, [...readPolicy, mode("push"), ...defaults, ...added, ""].join("\n"));
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await page.setViewportSize({ width: 2200, height: 900 });
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    if (!(await page.locator(".terminal-pane-wrap:visible").count())) {
      await launchSessionAndWait(page, () => page.getByRole("button", { name: "Shell", exact: true }).first().click());
    }
    await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
    await page.locator('.repo-card[data-repo-path="repo-core"] [data-git-section="changes"] .tree-row', { hasText: file }).click();
    const pane = page.locator(".wb-pane.pane-preview");
    const viewer = pane.getByTestId("cm-diff-viewer");
    for (const layout of ["Unified", "Split"]) {
      await pane.getByRole("button", { name: layout, exact: true }).click();
      await expect(viewer).toHaveAttribute("data-diff-mode", layout.toLowerCase());
      for (const token of ["previousPolicy", "retryPolicy", "poll", "push"]) {
        const row = viewer.locator(".cm-line, .cm-deletedChunk .cm-deletedLine").filter({ hasText: token });
        const marks = row.locator(".cm-changedText, .cm-deletedText");
        await expect(marks.first()).toBeVisible();
        const whole = token.endsWith("Policy");
        const colors = await marks.evaluateAll(els => els.map(el => getComputedStyle(el).backgroundColor));
        expect(colors.every(color => (color === "rgba(0, 0, 0, 0)") === whole)).toBe(true);
        if (whole) {
          await expect.poll(async () => {
            const colors = await row.locator("span").evaluateAll(els => els.map(el => getComputedStyle(el).color));
            return new Set(colors).size;
          }).toBeGreaterThan(1);
        } else {
          expect((await marks.allTextContents()).join("")).toBe(token);
        }
      }
      await pane.screenshot({ path: info.outputPath(`${layout.toLowerCase()}.png`) });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(pane).toHaveClass(/wb-pane-split/);
    const width = (await pane.boundingBox())!.width;
    expect(width).toBeLessThanOrEqual(520);
    for (const layout of ["Split", "Unified"]) {
      await pane.getByRole("button", { name: layout, exact: true }).click();
      await pane.getByRole("button", { name: "Annotate" }).click();
      const comment = pane.getByRole("textbox", { name: "Review comment" });
      await expect(comment).toBeFocused();
      await comment.fill("Check retry defaults.");
      for (const control of [comment, pane.getByRole("button", { name: "Add", exact: true }), pane.getByRole("button", { name: "Cancel", exact: true })]) {
        const bounds = (await control.boundingBox())!;
        const paneBounds = (await pane.boundingBox())!;
        expect(bounds.x).toBeGreaterThanOrEqual(paneBounds.x);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(paneBounds.x + paneBounds.width);
      }
      await pane.screenshot({ path: info.outputPath(`narrow-${layout.toLowerCase()}.png`) });
      await pane.getByRole("button", { name: layout === "Split" ? "Cancel" : "Add", exact: true }).click();
      await expect(comment).toBeHidden();
    }
    await expect(pane.locator(".preview-annotations-bar")).toContainText("Check retry defaults.");
    const sessionTab = page.locator(".wb-pane .tab-btn.active[data-session-id]").first();
    const sessionId = await sessionTab.getAttribute("data-session-id");
    expect(sessionId).toBeTruthy();
    await pane.getByRole("button", { name: "To TUI", exact: true }).click();
    // xterm may soft-wrap the pasted path across rows in a narrow pane.
    await expect.poll(async () => (await readTerminalBuffer(page, sessionId!)).replace(/\s+/g, ""))
      .toContain(`@repo-core/${file}`);
    await pane.getByRole("button", { name: "Staged", exact: true }).click();
    await expect(viewer).toContainText("previousPolicy");
    await expect(viewer).not.toContainText("retryPolicy");
    await page.setViewportSize({ width: 2200, height: 900 });
    await page.locator('.repo-card[data-repo-path="repo-core"] [data-git-section="changes"] .tree-row', { hasText: catalog }).click();
    for (const stage of ["Unstaged", "Staged"]) {
      await pane.getByRole("button", { name: stage, exact: true }).click();
      for (const layout of ["Unified", "Split"]) {
        await pane.getByRole("button", { name: layout, exact: true }).click();
        const rows = viewer.locator(".cm-changedLine, .cm-deletedChunk .cm-deletedLine");
        const first = rows.filter({ hasText: "legacyRoute0 " });
        await expect.poll(async () => {
          const colors = await first.locator("span").evaluateAll(spans => spans.map(span => getComputedStyle(span).color));
          return new Set(colors).size;
        }).toBeGreaterThan(1);
        await expect(viewer.locator(".cm-inlineFragment")).toHaveCount(0);
        await pane.screenshot({ path: info.outputPath(`bulk-${stage.toLowerCase()}-${layout.toLowerCase()}.png`) });
        const scrollArea = pane.locator(".cm-diff-scroll");
        await scrollArea.evaluate(el => el.scrollTop = el.scrollHeight);
        await expect(rows.filter({ hasText: "legacyRoute95 " })).toBeInViewport();
        await scrollArea.evaluate(el => el.scrollTop = 0);
      }
    }
  } finally {
    execFileSync("git", ["restore", "--staged", "--", file, catalog], { cwd: repo });
    fs.unlinkSync(filePath);
    fs.unlinkSync(catalogPath);
  }
});
