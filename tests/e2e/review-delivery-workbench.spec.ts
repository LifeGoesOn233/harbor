import { expect, test, type Page, type Locator } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import {
  createTempFixtures, ensureProjectRegistered, findFreePort, gotoHarbor, launchSessionAndWait,
  startIsolatedDaemon, startIsolatedVite, typeInActiveTerminal,
  type RunningDaemon, type RunningVite, type TempFixtures,
} from "./helpers/harborEnv";

let fixtures: TempFixtures;
let daemon: RunningDaemon;
let vite: RunningVite;

// Capture stdin after the PTY line discipline, including bracketed-paste framing.
async function recordSession(page: Page, launch: Locator, name: string) {
  const id = await launchSessionAndWait(page, () => launch.click());
  const file = path.join(fixtures.alphaPath, `.${name}.input`);
  await typeInActiveTerminal(page, `stty raw -echo && exec cat > .${name}.input`, id);
  await expect.poll(() => fs.existsSync(file)).toBe(true);
  return { id, received: () => fs.readFileSync(file, "utf8") };
}

function paste(text: string) {
  return `\x1b[200~${text}\x1b[201~`;
}

test.beforeEach(async ({ page }) => {
  fixtures = createTempFixtures();
  fs.writeFileSync(path.join(fixtures.alphaPath, "review.ts"), "  // one  \n// two\n// three\n// four\n// five\n// six\n");
  daemon = await startIsolatedDaemon({ port: await findFreePort(), dataDir: fixtures.dataDir });
  vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: daemon.url });
  await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "review-project");
  await gotoHarbor(page, vite.url);
  await page.locator(".project-card", { hasText: "review-project" }).click();
});

test.afterEach(async () => {
  await vite?.stop();
  await daemon?.stop();
  fixtures?.cleanup();
});

const firstShell = (page: Page) => page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true });

async function openSource(page: Page) {
  await page.locator(".tree-row", { hasText: "review.ts" }).click();
  const preview = page.locator(".pane-preview");
  await expect(preview.getByTestId("cm-code-viewer")).toBeVisible();
  return preview;
}

test("rejected review paste preserves both annotations and retry delivers them once", async ({ page }) => {
  const shell = await recordSession(page, firstShell(page), "review");
  const preview = await openSource(page);
  const comments = ["Clarify name", "Add example"];
  for (const [index, comment] of comments.entries()) {
    await preview.locator("button.code-ln", { hasText: new RegExp(`^${index + 1}$`) }).click();
    await preview.getByRole("button", { name: "Annotate", exact: true }).click();
    const composer = preview.locator(".annotation-composer");
    await composer.locator("input").fill(comment);
    await composer.getByRole("button", { name: "Add", exact: true }).click();
  }
  const endpoint = `/api/sessions/${shell.id}/paste`;
  await page.route(`**${endpoint}`, route => route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({ message: "Review delivery unavailable" }),
  }), { times: 1 });
  const send = preview.getByRole("button", { name: "Send Review (2) to TUI" });
  const [failure] = await Promise.all([page.waitForResponse(r => r.url().endsWith(endpoint)), send.click()]);
  expect(failure.status()).toBe(503);
  await expect(preview.getByRole("alert")).toContainText("Review delivery unavailable");
  await expect(preview.getByRole("alert")).toContainText("Review delivery unavailable");
  const items = preview.locator(".preview-annotation-item");
  for (const [index, comment] of comments.entries()) {
    await expect(items.nth(index)).toContainText(`@review.ts#L${index + 1}`);
    await expect(items.nth(index)).toContainText(comment);
  }
  expect(shell.received()).toBe("");
  await send.click();
  await expect.poll(shell.received).toBe(paste("Review comments:\n- @review.ts#L1: Clarify name\n- @review.ts#L2: Add example\n"));
  await expect(items).toHaveCount(0);
});

test("dragged and keyboard source ranges reach only the toolbar and context menu targets", async ({ page }) => {
  const active = await recordSession(page, firstShell(page), "active");
  const other = await recordSession(page, page.locator('button[title="New Shell in current directory"]'), "other");
  await page.locator(`.sidebar-session-row[data-session-id="${active.id}"]`).click();
  const preview = await openSource(page);
  const menu = page.getByRole("menu", { name: "Send to Session Menu" });
  const lines = preview.getByTestId("cm-code-viewer").locator(".cm-content .cm-line");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await preview.locator("button.code-ln", { hasText: /^1$/ }).click();
  await lines.first().click({ button: "right" });
  await expect(menu.locator(`[data-send-session-id="${other.id}"]`).getByRole("img", { name: "Running" })).toBeVisible();
  await menu.getByRole("button", { name: "Copy Selected Text" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("  // one  ");
  await lines.first().click({ button: "right" });
  await menu.getByRole("button", { name: "Send code snippet" }).click();
  const snippetPaste = paste("@review.ts#L1\n```ts\n  // one  \n```\n");
  await expect.poll(active.received).toBe(snippetPaste);
  await lines.nth(1).dragTo(lines.nth(2), { sourcePosition: { x: 2, y: 8 }, targetPosition: { x: 25, y: 8 } });
  await preview.locator(".wb-pane-header").getByRole("button", { name: "To TUI", exact: true }).click();
  const toolbarPaste = snippetPaste + paste("@review.ts#L2-L3 ");
  await expect.poll(active.received).toBe(toolbarPaste);
  expect(other.received()).toBe("");

  await lines.nth(3).click({ position: { x: 2, y: 8 } });
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  await lines.nth(3).click({ button: "right", position: { x: 14, y: 8 } });
  await expect(menu.locator(".ctx-menu-header")).toHaveText("@review.ts#L4-L5");
  await menu.locator(`[data-send-session-id="${other.id}"]`).click();
  await expect.poll(other.received).toBe(paste("@review.ts#L4-L5 "));
  expect(active.received()).toBe(toolbarPaste);
});
