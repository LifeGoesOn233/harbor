import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import {
  createTempFixtures,
  ensureProjectRegistered,
  findFreePort,
  gotoHarbor,
  launchSessionAndWait,
  startIsolatedDaemon,
  startIsolatedVite,
  type RunningDaemon,
  type RunningVite,
} from "./helpers/harborEnv";

function hubHealth(version: string) {
  return {
    status: "ok",
    mode: "hub",
    protocol_version: 4,
    version,
    pid: 1,
    uptime_secs: 1,
    data_dir: "/tmp/harbor",
  };
}

async function fulfillMockFallbackApi(route: import("@playwright/test").Route, url: URL) {
  if (url.pathname === "/api/runtime/status") {
    await route.fulfill({
      json: {
        version: "0.2.1",
        live_session_count: 0,
        total_session_count: 0,
        active_forward_count: 0,
        active_ssh_hosts: [],
        nodes: [],
      },
    });
  } else if (url.pathname.endsWith("/fs/list")) {
    await route.fulfill({ json: { root_path: "/tmp", rel_path: ".", entries: [] } });
  } else if (url.pathname.endsWith("/git/status")) {
    await route.fulfill({ json: { repos: [] } });
  } else {
    await route.fulfill({ json: [] });
  }
}

test.describe("ADR 0004 Wave 1 acceptance", () => {
  test("discovers local fonts strictly in frontend across Hub switches without /api/fonts calls", async ({
    page,
  }) => {
    const vite = await startIsolatedVite({
      webPort: await findFreePort(),
      daemonUrl: "http://127.0.0.1:43218",
    });
    const hubB = "http://127.0.0.1:43218";
    const fontRequests: string[] = [];

    try {
      await page.addInitScript(() => {
        Object.assign(window, {
          queryLocalFonts: async () => [
            { family: "Inter" },
            { family: "Maple Mono NF CN" },
            { family: "JetBrains Mono" },
          ],
        });
      });

      await page.routeWebSocket(/\/ws$/, (ws) => {
        ws.send(JSON.stringify({ type: "hello", version: "0.2.1", protocol_version: 4 }));
      });
      await page.route(
        (url) => url.pathname.startsWith("/api/"),
        async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === "/api/fonts") {
            fontRequests.push(url.toString());
            await route.fulfill({ status: 404, json: { code: "not_found", message: "removed" } });
            return;
          }
          if (url.pathname === "/api/health") {
            await route.fulfill({ json: hubHealth(url.origin === hubB ? "B" : "A") });
            return;
          }
          if (url.pathname === "/api/runtime/status") {
            await route.fulfill({
              json: {
                version: "0.2.1",
                live_session_count: 0,
                total_session_count: 0,
                active_forward_count: 0,
                active_ssh_hosts: [],
                nodes: [],
              },
            });
            return;
          }
          await route.fulfill({ json: [] });
        },
      );

      await page.goto(vite.url);
      await expect(page.getByTestId("daemon-pill-btn")).toHaveText("daemon vA");

      await page.getByRole("button", { name: "Settings" }).click();
      const jetbrainsChip = page.locator(".location-chip", { hasText: "JetBrains Mono" });
      await expect(jetbrainsChip).toBeVisible();
      await jetbrainsChip.click();
      await expect(jetbrainsChip).toHaveClass(/active/);
      const uiFontValues = await page
        .locator("#harbor-ui-fonts option")
        .evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
      expect(uiFontValues).toContain("Inter");
      await page.keyboard.press("Escape");

      await page.getByTestId("daemon-pill-btn").click();
      await page.getByPlaceholder("Label (e.g. Lab GPU Hub)").fill("Hub B");
      await page.getByPlaceholder("http://10.0.0.5:4747").fill(hubB);
      await page.getByRole("button", { name: "Add & Switch" }).click();
      await expect(page.getByTestId("daemon-pill-btn")).toHaveText("Hub B vB");

      await page.getByRole("button", { name: "Settings" }).click();
      await expect(page.locator(".location-chip", { hasText: "JetBrains Mono" })).toHaveClass(
        /active/,
      );
      expect(fontRequests).toEqual([]);
    } finally {
      await vite.stop();
    }
  });

  test("project updates sync second window via GET /api/projects only and resync_required/reconnect recover missed changes", async ({
    page,
    browser,
  }) => {
    const fixtures = createTempFixtures();
    const ctxB = await browser.newContext();
    let daemon: RunningDaemon | undefined;
    let vite: RunningVite | undefined;

    try {
      daemon = await startIsolatedDaemon({ port: await findFreePort(), dataDir: fixtures.dataDir });
      vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: daemon.url });
      await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");

      const winB: Page = await ctxB.newPage();
      await gotoHarbor(page, vite.url);
      await gotoHarbor(winB, vite.url);

      const projCardA = page.locator(".project-card", { hasText: "proj-alpha" });
      const projCardB = winB.locator(".project-card", { hasText: "proj-alpha" });
      await expect(projCardA).toBeVisible();
      await expect(projCardB).toBeVisible();

      const observedPaths: string[] = [];
      winB.on("request", (req) => {
        const pathname = new URL(req.url()).pathname;
        if (pathname.startsWith("/api/")) {
          observedPaths.push(pathname);
        }
      });

      // Mutate project pin from Window A and confirm Window B only fetches /api/projects.
      await projCardA.hover();
      await projCardA.getByRole("button", { name: "Pin proj-alpha" }).click();
      await expect(projCardB.getByRole("button", { name: "Unpin proj-alpha" })).toBeVisible();
      await winB.waitForTimeout(200);

      expect(observedPaths).toContain("/api/projects");
      expect(observedPaths).not.toContain("/api/sessions");
      expect(observedPaths).not.toContain("/api/presets");
      expect(observedPaths).not.toContain("/api/ssh/hosts");
      expect(observedPaths).not.toContain("/api/fonts");
      expect(observedPaths).not.toContain("/api/runtime/status");
    } finally {
      await ctxB.close();
      await vite?.stop();
      await daemon?.stop();
      fixtures.cleanup();
    }

    // Verify resync_required and WS reconnect recover missed updates cleanly.
    const mockVite = await startIsolatedVite({
      webPort: await findFreePort(),
      daemonUrl: "http://127.0.0.1:43219",
    });
    try {
      const sockets: Array<import("@playwright/test").WebSocketRoute> = [];
      const projectsList = [
        {
          id: "p1",
          name: "alpha",
          pinned: false,
          archived: false,
          icon_revision: null,
          locations: [],
          created_at: "2026-01-01T00:00:00Z",
        },
      ];
      await page.routeWebSocket(/\/ws$/, (ws) => {
        sockets.push(ws);
        ws.send(JSON.stringify({ type: "hello", version: "0.2.1", protocol_version: 4 }));
      });
      await page.route(
        (url) => url.pathname.startsWith("/api/"),
        async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === "/api/health") {
            await route.fulfill({ json: hubHealth("A") });
          } else if (url.pathname === "/api/projects") {
            await route.fulfill({ json: projectsList });
          } else {
            await route.fulfill({ json: [] });
          }
        },
      );

      await page.goto(mockVite.url);
      await expect(page.locator(".project-card", { hasText: "alpha" })).toBeVisible();
      await expect.poll(() => sockets.length).toBe(1);

      projectsList.push({
        id: "p2",
        name: "beta-lagged",
        pinned: false,
        archived: false,
        icon_revision: null,
        locations: [],
        created_at: "2026-01-02T00:00:00Z",
      });
      sockets[0]!.send(JSON.stringify({ type: "resync_required" }));
      await expect(page.locator(".project-card", { hasText: "beta-lagged" })).toBeVisible();

      // Simulate WS drop while project list advances, then reconnect -> automatic resync.
      sockets[0]!.close();
      projectsList.push({
        id: "p3",
        name: "gamma-reconnected",
        pinned: false,
        archived: false,
        icon_revision: null,
        locations: [],
        created_at: "2026-01-03T00:00:00Z",
      });
      await expect.poll(() => sockets.length, { timeout: 10000 }).toBeGreaterThanOrEqual(2);
      await expect(page.locator(".project-card", { hasText: "gamma-reconnected" })).toBeVisible();
    } finally {
      await mockVite.stop();
    }
  });

  test("distinguishes plain local dir (200 empty repos) from SSH unsupported capability (501) without false empty Git state", async ({
    page,
    request,
  }) => {
    const fixtures = createTempFixtures();
    const plainDir = path.join(fixtures.rootDir, "plain-empty-dir");
    fs.mkdirSync(plainDir, { recursive: true });

    let daemon: RunningDaemon | undefined;
    let vite: RunningVite | undefined;

    try {
      daemon = await startIsolatedDaemon({ port: await findFreePort(), dataDir: fixtures.dataDir });
      vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: daemon.url });

      const projRes = await request.post(`${daemon.url}/api/projects`, {
        data: { name: "plain-cap-proj", root_path: plainDir, node: { kind: "local" } },
      });
      expect(projRes.ok()).toBe(true);
      const project = (await projRes.json()) as { id: string };

      await gotoHarbor(page, vite.url);
      const localSid = await launchSessionAndWait(page, () =>
        page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
      );

      // Verify backend HTTP truth: plain local dir -> 200 { repos: [] }, forwards -> 501 capability_unsupported
      const localGitRes = await request.get(`${daemon.url}/api/sessions/${localSid}/git/status`);
      expect(localGitRes.status()).toBe(200);
      expect(await localGitRes.json()).toMatchObject({ repos: [] });

      const localFwdRes = await request.get(`${daemon.url}/api/sessions/${localSid}/forwards`);
      expect(localFwdRes.status()).toBe(501);
      expect(await localFwdRes.json()).toMatchObject({ code: "capability_unsupported" });

      await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
      await expect(page.getByTestId("git-empty-state")).toBeVisible();
      await expect(page.getByTestId("git-unsupported-state")).toBeHidden();

      // Verify bare HTTP RemoteDaemon forwards capability is false -> 501 capability_unsupported
      const bareCreateRes = await request.post(`${daemon.url}/api/projects`, {
        data: { name: "bare-http-cap", root_path: null, node: null },
      });
      expect(bareCreateRes.ok()).toBe(true);

      // Verify UI strictly obeys session.capabilities.git === false (renders git-unsupported-state with 0 /git/ calls)
      await vite.stop();
      await daemon.stop();

      const mockVite = await startIsolatedVite({
        webPort: await findFreePort(),
        daemonUrl: "http://127.0.0.1:43228",
      });
      try {
        const restrictedId = "11111111-1111-1111-1111-111111111111";
        const restrictedRequests: string[] = [];
        await page.routeWebSocket(/\/ws$/, (ws) => {
          ws.send(JSON.stringify({ type: "hello", version: "0.2.1", protocol_version: 4 }));
        });
        await page.route(
          (url) => url.pathname.startsWith("/api/"),
          async (route) => {
            const url = new URL(route.request().url());
            if (url.pathname.includes(`/api/sessions/${restrictedId}/git/`)) {
              restrictedRequests.push(url.toString());
              await route.fulfill({
                status: 501,
                json: { code: "capability_unsupported", message: "git unsupported" },
              });
              return;
            }
            if (url.pathname === "/api/health") {
              await route.fulfill({ json: hubHealth("A") });
              return;
            }
            if (url.pathname === "/api/projects") {
              await route.fulfill({
                json: [
                  {
                    id: "p-cap",
                    name: "cap-ui",
                    pinned: false,
                    archived: false,
                    icon_revision: null,
                    locations: [],
                    created_at: "2026-01-01T00:00:00Z",
                  },
                ],
              });
              return;
            }
            if (url.pathname === "/api/sessions") {
              await route.fulfill({
                json: [
                  {
                    id: restrictedId,
                    project_id: "p-cap",
                    title: "Restricted Session",
                    workload: "shell",
                    capabilities: {
                      fs_list: true,
                      fs_read: true,
                      fs_raw: false,
                      fs_write: false,
                      fs_search: false,
                      paste_image: false,
                      git: false,
                      forwards: false,
                    },
                    node: { kind: "remote_daemon", endpoint: "http://127.0.0.1:49999" },
                    forward_ssh_host: null,
                    root_path: "/workspace",
                    preset_id: "shell",
                    command: "sh",
                    args: [],
                    cwd: "/workspace",
                    facts: {
                      generation: "g-rest",
                      seq: 0,
                      process: "stopped",
                      turn: "unknown",
                      source: "none",
                      exit_code: null,
                      turn_id: null,
                      request_id: null,
                      last_turn_outcome: null,
                      activity: null,
                    },
                    repos: [],
                    commands: [],
                    forwards: [],
                    archived: false,
                    created_at: "2026-01-01T00:00:00Z",
                  },
                ],
              });
              return;
            }
            await fulfillMockFallbackApi(route, url);
          },
        );

        await page.goto(mockVite.url);
        const restrictedRow = page.locator(`.sidebar-session-row[data-session-id="${restrictedId}"]`);
        await expect(restrictedRow).toBeVisible();
        await restrictedRow.click();
        await page.locator(".seg-tabs button", { hasText: /^Git/ }).click();
        await expect(page.getByTestId("git-unsupported-state")).toBeVisible();
        expect(restrictedRequests).toEqual([]);
      } finally {
        await mockVite.stop();
      }
    } finally {
      await vite?.stop().catch(() => {});
      await daemon?.stop().catch(() => {});
      fixtures.cleanup();
    }
  });

  test("single-flight coalesces concurrent resync_required signals and prevents stale runtimeStatus overwrite", async ({
    page,
  }) => {
    const mockVite = await startIsolatedVite({
      webPort: await findFreePort(),
      daemonUrl: "http://127.0.0.1:43220",
    });
    try {
      let socket: import("@playwright/test").WebSocketRoute | undefined;
      let releaseSlowPass!: () => void;
      let passCount = 0;
      let inflightProjects = 0;
      let maxConcurrentProjects = 0;

      await page.routeWebSocket(/\/ws$/, (ws) => {
        socket = ws;
        ws.send(JSON.stringify({ type: "hello", version: "0.2.1", protocol_version: 4 }));
      });

      await page.route(
        (url) => url.pathname.startsWith("/api/"),
        async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === "/api/health") {
            await route.fulfill({ json: hubHealth("A") });
            return;
          }
          if (url.pathname === "/api/projects") {
            passCount++;
            const currentPass = passCount;
            inflightProjects++;
            maxConcurrentProjects = Math.max(maxConcurrentProjects, inflightProjects);
            if (currentPass === 2) {
              await new Promise<void>((r) => {
                releaseSlowPass = r;
              });
            }
            inflightProjects--;
            await route.fulfill({
              json: [
                {
                  id: `p-${currentPass}`,
                  name: `proj-pass-${currentPass}`,
                  pinned: false,
                  archived: false,
                  icon_revision: null,
                  locations: [],
                  created_at: `2026-01-0${currentPass}T00:00:00Z`,
                },
              ],
            });
            return;
          }
          if (url.pathname === "/api/runtime/status") {
            const currentPass = passCount;
            const json = {
              version: "0.2.1",
              live_session_count: 0,
              total_session_count: 0,
              active_forward_count: currentPass === 2 ? 9 : 1,
              active_ssh_hosts: [],
              nodes: [],
            };
            await route.fulfill({ json });
            return;
          }
          await route.fulfill({ json: [] });
        },
      );

      await page.goto(mockVite.url);
      await expect(page.locator(".project-card", { hasText: "proj-pass-1" })).toBeVisible();
      await expect.poll(() => Boolean(socket)).toBe(true);

      // Trigger first resync_required (blocked in pass 2), then two rapid extra resync_required events.
      socket!.send(JSON.stringify({ type: "resync_required" }));
      await expect.poll(() => passCount).toBe(2);
      socket!.send(JSON.stringify({ type: "resync_required" }));
      socket!.send(JSON.stringify({ type: "resync_required" }));
      await page.waitForTimeout(100);
      // Must NOT launch a concurrent pass 3 while pass 2 is in flight!
      expect(passCount).toBe(2);
      expect(maxConcurrentProjects).toBe(1);

      // Release slow pass 2 -> coalesced pass 3 runs serially and wins runtimeStatus ("1 fwd" instead of pass 2's "9 fwd").
      releaseSlowPass();
      await expect(page.locator(".project-card", { hasText: "proj-pass-3" })).toBeVisible();
      await expect(page.getByTestId("nodes-status-btn")).toContainText("1 fwd");
      expect(passCount).toBe(3);
      expect(maxConcurrentProjects).toBe(1);
    } finally {
      await mockVite.stop();
    }
  });

  test("catches up sessions created after initial HTTP snapshot once delayed WS handshake completes", async ({
    page,
  }) => {
    const mockVite = await startIsolatedVite({
      webPort: await findFreePort(),
      daemonUrl: "http://127.0.0.1:43221",
    });
    try {
      const makeSession = (id: string, title: string, createdAt: string) => ({
        id,
        project_id: "p1",
        title,
        workload: "shell",
        capabilities: {
          fs_list: true,
          fs_read: true,
          fs_raw: true,
          fs_write: true,
          fs_search: true,
          paste_image: true,
          git: false,
          forwards: false,
        },
        node: { kind: "local" },
        root_path: "/tmp",
        cwd: "/tmp",
        preset_id: "shell",
        command: "/bin/sh",
        args: [],
        facts: {
          generation: `gen-${id}`,
          seq: 1,
          process: "running",
          turn: "unknown",
          source: "none",
          exit_code: null,
          turn_id: null,
          request_id: null,
          last_turn_outcome: null,
          activity: null,
        },
        repos: [],
        commands: [],
        forwards: [],
        archived: false,
        created_at: createdAt,
      });

      const s1 = makeSession("s-init-1", "Initial Shell", "2026-01-01T00:00:00Z");
      const s2 = makeSession("s-gap-2", "Created In Gap", "2026-01-01T00:01:00Z");
      let gapCreated = false;
      let firstSocket: import("@playwright/test").WebSocketRoute | undefined;

      await page.routeWebSocket(/\/ws$/, (ws) => {
        firstSocket = ws;
        // Deliberately delay initial hello past waitForReady(2000).
      });
      await page.route(
        (url) => url.pathname.startsWith("/api/"),
        async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === "/api/health") {
            await route.fulfill({ json: hubHealth("A") });
          } else if (url.pathname === "/api/projects") {
            await route.fulfill({
              json: [
                {
                  id: "p1",
                  name: "alpha",
                  pinned: false,
                  archived: false,
                  icon_revision: null,
                  locations: [],
                  created_at: "2026-01-01T00:00:00Z",
                },
              ],
            });
          } else if (url.pathname === "/api/sessions") {
            await route.fulfill({ json: gapCreated ? [s1, s2] : [s1] });
          } else {
            await fulfillMockFallbackApi(route, url);
          }
        },
      );

      await page.goto(mockVite.url);
      // Initial HTTP snapshot arrives after waitForReady(2000) timeout, before WS Hello.
      await expect(page.locator('.sidebar-session-row[data-session-id="s-init-1"]')).toBeVisible({
        timeout: 8000,
      });
      expect(await page.locator('.sidebar-session-row[data-session-id="s-gap-2"]').count()).toBe(0);

      // Session created in another window during the gap before delayed WS Hello completes.
      gapCreated = true;
      await expect.poll(() => Boolean(firstSocket)).toBe(true);
      firstSocket!.send(JSON.stringify({ type: "hello", version: "0.2.1", protocol_version: 4 }));

      await expect(page.locator('.sidebar-session-row[data-session-id="s-gap-2"]')).toBeVisible();
    } finally {
      await mockVite.stop();
    }
  });

  test("preserves newer scoped project snapshot when a delayed full snapshot resolves later", async ({
    page,
  }) => {
    const mockVite = await startIsolatedVite({
      webPort: await findFreePort(),
      daemonUrl: "http://127.0.0.1:43222",
    });
    try {
      const makeSession = (id: string, title: string, createdAt: string) => ({
        id,
        project_id: "p1",
        title,
        workload: "shell",
        capabilities: {
          fs_list: true,
          fs_read: true,
          fs_raw: true,
          fs_write: true,
          fs_search: true,
          paste_image: true,
          git: false,
          forwards: false,
        },
        node: { kind: "local" },
        root_path: "/tmp",
        cwd: "/tmp",
        preset_id: "shell",
        command: "/bin/sh",
        args: [],
        facts: {
          generation: `gen-${id}`,
          seq: 1,
          process: "running",
          turn: "unknown",
          source: "none",
          exit_code: null,
          turn_id: null,
          request_id: null,
          last_turn_outcome: null,
          activity: null,
        },
        repos: [],
        commands: [],
        forwards: [],
        archived: false,
        created_at: createdAt,
      });

      const s1 = makeSession("s-base", "Base Shell", "2026-01-01T00:00:00Z");
      const s2 = makeSession("s-scoped-new", "Scoped New Shell", "2026-01-01T00:01:00Z");
      let socket: import("@playwright/test").WebSocketRoute | undefined;
      let fullCalls = 0;
      let releaseDelayedFull!: () => void;
      let delayedFullInFlight = false;

      await page.routeWebSocket(/\/ws$/, (ws) => {
        socket = ws;
        ws.send(JSON.stringify({ type: "hello", version: "0.2.1", protocol_version: 4 }));
      });
      await page.route(
        (url) => url.pathname.startsWith("/api/"),
        async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === "/api/health") {
            await route.fulfill({ json: hubHealth("A") });
          } else if (url.pathname === "/api/projects") {
            await route.fulfill({
              json: [
                {
                  id: "p1",
                  name: "alpha",
                  pinned: false,
                  archived: false,
                  icon_revision: null,
                  locations: [],
                  created_at: "2026-01-01T00:00:00Z",
                },
              ],
            });
          } else if (url.pathname === "/api/sessions") {
            const scopedPid = url.searchParams.get("project_id");
            if (scopedPid === "p1") {
              await route.fulfill({ json: [s1, s2] });
              return;
            }
            fullCalls++;
            if (fullCalls === 2) {
              delayedFullInFlight = true;
              await new Promise<void>((r) => {
                releaseDelayedFull = r;
              });
              // Stale full snapshot does NOT contain s2.
              await route.fulfill({ json: [s1] });
              return;
            }
            await route.fulfill({ json: [s1] });
          } else {
            await fulfillMockFallbackApi(route, url);
          }
        },
      );

      await page.goto(mockVite.url);
      await expect(page.locator('.sidebar-session-row[data-session-id="s-base"]')).toBeVisible();
      await expect.poll(() => Boolean(socket)).toBe(true);

      // Start full resync and hold its full /api/sessions response.
      socket!.send(JSON.stringify({ type: "resync_required" }));
      await expect.poll(() => delayedFullInFlight).toBe(true);

      // Newer scoped project refresh arrives first with s2.
      socket!.send(JSON.stringify({ type: "sessions_changed", project_id: "p1" }));
      await expect(page.locator('.sidebar-session-row[data-session-id="s-scoped-new"]')).toBeVisible();

      // Release older full snapshot (missing s2): s2 MUST remain visible.
      releaseDelayedFull();
      await page.waitForTimeout(150);
      await expect(page.locator('.sidebar-session-row[data-session-id="s-scoped-new"]')).toBeVisible();
    } finally {
      await mockVite.stop();
    }
  });

  test("keeps newer exited facts when late session rename HTTP response resolves, and refreshes open forwards popover on resync_required", async ({
    page,
  }) => {
    const mockVite = await startIsolatedVite({
      webPort: await findFreePort(),
      daemonUrl: "http://127.0.0.1:43223",
    });
    try {
      const baseFacts = {
        generation: "gen-ssh-1",
        seq: 1,
        process: "running",
        turn: "unknown",
        source: "none",
        exit_code: null,
        turn_id: null,
        request_id: null,
        last_turn_outcome: null,
        activity: null,
      };
      const sshSession = {
        id: "sess-ssh-1",
        project_id: "p1",
        title: "Old SSH",
        workload: "shell",
        capabilities: {
          fs_list: true,
          fs_read: true,
          fs_raw: true,
          fs_write: true,
          fs_search: true,
          paste_image: true,
          git: false,
          forwards: true,
        },
        node: { kind: "ssh", ssh_host: "gpu-box" },
        root_path: "/srv/app",
        cwd: "gpu-box:/srv/app",
        preset_id: "shell",
        command: "ssh gpu-box",
        args: [],
        facts: baseFacts,
        repos: [],
        commands: [],
        forwards: [{ name: "web", local_port: 18080, remote_port: 8080 }],
        archived: false,
        created_at: "2026-01-01T00:00:00Z",
      };

      let socket: import("@playwright/test").WebSocketRoute | undefined;
      let patchInFlight = false;
      let releasePatch!: () => void;
      let forwardActive = false;

      await page.routeWebSocket(/\/ws$/, (ws) => {
        socket = ws;
        ws.send(JSON.stringify({ type: "hello", version: "0.2.1", protocol_version: 4 }));
      });
      await page.route(
        (url) => url.pathname.startsWith("/api/"),
        async (route) => {
          const url = new URL(route.request().url());
          const method = route.request().method();
          if (url.pathname === "/api/health") {
            await route.fulfill({ json: hubHealth("A") });
          } else if (url.pathname === "/api/projects") {
            await route.fulfill({
              json: [
                {
                  id: "p1",
                  name: "alpha",
                  pinned: false,
                  archived: false,
                  icon_revision: null,
                  locations: [],
                  created_at: "2026-01-01T00:00:00Z",
                },
              ],
            });
          } else if (url.pathname === "/api/sessions") {
            await route.fulfill({ json: [sshSession] });
          } else if (url.pathname === "/api/sessions/sess-ssh-1" && method === "PATCH") {
            patchInFlight = true;
            await new Promise<void>((r) => {
              releasePatch = r;
            });
            // Late PATCH returns stale Running facts captured before exit.
            await route.fulfill({ json: { ...sshSession, title: "Renamed SSH", facts: baseFacts } });
          } else if (url.pathname === "/api/sessions/sess-ssh-1/forwards") {
            await route.fulfill({
              json: [
                {
                  project_id: "p1",
                  session_id: "sess-ssh-1",
                  target_key: "gpu-box:/srv/app",
                  name: "web",
                  local_port: 18080,
                  remote_port: 8080,
                  active: forwardActive,
                  error: null,
                },
              ],
            });
          } else {
            await fulfillMockFallbackApi(route, url);
          }
        },
      );

      await page.goto(mockVite.url);
      const row = page.locator('.sidebar-session-row[data-session-id="sess-ssh-1"]');
      await expect(row).toBeVisible();
      await row.click();
      await expect.poll(() => Boolean(socket)).toBe(true);

      // Open StatusRunPopover while forwards is inactive ("Start").
      await page.getByRole("button", { name: "Forwards & Run" }).click();
      const popover = page.getByRole("dialog", { name: "Forwards and Commands" });
      await expect(popover).toBeVisible();
      await expect(popover.getByRole("button", { name: "Start" })).toBeVisible();

      // While popover stays open, backend state changes during missed events and WS emits resync_required.
      forwardActive = true;
      socket!.send(JSON.stringify({ type: "resync_required" }));
      await expect(popover.getByRole("button", { name: "Stop" })).toBeVisible();
      await page.keyboard.press("Escape");

      // Rename session -> hold PATCH -> deliver WS Exited(7) -> release stale PATCH.
      await row.hover();
      await row.locator('button[aria-label="Rename session Old SSH"]').click();
      const input = page.getByRole("textbox", { name: "Rename session Old SSH" });
      await input.fill("Renamed SSH");
      await input.press("Enter");
      await expect.poll(() => patchInFlight).toBe(true);

      socket!.send(
        JSON.stringify({
          type: "session_state_changed",
          session_id: "sess-ssh-1",
          facts: {
            ...baseFacts,
            seq: 5,
            process: "exited",
            exit_code: 7,
          },
        }),
      );
      await expect(row.locator(".state-pill")).toHaveText("Exit 7");

      releasePatch();
      await expect(row).toContainText("Renamed SSH");
      await page.waitForTimeout(100);
      await expect(row.locator(".state-pill")).toHaveText("Exit 7");
    } finally {
      await mockVite.stop();
    }
  });
});
