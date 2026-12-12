import fs from "node:fs";
import path from "node:path";
import {
  ensureProjectRegistered,
  gotoHarbor,
  launchSessionAndWait,
  repoRoot,
  waitForTerminalText,
} from "./helpers/harborEnv";
import { expect, focusProject, launchShellInFocusedProject, test } from "./helpers/workbenchFixture";

test.describe("Harbor Preview, Editor, Search, and State Views", () => {
  test("lazily renders Mermaid sequences as inert images and preserves fallback and source", async ({
    page,
    wb,
  }) => {
    const { daemon, fixtures, vite } = wb;
    const fence = (text: string) => `\`\`\`mermaid\n${text}\n\`\`\``;
    const invalid = "sequenceDiagram\nnot a valid message";
    const unsupported = "flowchart TD\nA --> B";
    const directive = 'sequenceDiagram\n%%{init: {"securityLevel":"loose"}}%%\nA->>B: disabled';
    const probe = "https://diagram-resource.invalid/image.png";
    const valid = `sequenceDiagram\nClient->>Server: Request\nNote over Client: <img src="${probe}">\nServer-->>Client: Response`;
    const externalRequests: string[] = [];
    await page.route(`${probe}*`, (route) => {
      externalRequests.push(route.request().url());
      return route.abort();
    });
    const source = [invalid, valid, unsupported, directive].map(fence).join("\n\n");
    fs.writeFileSync(path.join(fixtures.alphaPath, "sequences.md"), source);
    const rendererRequests: string[] = [];
    page.on("request", (request) => {
      if (/sequencePreview|mermaid\.tiny/.test(request.url())) rendererRequests.push(request.url());
    });
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    await launchShellInFocusedProject(page);

    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    const preview = page.locator(".pane-preview");
    await expect(preview.locator(".markdown-preview")).toBeVisible();
    expect(rendererRequests).toEqual([]);
    await page.locator(".tree-row", { hasText: "sequences.md" }).click();
    const image = preview.getByRole("img", { name: "Mermaid sequence diagram" });
    await expect(image).toBeVisible();
    expect(rendererRequests.length).toBeGreaterThan(0);
    const diagram = await image.evaluate((img: HTMLImageElement) => {
      const svg = new DOMParser().parseFromString(
        decodeURIComponent(img.src.split(",").slice(1).join(",")),
        "image/svg+xml",
      );
      return {
        width: img.naturalWidth,
        labels: Array.from(svg.querySelectorAll("text"), (el) => el.textContent),
        messages: svg.querySelectorAll(".messageLine0, .messageLine1").length,
      };
    });
    expect(diagram.width).toBeGreaterThan(0);
    expect(diagram.labels).toEqual(
      expect.arrayContaining(["Client", "Server", "Request", "Response"]),
    );
    expect(diagram.messages).toBe(2);
    expect(externalRequests).toEqual([]);
    await expect(preview.locator(".markdown-preview svg, .markdown-preview iframe")).toHaveCount(0);
    await expect(preview.locator("pre code")).toHaveText([invalid, unsupported, directive]);
    await preview.getByRole("button", { name: "Source", exact: true }).click();
    await expect(preview.locator(".cm-line").first()).toBeVisible();
    await expect.poll(async () => (await preview.locator(".cm-line").allTextContents()).join("\n")).toBe(source);
    await preview.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(image).toBeVisible();
  });

  test("maximizing a single-column CSV preview hides the terminal and preserves quoted empty fields", async ({
    page,
    wb,
  }) => {
    const { daemon, fixtures, vite } = wb;
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    fs.writeFileSync(
      path.join(fixtures.alphaPath, "quoted-empty.csv"),
      'value\r\n""\r\n\r\nmiddle\n\n""',
    );
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    await launchShellInFocusedProject(page);

    const terminalId = await page
      .locator(".terminal-pane-wrap:visible")
      .first()
      .getAttribute("data-session-id");
    const terminal = page.locator(`.terminal-pane-wrap[data-session-id="${terminalId}"]`);
    await page.locator(".tree-row", { hasText: "quoted-empty.csv" }).click();
    const values = page.getByTestId("csv-table-viewer").locator("tbody tr td:last-child");
    await expect(values).toHaveText(["", "middle", ""]);
    await expect(terminal).toBeVisible();
    await expect(terminal).toHaveCSS("visibility", "visible");
    const preview = page.locator(".wb-pane.pane-preview");
    await preview.getByRole("button", { name: "Maximize current tab" }).click();
    await expect(terminal).toBeHidden();
    await expect(terminal).toHaveCSS("visibility", "hidden");
    await preview.getByRole("button", { name: "Restore layout" }).click();
    await expect(terminal).toBeVisible();
    await expect(terminal).toHaveCSS("visibility", "visible");
  });

  test("supports fold-only projects, state views/archive, terminal polish, and SSH target parser", async ({
    page,
    request,
    wb,
  }) => {
    const { daemon, fixtures, vite } = wb;
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await ensureProjectRegistered(daemon.url, fixtures.betaPath, "proj-beta");
    await gotoHarbor(page, vite.url);

    await focusProject(page, "proj-alpha");
    const alphaSid = await launchShellInFocusedProject(page);
    const secondSid = await launchSessionAndWait(page, () =>
      page.locator('button[title="New Shell in current directory"]').click(),
    );

    const alphaGroup = page.locator(".project-group", { hasText: "proj-alpha" });
    const alphaCard = alphaGroup.locator(".project-card");
    await page.locator(`.sidebar-session-row[data-session-id="${alphaSid}"]`).click();
    await expect(page.locator(`.terminal-pane-wrap[data-session-id="${alphaSid}"]`)).toBeVisible();
    await alphaCard.click();
    await expect(page.locator(`.sidebar-session-row[data-session-id="${alphaSid}"]`)).toBeHidden();
    await expect(page.locator(`.terminal-pane-wrap[data-session-id="${alphaSid}"]`)).toBeVisible();
    await alphaCard.click();
    await expect(page.locator(`.sidebar-session-row[data-session-id="${alphaSid}"]`)).toBeVisible();

    const allSessions = (await (await request.get(`${daemon.url}/api/sessions`)).json()) as Array<{
      id: string;
      facts: { generation: string };
    }>;
    const alphaGen = allSessions.find((s) => s.id === alphaSid)!.facts.generation;
    const secondGen = allSessions.find((s) => s.id === secondSid)!.facts.generation;
    expect(
      (
        await request.post(`${daemon.url}/api/hooks/agent`, {
          data: {
            session_id: alphaSid,
            generation: alphaGen,
            state: "approval",
            message: "Review wave4",
          },
        })
      ).ok(),
    ).toBeTruthy();
    expect(
      (
        await request.post(`${daemon.url}/api/hooks/agent`, {
          data: {
            session_id: secondSid,
            generation: secondGen,
            state: "ended",
            message: "Wave4 ready",
          },
        })
      ).ok(),
    ).toBeTruthy();

    const sidebar = page.locator('aside[aria-label="Projects and Sessions"]');
    await sidebar.getByRole("tab", { name: /^States/ }).click();
    await expect(
      sidebar.locator(`[data-state-group="needs_input"] [data-session-id="${alphaSid}"]`),
    ).toBeVisible();
    await expect(
      sidebar.locator(`[data-state-group="done"] [data-session-id="${secondSid}"]`),
    ).toBeVisible();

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

    await sidebar.locator(`.sidebar-session-row[data-session-id="${alphaSid}"]`).click();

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

    await page.locator('button[title="Create Project"]').click();
    const addModal = page.locator(".modal");
    await addModal.getByRole("button", { name: "Remote SSH", exact: true }).click();
    await addModal
      .locator("#project-ssh-host")
      .fill("ssh -p 2222 ubuntu@10.0.0.5 -i ~/.ssh/id_ed25519");
    await expect(addModal.locator(".ssh-parsed-box")).toContainText("ubuntu@10.0.0.5:2222");
    await expect(addModal.locator(".ssh-parsed-box")).toContainText("~/.ssh/id_ed25519");
    await addModal.getByRole("button", { name: "Cancel", exact: true }).click();
  });

  test("supports Quick Open, multi-tab preview, search, JSON/CSV/PDF/video previews, shortcuts, and semantic icons", async ({
    page,
    request,
    wb,
  }) => {
    const { daemon, fixtures, vite } = wb;

    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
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
      "metric,value,unit\nlatency,12.4,ms\n" +
        "short\n".repeat(199) +
        ",".repeat(50) +
        "late-field," +
        ",".repeat(2000),
    );
    fs.writeFileSync(
      path.join(fixtures.alphaPath, "sample.pdf"),
      "%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n",
    );
    fs.copyFileSync(
      path.join(repoRoot, "tests/e2e/fixtures/clip.mp4"),
      path.join(fixtures.alphaPath, "clip.mp4"),
    );
    const libPath = path.join(fixtures.alphaPath, "repo-core", "src", "lib.rs");
    fs.writeFileSync(
      libPath,
      `${fs.readFileSync(libPath, "utf8").replace("    42", "    43")}\npub fn wave4_marker() -> &'static str { "wave4-search-token" }\n`,
    );

    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    const alphaSid = await launchShellInFocusedProject(page);
    const targetSid = await launchSessionAndWait(page, () =>
      page.locator('button[title="New Shell in current directory"]').click(),
    );
    const sidebar = page.locator('aside[aria-label="Projects and Sessions"]');
    await sidebar.locator(`.sidebar-session-row[data-session-id="${alphaSid}"]`).click();

    await page.keyboard.press("Control+Shift+O");
    const quickModal = page.locator(".quick-open-modal");
    await expect(quickModal).toBeVisible();
    await quickModal.locator('input[aria-label="Quick open file"]').fill("repo-core/src/lib.rs");
    await quickModal.locator(".cmd-item", { hasText: "repo-core/src/lib.rs" }).first().click();

    const preview = page.locator(".pane-preview");
    await expect(preview).toBeVisible();
    await expect(preview.locator('[data-testid="cm-code-viewer"]')).toBeVisible();
    await expect(preview).toContainText("wave4_marker");
    await expect(preview.locator('.code-line[data-git-change="added"]').first()).toBeVisible();
    await preview.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(preview.locator('[data-testid="cm-editor-host"]')).toBeVisible();
    await expect(preview.locator('.cm-git-gutter [data-git-change="added"]').first()).toBeVisible();
    await preview.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(preview.locator('[data-testid="cm-editor-host"]')).toBeHidden();

    await page.keyboard.press("Control+Shift+O");
    await quickModal.locator('input[aria-label="Quick open file"]').fill("README.md");
    await quickModal.locator(".cmd-item", { hasText: "README.md" }).first().click();
    await expect(page.locator(".wb-pane")).toHaveCount(2);
    await expect(page.locator(".wb-pane .wb-tab-preview")).toHaveCount(2);

    await page.locator(".wb-pane .wb-tab-preview", { hasText: "lib.rs" }).click();
    await expect(preview).toContainText("wave4_marker");

    await page.keyboard.press("Control+Shift+p");
    await expect(quickModal).toBeVisible();
    await quickModal.locator('input[aria-label="Search workspace text"]').fill("wave4-search-token");
    await quickModal.locator(".cmd-item", { hasText: "repo-core/src/lib.rs" }).first().click();
    await expect(preview.locator(".code-line.selected")).toContainText("wave4-search-token");

    await page.keyboard.press("Control+Shift+O");
    await quickModal.locator('input[aria-label="Quick open file"]').fill("config.json");
    await quickModal.locator(".cmd-item", { hasText: "config.json" }).first().click();
    await expect(preview.locator('[data-testid="json-tree-viewer"]')).toBeVisible();
    await expect(preview.locator('[data-testid="json-tree-viewer"]')).toContainText("harbor");
    await preview.getByRole("button", { name: "Source", exact: true }).click();
    await expect(preview.locator(".code-viewer")).toContainText('"splitDiff": true');

    await page.keyboard.press("Control+Shift+O");
    await quickModal.locator('input[aria-label="Quick open file"]').fill("notes.cpp");
    await quickModal.locator(".cmd-item", { hasText: "notes.cpp" }).first().click();
    await expect(preview.locator('[data-testid="cm-code-viewer"]')).toBeVisible();
    await expect(preview).toContainText("iostream");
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
    const csv = preview.locator('[data-testid="csv-table-viewer"]');
    await expect(csv).toBeVisible();
    await expect(csv).toContainText("latency");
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
    await video.evaluate((el: HTMLVideoElement) => {
      el.pause();
      el.currentTime = 1;
    });
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.paused && !el.seeking && el.currentTime === 1))
      .toBe(true);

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

  test("supports split diff preview, review annotations, CodeMirror inline edit/save, and TODO checklist", async ({
    page,
    wb,
  }) => {
    const { daemon, fixtures, vite } = wb;
    const libPath = path.join(fixtures.alphaPath, "repo-core", "src", "lib.rs");
    fs.writeFileSync(
      libPath,
      `${fs.readFileSync(libPath, "utf8").replace("    42", "    43")}\npub fn wave4_marker() -> &'static str { "wave4-search-token" }\n`,
    );
    fs.writeFileSync(
      path.join(fixtures.alphaPath, "TODO.md"),
      "# Sprint\n\n- [ ] Verify Phase 1.5 TODO toggle\n",
      "utf8",
    );
    const nestedTodo = "repo-core/src/TODO-release-checklist-for-the-next-workbench-version.md";
    fs.writeFileSync(path.join(fixtures.alphaPath, nestedTodo), "- [ ] Verify release candidate\n");

    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await gotoHarbor(page, vite.url);
    await focusProject(page, "proj-alpha");
    const alphaSid = await launchShellInFocusedProject(page);

    await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
    const repoCoreCard = page.locator('.repo-card[data-repo-path="repo-core"]');
    await repoCoreCard.locator('[data-git-section="changes"] .tree-row', { hasText: "src/lib.rs" }).click();
    const preview = page.locator(".pane-preview");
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

    await page.locator(".seg-tabs button", { hasText: /^Files$/ }).click();
    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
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
    await page.locator(".todo-panel-head .mini-toggle-btn").click();
    await expect(todoRow).toBeVisible();
    await todoRow.locator('button[aria-label^="Send TODO"]').click();
    await waitForTerminalText(page, alphaSid, "@TODO.md#L3");
  });
});
