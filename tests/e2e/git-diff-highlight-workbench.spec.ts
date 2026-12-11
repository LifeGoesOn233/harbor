import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  ensureProjectRegistered,
  gotoHarbor,
  readTerminalBuffer,
} from "./helpers/harborEnv";
import { expect, focusProject, launchShellInFocusedProject, test } from "./helpers/workbenchFixture";

test("Git diff retains syntax across whole-line changes and isolates word replacements", async ({
  page,
  wb,
}, info) => {
  const { daemon, fixtures, vite } = wb;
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

  fs.writeFileSync(catalogPath, [...readPolicy, ...defaults, ""].join("\n"));
  fs.writeFileSync(filePath, [...readPolicy, mode("push"), ...defaults, ...added, ""].join("\n"));
  await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
  await page.setViewportSize({ width: 2200, height: 900 });
  await gotoHarbor(page, vite.url);
  await focusProject(page, "proj-alpha");
  await launchShellInFocusedProject(page);

  await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
  await page
    .locator('.repo-card[data-repo-path="repo-core"] [data-git-section="changes"] .tree-row', { hasText: file })
    .click();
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
      const colors = await marks.evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor));
      expect(colors.every((color) => (color === "rgba(0, 0, 0, 0)") === whole)).toBe(true);
      if (whole) {
        await expect
          .poll(async () => {
            const c = await row.locator("span").evaluateAll((els) => els.map((el) => getComputedStyle(el).color));
            return new Set(c).size;
          })
          .toBeGreaterThan(1);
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
    for (const control of [
      comment,
      pane.getByRole("button", { name: "Add", exact: true }),
      pane.getByRole("button", { name: "Cancel", exact: true }),
    ]) {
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
  await expect
    .poll(async () => (await readTerminalBuffer(page, sessionId!)).replace(/\s+/g, ""))
    .toContain(`@repo-core/${file}`);
  await pane.getByRole("button", { name: "Staged", exact: true }).click();
  await expect(viewer).toContainText("previousPolicy");
  await expect(viewer).not.toContainText("retryPolicy");
  await page.setViewportSize({ width: 2200, height: 900 });
  await page
    .locator('.repo-card[data-repo-path="repo-core"] [data-git-section="changes"] .tree-row', { hasText: catalog })
    .click();
  for (const stage of ["Unstaged", "Staged"]) {
    await pane.getByRole("button", { name: stage, exact: true }).click();
    for (const layout of ["Unified", "Split"]) {
      await pane.getByRole("button", { name: layout, exact: true }).click();
      const rows = viewer.locator(".cm-changedLine, .cm-deletedChunk .cm-deletedLine");
      const first = rows.filter({ hasText: "legacyRoute0 " });
      await expect
        .poll(async () => {
          const colors = await first.locator("span").evaluateAll((spans) => spans.map((span) => getComputedStyle(span).color));
          return new Set(colors).size;
        })
        .toBeGreaterThan(1);
      await expect(viewer.locator(".cm-inlineFragment")).toHaveCount(0);
      await pane.screenshot({ path: info.outputPath(`bulk-${stage.toLowerCase()}-${layout.toLowerCase()}.png`) });
      const scrollArea = pane.locator(".cm-diff-scroll");
      await scrollArea.evaluate((el) => (el.scrollTop = el.scrollHeight));
      await expect(rows.filter({ hasText: "legacyRoute95 " })).toBeInViewport();
      await scrollArea.evaluate((el) => (el.scrollTop = 0));
    }
  }
});
