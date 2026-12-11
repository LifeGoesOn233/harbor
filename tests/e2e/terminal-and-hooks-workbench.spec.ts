import fs from "node:fs";
import path from "node:path";
import {
  ensureProjectRegistered,
  gotoHarbor,
  launchSessionAndWait,
  typeInActiveTerminal,
  waitForTerminalText,
} from "./helpers/harborEnv";
import { expect, focusProject, launchShellInFocusedProject, test } from "./helpers/workbenchFixture";

test.describe("Harbor Terminal Links, Hooks, and Git Actions", () => {
  test("updates status lights via L1/L2 hooks, runs local commands, and supports Stop -> Restart", async ({
    page,
    wb,
  }) => {
    const { daemon, fixtures, harborCliPath, vite } = wb;
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");

    const sessionId = await launchShellInFocusedProject(page);
    await typeInActiveTerminal(page, "echo HARBOR_HOOK_READY", sessionId);
    await waitForTerminalText(page, sessionId, "HARBOR_HOOK_READY");

    const sidebarRow = page.locator(`.sidebar-session-row[data-session-id="${sessionId}"]`);
    const tabBtn = page.locator(`.tab-btn[data-session-id="${sessionId}"]`);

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

    await typeInActiveTerminal(page, "printf '\\033]7501;state=done;msg=E2E+Done\\007'", sessionId);
    await expect(sidebarRow).toHaveAttribute("data-session-state", "done");
    await expect(tabBtn).toHaveAttribute("data-session-state", "done");
    await expect(sidebarRow.locator(".dot-done")).toBeVisible();
    await expect(sidebarRow.locator('[data-state-glyph="done"]')).toBeVisible();
    const doneGlyphColor = await sidebarRow
      .locator(".dot-done")
      .evaluate((el) => getComputedStyle(el).color);
    expect(doneGlyphColor).not.toBe(warnGlyphColor);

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

  test("a TUI receives ordinary clicks but not the Ctrl-click used to open a link", async ({
    page,
    wb,
  }) => {
    const { daemon, fixtures, vite } = wb;
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    const sid = await launchShellInFocusedProject(page);

    const opened: string[] = [];
    await page.exposeFunction("recordOpen", (url: string) => opened.push(url));
    await page.evaluate(() => {
      window.open = (url) => {
        void (window as unknown as { recordOpen(url: string): void }).recordOpen(String(url));
        return null;
      };
    });
    const inputLog = `mouse-${sid}.log`;
    const url = "https://example.org/guide";
    // A raw foreground process enables the same VT mouse protocol as a TUI.
    await typeInActiveTerminal(
      page,
      `stty raw -echo; printf '\\033[?1000h\\033[?1006h\\033[2J\\033[H${url}    READY'; cat > ${inputLog}`,
      sid,
    );
    const pane = page.locator(`.terminal-pane-wrap[data-session-id="${sid}"]`);
    await expect(pane.locator(".xterm.enable-mouse-events")).toBeVisible();
    const box = (await pane.locator(".xterm-screen").boundingBox())!;
    const x = box.x + 24;
    const y = box.y + 8;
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
    expect(captured()).toMatch(/^\x1b\[<0;(\d+);1M\x1b\[<0;\1;1m\x1b\[<16;(\d+);1M\x1b\[<16;\2;1mEND$/);
    expect(opened).toEqual([url]);
  });

  test("deduplicates overlapping OSC 8 Ctrl+Click links, constrains/zooms Markdown images, and drives multi-repo Git actions", async ({
    page,
    wb,
  }) => {
    const { daemon, fixtures, vite } = wb;
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");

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
    const sessionId = await launchShellInFocusedProject(page);
    const pane = page.locator(`.terminal-pane-wrap[data-session-id="${sessionId}"]`);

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

      const selection = pane.locator(".xterm-selection > div");
      const box = (await pane.locator(".xterm-screen").boundingBox())!;
      const x = box.x + 16;
      const y = box.y + 8;
      await page.mouse.move(x + 80, y + 18, { steps: 6 });
      await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      await expect(selection, "hover after Ctrl+Click must not drag-select").toHaveCount(0);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 55, y, { steps: 5 });
      await page.mouse.up();
      await expect(selection.first()).toBeVisible();
    }
    page.off("request", onReq);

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

    await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
    const repoUiCard = page.locator('.repo-card[data-repo-path="repo-ui"]');
    const repoCoreCard = page.locator('.repo-card[data-repo-path="repo-core"]');
    await expect(repoUiCard.locator(".repo-name")).toHaveText("repo-ui");
    await expect(repoCoreCard.locator(".repo-name")).toHaveText("repo-core");

    await repoUiCard.locator(".repo-header-row").click();
    const initCommitBtn = repoUiCard.locator(".git-commit-row", { hasText: "initial" });
    await expect(initCommitBtn).toBeVisible();
    await initCommitBtn.click();
    await expect(preview).toContainText("uiVersion = 1");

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

    await repoCoreCard.locator(".repo-branch-pill").click();
    await expect(repoCoreCard.locator(".git-branch-popover")).toBeVisible();
    await repoCoreCard
      .locator('.git-branch-popover input[placeholder="New branch name…"]')
      .fill("feat/e2e-branch");
    await repoCoreCard.locator(".git-branch-popover").getByRole("button", { name: "Create" }).click();
    await expect(repoCoreCard.locator(".repo-branch-pill")).toContainText("feat/e2e-branch");
  });
});
