import {
  assertNoHorizontalOverflow,
  ensureProjectRegistered,
  gotoHarbor,
  launchSessionAndWait,
  typeInActiveTerminal,
  waitForTerminalText,
} from "./helpers/harborEnv";
import {
  expect,
  focusProject,
  launchShellInFocusedProject,
  test,
  togglePreviewViaPalette,
} from "./helpers/workbenchFixture";

test.describe("Harbor Layout and Sessions", () => {
  test("creates project, launches session, inspects files & git diff, and preserves layout bounds", async ({
    page,
    wb,
  }) => {
    const { fixtures, vite } = wb;
    await gotoHarbor(page, vite.url);
    await expect(page.locator(".daemon-pill")).toContainText("daemon v");

    await page.locator('button[title="Create Project"]').click();
    await page.fill("#project-path", fixtures.alphaPath);
    await page.fill("#project-name", "proj-alpha");
    await page
      .locator(".modal")
      .getByRole("button", { name: "Create Project", exact: true })
      .click();
    await expect(page.locator(".project-card", { hasText: "proj-alpha" })).toBeVisible();

    await page.locator('button[title="Create Project"]').click();
    await page.fill("#project-path", fixtures.betaPath);
    await page.fill("#project-name", "proj-beta");
    await page
      .locator(".modal")
      .getByRole("button", { name: "Create Project", exact: true })
      .click();
    await expect(page.locator(".project-card", { hasText: "proj-beta" })).toBeVisible();

    await page.locator(".project-card", { hasText: "proj-alpha" }).click();
    await launchSessionAndWait(page, () =>
      page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
    );

    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    const preview = page.locator(".pane-preview");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Line 1: Harbor E2E Alpha");

    await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
    const repoCoreCard = page.locator(".repo-card", { hasText: "repo-core" });
    await expect(repoCoreCard).toBeVisible();
    await repoCoreCard.locator(".tree-row", { hasText: "src/lib.rs" }).click();
    await expect(preview).toContainText("e2e-unstaged-change");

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

    await togglePreviewViaPalette(page);
    await expect(preview).toBeHidden();
    await togglePreviewViaPalette(page);
    await expect(preview).toBeVisible();
    await assertNoHorizontalOverflow(page);
  });

  test("preserves terminal keep-alive across project switches, split view, and Preview To TUI paste", async ({
    page,
    wb,
  }) => {
    const { daemon, fixtures, vite } = wb;
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await ensureProjectRegistered(daemon.url, fixtures.betaPath, "proj-beta");
    await gotoHarbor(page, vite.url);

    await focusProject(page, "proj-alpha");
    const alphaSessionId = await launchShellInFocusedProject(page);
    const alphaPane = page.locator(`.terminal-pane-wrap[data-session-id="${alphaSessionId}"]`);

    await typeInActiveTerminal(page, "echo HARBOR_ALPHA_KEEPALIVE_101", alphaSessionId);
    await waitForTerminalText(page, alphaSessionId, "HARBOR_ALPHA_KEEPALIVE_101");

    await page.locator(".seg-tabs button", { hasText: /^Files$/ }).click();
    await page.locator(".tree-row", { hasText: "README.md" }).first().click();
    const preview = page.locator(".pane-preview");
    await expect(preview.locator(".markdown-preview")).toContainText("Line 1: Harbor E2E Alpha");
    await expect(preview.locator(".preview-toolbar")).toHaveCount(0);
    await expect(preview.locator(".wb-pane-header").getByRole("button", { name: "To TUI" })).toBeVisible();

    const readmeTabBtn = preview.locator(".wb-pane-tabs .wb-tab-preview", { hasText: "README.md" });
    await expect(readmeTabBtn).toHaveAttribute("data-tab-preview", "true");

    await page.locator(".tree-row", { hasText: ".harbor.toml" }).first().click();
    await expect(preview.locator(".wb-tab-preview")).toHaveCount(1);
    const tomlTabBtn = preview.locator(".wb-pane-tabs .wb-tab-preview", { hasText: ".harbor.toml" });
    await expect(tomlTabBtn).toHaveAttribute("data-tab-preview", "true");

    await page.locator(".tree-row", { hasText: "README.md" }).first().dblclick();
    await expect(readmeTabBtn).toHaveAttribute("data-tab-preview", "false");
    await page.locator(".tree-row", { hasText: ".harbor.toml" }).first().click();
    await expect(preview.locator(".wb-tab-preview")).toHaveCount(2);
    await expect(readmeTabBtn).toHaveAttribute("data-tab-preview", "false");
    await expect(tomlTabBtn).toHaveAttribute("data-tab-preview", "true");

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

    await focusProject(page, "proj-beta");
    const betaSessionId = await launchShellInFocusedProject(page);
    expect(betaSessionId).not.toBe(alphaSessionId);

    await typeInActiveTerminal(page, "echo HARBOR_BETA_202", betaSessionId);
    await waitForTerminalText(page, betaSessionId, "HARBOR_BETA_202");
    await expect(preview).toBeHidden();
    await expect(page.locator(`.wb-pane .tab-btn[data-session-id="${alphaSessionId}"]`)).toBeHidden();

    const alphaSidebarRow = page.locator(`.sidebar-session-row[data-session-id="${alphaSessionId}"]`);
    await alphaSidebarRow.click();
    await expect(
      page.locator(`.terminal-pane-wrap[data-session-id="${alphaSessionId}"]`),
    ).toBeVisible();
    await waitForTerminalText(page, alphaSessionId, "HARBOR_ALPHA_KEEPALIVE_101");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Line 1: Harbor E2E Alpha");
    await expect(preview.locator(".code-line.selected")).toHaveCount(3);

    await preview.locator(".wb-tab-preview.active .tab-close-btn").click();
    await expect(preview).toBeHidden();
    await togglePreviewViaPalette(page);
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Line 1: Harbor E2E Alpha");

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
      await expect(selectedLines).toHaveCount(1);
      await expect(selectedLines).toHaveAttribute("data-line", "5");
    }

    const secondAlphaId = await launchSessionAndWait(page, () =>
      page.locator('button[title="New Shell in current directory"]').click(),
    );
    expect(secondAlphaId).not.toBe(alphaSessionId);

    const alphaTabBtn = page.locator(`.wb-pane .tab-btn[data-session-id="${alphaSessionId}"]`);
    const secondTabBtn = page.locator(`.wb-pane .tab-btn[data-session-id="${secondAlphaId}"]`);
    const secondSidebarRow = page.locator(`.sidebar-session-row[data-session-id="${secondAlphaId}"]`);

    await alphaTabBtn.locator('button[aria-label^="Close tab "]').click();
    await expect(alphaTabBtn).toBeHidden();
    await expect(alphaSidebarRow).toBeVisible();
    await expect(alphaSidebarRow).not.toHaveAttribute("data-session-state", "stopped");
    await secondTabBtn.locator('button[aria-label^="Close tab "]').click();
    await expect(secondTabBtn).toBeHidden();

    await alphaSidebarRow.click();
    await expect(alphaTabBtn).toHaveAttribute("data-tab-preview", "true");
    await waitForTerminalText(page, alphaSessionId, "LINKREADY");

    await secondSidebarRow.click();
    await expect(alphaTabBtn).toBeHidden();
    await expect(secondTabBtn).toHaveAttribute("data-tab-preview", "true");

    await secondSidebarRow.dblclick();
    await expect(secondTabBtn).toHaveAttribute("data-tab-preview", "false");
    await alphaSidebarRow.click();
    await expect(secondTabBtn).toBeVisible();
    await expect(alphaTabBtn).toHaveAttribute("data-tab-preview", "true");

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

    await alphaTermPane.locator('button[aria-label="Split Right"]').click();
    await expect(page.locator('.wb-split[data-split-direction="horizontal"]').first()).toBeVisible();
    await assertNoHorizontalOverflow(page);
  });

  test("pins/renames projects and sessions persistently, searches terminal, splits vertically, maximizes stage, and jumps to approval", async ({
    page,
    request,
    wb,
  }) => {
    const { daemon, fixtures, vite } = wb;
    await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
    await ensureProjectRegistered(daemon.url, fixtures.betaPath, "proj-beta");
    await gotoHarbor(page, vite.url);

    const betaCard = page.locator(".project-card", { hasText: "proj-beta" });
    await betaCard.hover();
    await betaCard.locator('button[aria-label="Pin proj-beta"]').click();
    await expect(page.locator(".project-card").first()).toContainText("proj-beta");

    await page.locator(".project-card").first().hover();
    await page.locator(".project-card").first().locator('button[aria-label="Rename project proj-beta"]').click();
    await page.locator(".project-card .inline-rename-input").fill("proj-beta-pinned");
    await page.locator(".project-card .inline-rename-input").press("Enter");
    await expect(page.locator(".project-card").first()).toContainText("proj-beta-pinned");

    await focusProject(page, "proj-beta-pinned");
    const betaSessionId = await launchShellInFocusedProject(page);

    await focusProject(page, "proj-alpha");
    const alphaSessionId = await launchShellInFocusedProject(page);
    const alphaTab = page.locator(`.tab-btn[data-session-id="${alphaSessionId}"]`);
    const alphaRow = page.locator(`.sidebar-session-row[data-session-id="${alphaSessionId}"]`);
    await typeInActiveTerminal(page, "printf '\\033]7501;title=Agy · Fix Velocity\\007'", alphaSessionId);
    await expect(alphaTab).toContainText("Agy · Fix Velocity");
    await expect(alphaRow).toContainText("Agy · Fix Velocity");

    await alphaTab.locator(".tree-name").dblclick();
    await alphaTab.locator(".inline-rename-input").fill("Primary Build");
    await alphaTab.locator(".inline-rename-input").press("Enter");
    await expect(alphaTab).toContainText("Primary Build");
    await typeInActiveTerminal(page, "printf '\\033]7501;title=Should Not Override\\007'", alphaSessionId);
    await expect(alphaTab).toContainText("Primary Build");

    const alphaCardSelected = page.locator(".project-card", { hasText: "proj-alpha" });
    await expect(alphaRow).toBeVisible();
    await alphaCardSelected.click();
    await expect(alphaRow).toBeHidden();
    await alphaCardSelected.click();
    await expect(alphaRow).toBeVisible();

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

    await typeInActiveTerminal(page, "echo HARBOR_SEARCH_MARKER_991", alphaSessionId);
    await waitForTerminalText(page, alphaSessionId, "HARBOR_SEARCH_MARKER_991");
    await page.locator('button[aria-label="Find in terminal"]').click();
    const alphaPane = page.locator(`.terminal-pane-wrap[data-session-id="${alphaSessionId}"]`);
    const searchInput = alphaPane.locator(".term-search-input");
    await expect(searchInput).toBeVisible();
    await searchInput.fill("HARBOR_SEARCH_MARKER_991");
    await expect(alphaPane.locator(".term-search-count")).toContainText(/^1\/[1-9]/);

    await page.locator(`.sidebar-session-row[data-session-id="${betaSessionId}"]`).click();
    const betaPane = page.locator(`.terminal-pane-wrap[data-session-id="${betaSessionId}"]`);
    await expect(betaPane.locator(".term-search-bar")).toBeHidden();

    await page.locator(`.sidebar-session-row[data-session-id="${alphaSessionId}"]`).click();
    await expect(searchInput).toBeVisible();
    await searchInput.press("Escape");
    await expect(alphaPane.locator(".term-search-bar")).toBeHidden();

    const alphaPaneBox = page.locator(".wb-pane", {
      has: page.locator(`.tab-btn[data-session-id="${alphaSessionId}"]`),
    });
    await alphaPaneBox.locator('button[aria-label="Split Down"]').click();
    await expect(page.locator('.wb-split[data-split-direction="vertical"]')).toBeVisible();

    const beforeSplit = await page.locator(".wb-pane:visible").count();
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
    await expect(
      page.locator(".project-card", { hasText: "proj-beta-pinned" }).locator(".state-chip-warn"),
    ).toBeVisible();
    await approvalBtn.click();
    await expect(page.locator(".project-card.selected")).toContainText("proj-beta-pinned");
    await expect(
      page.locator(`.terminal-pane-wrap[data-session-id="${betaSessionId}"]`),
    ).toBeVisible();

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

  for (const kind of ["ssh", "remote_daemon"] as const) {
    test(`new session inherits commands and forwards from the same ${kind} target`, async ({ page, wb }) => {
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
      await gotoHarbor(page, wb.vite.url);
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
});
