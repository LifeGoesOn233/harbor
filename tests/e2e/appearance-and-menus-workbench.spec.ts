import { ensureProjectRegistered, gotoHarbor } from "./helpers/harborEnv";
import { expect, focusProject, launchShellInFocusedProject, test } from "./helpers/workbenchFixture";

test.describe("Harbor Appearance and Menus", () => {
  test("context menu action icons align across project, session and terminal", async ({ page, wb }, info) => {
    await ensureProjectRegistered(wb.daemon.url, wb.fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, wb.vite.url);
    await focusProject(page, "proj-alpha");
    await launchShellInFocusedProject(page);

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

    const created = await page.request.post(`${wb.daemon.url}/api/sessions`, { data: {
      project_id: await group.locator(".project-card").getAttribute("data-project-id"),
      node: { kind: "local" }, root_path: wb.fixtures.alphaPath, preset_id: "shell", title: "Inactive target", cols: 80, rows: 24,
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
      await page.request.delete(`${wb.daemon.url}/api/sessions/${id}`);
    }
  });

  test("workbench font family and size preview, persist and reset independently of terminal, code and zoom", async ({ page, wb }, info) => {
    await ensureProjectRegistered(wb.daemon.url, wb.fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, wb.vite.url);
    await focusProject(page, "proj-alpha");
    await launchShellInFocusedProject(page);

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

  test("solid focus indicators follow the selected split pane", async ({ page, wb }, info) => {
    await ensureProjectRegistered(wb.daemon.url, wb.fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, wb.vite.url);
    await focusProject(page, "proj-alpha");
    await launchShellInFocusedProject(page);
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

  test("tab context menu anchors to a split preview and stays inside the viewport", async ({ page, wb }, info) => {
    await ensureProjectRegistered(wb.daemon.url, wb.fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, wb.vite.url);
    await focusProject(page, "proj-alpha");
    await launchShellInFocusedProject(page);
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
});
