import { expect, test, type Locator } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import {
  createTempFixtures, ensureProjectRegistered, findFreePort, gotoHarbor, launchSessionAndWait,
  startIsolatedDaemon, startIsolatedVite, typeInActiveTerminal,
  type RunningDaemon, type RunningVite,
} from "./helpers/harborEnv";

async function geometry(pane: Locator) {
  return pane.evaluate((root) => {
    const box = (el: Element) => el.getBoundingClientRect().toJSON();
    const screen = root.querySelector(".xterm-screen")!;
    const cursor = screen.querySelector(".xterm-cursor")!;
    const textarea = root.querySelector("textarea")!;
    const preedit = root.querySelector(".composition-view")!;
    const text = document.createRange();
    text.selectNodeContents(preedit);
    const ancestors = [];
    for (let el: Element | null = preedit; el; el = el.parentElement) {
      ancestors.push({ element: el.className || el.tagName, scrollLeft: el.scrollLeft });
    }
    return {
      viewport: [innerWidth, innerHeight], dpr: devicePixelRatio,
      fontFamily: getComputedStyle(cursor).fontFamily, fontSize: getComputedStyle(cursor).fontSize,
      pane: box(root), screen: box(screen), cursor: box(cursor),
      textarea: box(textarea), textareaScrollLeft: textarea.scrollLeft, focused: textarea === document.activeElement,
      preedit: box(preedit), preeditText: preedit.textContent, preeditInk: text.getBoundingClientRect().toJSON(), ancestors,
    };
  });
}

test("ime-right-edge commits exactly once through a local PTY", async ({ page, browser }, info) => {
  const fixture = createTempFixtures();
  let daemon: RunningDaemon | undefined;
  let vite: RunningVite | undefined;
  const preedit = "zhongwen";
  const committed = "中文";
  try {
    // This foreground PTY reader saves the kernel-delivered line, including its delimiter.
    fs.writeFileSync(path.join(fixture.alphaPath, "ime_probe.py"), `import os, sys
from pathlib import Path
cols, rows = os.get_terminal_size(0)
print('IME_READY_%dx%d' % (cols, rows), flush=True)
sys.stdout.write('.' * (cols - 2))
sys.stdout.flush()
Path('ime-input.bin').write_bytes(sys.stdin.buffer.readline())
`);
    daemon = await startIsolatedDaemon({ port: await findFreePort(), dataDir: fixture.dataDir });
    vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: daemon.url });
    await ensureProjectRegistered(daemon.url, fixture.alphaPath, "proj-alpha");
    await page.addInitScript(() => localStorage.setItem("harbor:appearance:v1", JSON.stringify({
      schemaVersion: 2, terminalFontFamily: "DejaVu Sans Mono", terminalFontSize: 14,
      terminalCursorBlink: false, terminalRenderer: "dom",
    })));
    await gotoHarbor(page, vite.url);
    await page.locator(".project-card", { hasText: "proj-alpha" }).click();
    const id = await launchSessionAndWait(page, () => page.locator(".agent-stage-body")
      .getByRole("button", { name: "Shell", exact: true }).click());
    const pane = page.locator(`.terminal-pane-wrap[data-session-id="${id}"]`);
    await typeInActiveTerminal(page, "python3 ime_probe.py", id);
    await expect(pane.locator(".xterm-rows")).toContainText(/IME_READY_\d+x\d+/);
    const marker = await pane.locator(".xterm-rows").innerText();
    const size = /IME_READY_(\d+)x(\d+)/.exec(marker);
    expect(size, "kernel-reported PTY size").toBeTruthy();
    const [cols, rows] = size!.slice(1).map(Number);
    const frame = async (name: string) => {
      const data = await geometry(pane);
      await page.screenshot({ path: info.outputPath(`${name}.png`) });
      fs.writeFileSync(info.outputPath(`${name}.json`), JSON.stringify(data, null, 2));
      return data;
    };
    const before = await frame("pre");
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: preedit, selectionStart: preedit.length, selectionEnd: preedit.length });
    const view = pane.locator(".composition-view");
    await expect(view).toHaveText(preedit);
    await expect(view).toBeVisible();
    const during = await frame("during");
    await cdp.send("Input.insertText", { text: committed });
    await expect(view).toBeHidden();
    // Let xterm finish the composition render even if the commit itself loses a character.
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const after = await frame("post");
    await page.keyboard.press("Enter");
    const received = path.join(fixture.alphaPath, "ime-input.bin");
    await expect.poll(() => fs.existsSync(received)).toBe(true);
    const bytes = fs.readFileSync(received);
    const cellWidth = before.screen.width / cols;
    const cursorColumn = Math.round((before.cursor.x - before.screen.x) / cellWidth) + 1;
    fs.writeFileSync(info.outputPath("result.json"), JSON.stringify({
      driver: "Chromium CDP composition", nativeImeTested: false, browser: browser.version(),
      cols, rows, cursorColumn, preedit, committed, receivedHex: bytes.toString("hex"), received: bytes.toString(),
    }, null, 2));
    expect.soft(bytes).toEqual(Buffer.from(`${committed}\n`));
    expect.soft(cursorColumn, "fixed one-based cursor column at 1440×900 and DPR 1").toBe(93);
    expect.soft(cursorColumn).toBe(cols - 1);
    expect.soft(before.focused && during.focused && after.focused).toBe(true);
    expect.soft(during.preeditInk.right, "preedit text fits the pane").toBeLessThanOrEqual(during.pane.right + 1);
    for (const snapshot of [during, after]) {
      expect.soft(snapshot.ancestors.map(a => a.scrollLeft), "composition must preserve horizontal scroll")
        .toEqual(before.ancestors.map(a => a.scrollLeft));
    }
  } finally {
    await vite?.stop();
    await daemon?.stop();
    fixture.cleanup();
  }
});
