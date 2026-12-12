import { expect, test, type Page, type Route, type WebSocketRoute } from "@playwright/test";
import { findFreePort, startIsolatedVite, type RunningVite } from "./helpers/harborEnv";

let vite: RunningVite;
const hubB = "http://127.0.0.1:43217";
test.beforeAll(async () => {
  vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: hubB });
});
test.afterAll(async () => { await vite?.stop(); });

function hubHealth(version: string, overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    mode: "hub",
    protocol_version: 4,
    version,
    pid: 1,
    uptime_secs: 1,
    data_dir: "/tmp/harbor",
    ...overrides,
  };
}

async function mockHub(page: Page, intercept?: (route: Route) => Promise<boolean>, onSocket?: (ws: WebSocketRoute) => void) {
  const sockets: string[] = [];
  await page.routeWebSocket(/\/ws$/, (ws) => {
    sockets.push(ws.url());
    ws.send(JSON.stringify({ type: "hello", version: "0.2.1", protocol_version: 4 }));
    onSocket?.(ws);
  });
  await page.route(url => url.pathname.startsWith("/api/"), async (route) => {
    if (await intercept?.(route)) return;
    const url = new URL(route.request().url());
    const json = url.pathname === "/api/health" ? hubHealth(url.origin === hubB ? "B" : "A") : [];
    await route.fulfill({ json });
  });
  await page.goto(vite.url);
  return sockets;
}

async function addB(page: Page) {
  await page.getByTestId("daemon-pill-btn").click();
  await page.getByPlaceholder("Label (e.g. Lab GPU Hub)").fill("Hub B");
  await page.getByPlaceholder("http://10.0.0.5:4747").fill(hubB);
  await page.getByRole("button", { name: "Add & Switch" }).click();
  await expect(page.getByTestId("daemon-pill-btn")).toHaveText("Hub B vB");
}

test("rejects malformed inputs and restores only valid stored endpoints", async ({ page }) => {
  await mockHub(page);
  const result = await page.evaluate(async () => {
    const client = await import("/src/api/client.ts");
    const key = "harbor.daemonProfiles.v1";
    const invalid = ["", "/relative", "http://", "https:///bad", "ftp://hub", "http://bad host", "localhost:99999", "user:pass@localhost", "hub?q=1", "hub#frag"];
    for (const url of invalid) {
      try { client.addDaemonProfile("bad", url); return { accepted: url }; } catch { /* expected */ }
    }
    const before = localStorage.getItem(key);
    const good = client.addDaemonProfile("good", "LOCALHOST:4747/");
    localStorage.setItem(key, JSON.stringify([ { ...good, id: "bad", url: "https://" }, good ]));
    return { before, ids: client.listDaemonProfiles().map((p: {name: string}) => p.name), url: good.url };
  });
  expect(result).toEqual({ before: null, ids: ["Default Hub", "good"], url: "http://localhost:4747" });
});

test("active deletion switches both transports and leaves other tabs pinned", async ({ page, context }) => {
  const other = await context.newPage();
  const otherSockets = await mockHub(other);
  const sockets = await mockHub(page);
  await addB(page);
  const getHealthVersion = (p: Page) => p.evaluate(async () =>
    (await (await import("/src/api/client.ts")).harborApi.health()).version);
  expect(await getHealthVersion(other)).toBe("A");
  await other.getByTestId("daemon-pill-btn").click();
  await other.getByRole("button", { name: /Hub B.*43217/ }).click();
  await expect(other.getByTestId("daemon-pill-btn")).toHaveText("Hub B vB");
  await page.getByTestId("daemon-pill-btn").click();
  await page.getByRole("button", { name: "Remove Hub B" }).click();
  await expect(page.getByTestId("daemon-pill-btn")).toHaveText("daemon vA");
  await expect.poll(() => sockets.at(-1)).toBe(vite.url.replace("http:", "ws:") + "/ws");
  expect(otherSockets.at(-1)).toBe(hubB.replace("http:", "ws:") + "/ws");
  expect(await getHealthVersion(other)).toBe("B");
  await expect(other.getByTestId("daemon-pill-btn")).toHaveText("Hub B vB");
});

test("natural session exit refreshes runtime counts", async ({ page }) => {
  let socket: WebSocketRoute | undefined;
  let count = 1;
  await mockHub(page, async route => {
    if (!route.request().url().endsWith("/api/runtime/status")) return false;
    await route.fulfill({ json: { nodes: [], active_forward_count: count } });
    return true;
  }, ws => { socket = ws; });
  await expect(page.getByTestId("nodes-status-btn")).toContainText("1 fwd");
  count = 0;
  socket!.send(JSON.stringify({
    type: "session_state_changed",
    session_id: "ended",
    facts: { generation: "g1", seq: 2, process: "exited", turn: "unknown", source: "none", exit_code: 0 },
  }));
  await expect(page.getByTestId("nodes-status-btn")).toHaveText("Nodes");
});

for (const status of [200, 503]) {
  test(`late Hub A refresh (${status}) cannot overwrite Hub B`, async ({ page }) => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let pending = 0;
    await mockHub(page, async route => {
      if (route.request().url() !== `${vite.url}/api/health`) return false;
      pending++;
      await gate;
      await route.fulfill({ status, json: hubHealth("late-A") });
      return true;
    });
    await expect.poll(() => pending).toBeGreaterThan(0);
    const settled = Promise.race([
      page.waitForEvent("requestfinished", (r) => r.url() === `${vite.url}/api/health`),
      page.waitForEvent("requestfailed", (r) => r.url() === `${vite.url}/api/health`),
    ]);
    await addB(page);
    release();
    await settled;
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    await expect(page.getByTestId("daemon-pill-btn")).toHaveText("Hub B vB");
  });
}

test("failed profile storage keeps the current Hub and both transports", async ({ page }) => {
  const sockets = await mockHub(page);
  await addB(page);
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === "harbor.daemonProfiles.v1") throw new DOMException("quota", "QuotaExceededError");
      setItem.call(this, key, value);
    };
  });
  const before = [...sockets];
  await page.getByTestId("daemon-pill-btn").click();
  await page.getByPlaceholder("http://10.0.0.5:4747").fill("http://hub-c");
  await page.getByRole("button", { name: "Add & Switch" }).click();
  await expect(page.getByText("Could not save Hub profiles to local storage")).toBeVisible();
  await expect(page.getByTestId("daemon-pill-btn")).toHaveText("Hub B vB");
  expect(await page.evaluate(async () => (await (await import("/src/api/client.ts")).harborApi.health()).version)).toBe("B");
  expect(sockets).toEqual(before);
});

for (const status of [200, 503]) {
  test(`edited URL ignores a late probe (${status})`, async ({ page }) => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await mockHub(page, async route => {
      if (route.request().url() !== `${hubB}/api/health`) return false;
      await gate;
      await route.fulfill({ status, json: hubHealth("stale") });
      return true;
    });
    await page.getByTestId("daemon-pill-btn").click();
    const url = page.getByPlaceholder("http://10.0.0.5:4747");
    await url.fill(hubB);
    const pending = page.waitForRequest(`${hubB}/api/health`);
    await page.getByRole("button", { name: "Test", exact: true }).click();
    await pending;
    await url.fill(vite.url);
    await page.getByRole("button", { name: "Test", exact: true }).click();
    const result = page.locator(".status-popover-hint");
    await expect(result).toContainText("vA");
    const finished = page.waitForEvent("requestfinished", r => r.url() === `${hubB}/api/health`);
    release();
    await finished;
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    await expect(result).toContainText("vA");
  });
}

test("browser notification click returns to the originating custom Hub", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "Notification", { value: class {
      static permission = "granted";
      onclick?: () => void;
      constructor() { Object.assign(window, { clickHubNotification: () => this.onclick?.() }); }
    } });
  });
  let socket: WebSocketRoute | undefined;
  const project = { id: "original", name: "Original", archived: false, locations: [] };
  const session = { id: "session", title: "Source session", project_id: project.id, archived: false,
    workload: "shell",
    capabilities: {
      fs_list: true, fs_read: true, fs_write: true, fs_raw: true,
      fs_search: true, paste_image: true, git: true, forwards: false,
    },
    facts: { generation: "g1", seq: 1, process: "running", turn: "unknown", source: "none" },
    node: { kind: "local" }, root_path: "/fixture", cwd: "/fixture",
    command: "sh", args: [], commands: [], repos: [], forwards: [] };
  await mockHub(page, async route => {
    const url = new URL(route.request().url());
    if (url.origin !== hubB) return false;
    if (url.pathname === "/api/projects") await route.fulfill({ json: [{ ...project, id: "first", name: "First" }, project] });
    else if (url.pathname === "/api/sessions") await route.fulfill({ json: [session] });
    else if (url.pathname.endsWith("/git/status")) await route.fulfill({ json: { repos: [] } });
    else if (url.pathname.endsWith("/fs/list")) await route.fulfill({ json: { rel_path: "", entries: [] } });
    else return false;
    return true;
  }, ws => { if (ws.url().startsWith(hubB.replace("http:", "ws:"))) socket = ws; });
  await addB(page);
  await expect.poll(() => !!socket).toBe(true);
  socket!.send(JSON.stringify({ type: "session_notification", title: "Ready", body: "", project_id: project.id, session_id: session.id }));
  await page.waitForFunction(() => "clickHubNotification" in window);
  await page.getByTestId("daemon-pill-btn").click();
  await page.getByRole("button", { name: /Default Hub.*Same-origin/ }).click();
  await expect(page.getByTestId("daemon-pill-btn")).toHaveText("daemon vA");
  await page.evaluate(() => (window as unknown as Window & { clickHubNotification: () => void }).clickHubNotification());
  await expect(page.getByTestId("daemon-pill-btn")).toHaveText("Hub B vB");
  await expect(page.locator(`.terminal-pane-wrap[data-session-id="${session.id}"]`)).toBeVisible();
});


test("unscoped, changed or deleted notification sources cannot select a different Hub", async ({ page }) => {
  await mockHub(page);
  const result = await page.evaluate(async () => {
    const c = await import("/src/api/client.ts");
    const hub = c.addDaemonProfile("B", "http://hub-b");
    const click = (target: { hubId?: string; hubUrl?: string }) => c.selectNotificationHub(target)?.id ?? null;
    const initialLegacy = click({});
    c.setActiveDaemonProfile(hub.id);
    const customLegacy = click({});
    let missingRejected = false;
    try { c.setActiveDaemonProfile("missing"); } catch { missingRejected = true; }
    const stillOnB = c.getActiveDaemonProfile().id === hub.id;
    c.setActiveDaemonProfile("default");
    const lateLegacy = click({});
    const changedUrl = click({ hubId: hub.id, hubUrl: "http://other" });
    c.removeDaemonProfile(hub.id);
    const deleted = click({ hubId: hub.id, hubUrl: hub.url });
    return { initialLegacy, customLegacy, missingRejected, stillOnB, lateLegacy, changedUrl, deleted, active: c.getActiveDaemonProfile().id };
  });
  expect(result).toEqual({ initialLegacy: "default", customLegacy: null, missingRejected: true, stillOnB: true, lateLegacy: null, changedUrl: null, deleted: null, active: "default" });
});

for (const [label, healthPayload, expectedText] of [
  ["Node endpoint", { mode: "node" }, 'mode'],
  ["incompatible protocol Hub", { protocol_version: 3 }, "Incompatible protocol v3"],
] as const) {
  test(`rejects ${label} without issuing business or WS requests`, async ({ page }) => {
    const hubRequests: string[] = [];
    const hubSockets: string[] = [];
    await mockHub(
      page,
      async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== hubB) return false;
        if (url.pathname === "/api/health") {
          await route.fulfill({ json: hubHealth("0.2.1", healthPayload) });
          return true;
        }
        hubRequests.push(url.pathname);
        await route.fulfill({ json: [] });
        return true;
      },
      (ws) => {
        if (ws.url().startsWith(hubB.replace("http:", "ws:"))) hubSockets.push(ws.url());
      },
    );

    await page.getByTestId("daemon-pill-btn").click();
    await page.getByPlaceholder("Label (e.g. Lab GPU Hub)").fill("Bad Hub");
    await page.getByPlaceholder("http://10.0.0.5:4747").fill(hubB);
    await page.getByRole("button", { name: "Add & Switch" }).click();

    const banner = page.getByTestId("hub-connection-error");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(expectedText);
    await expect(page.getByTestId("daemon-pill-btn")).toContainText("offline");
    expect(hubRequests).toEqual([]);
    expect(hubSockets).toEqual([]);
  });
}

test("surfaces recoverable error when endpoint fails and recovers on Retry", async ({ page }) => {
  let healthy = false;
  const businessRequests: string[] = [];
  await mockHub(page, async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== hubB) return false;
    if (url.pathname === "/api/health") {
      if (!healthy) {
        await route.abort("connectionrefused");
      } else {
        await route.fulfill({ json: hubHealth("B") });
      }
      return true;
    }
    businessRequests.push(url.pathname);
    await route.fulfill({ json: [] });
    return true;
  });

  await page.getByTestId("daemon-pill-btn").click();
  await page.getByPlaceholder("Label (e.g. Lab GPU Hub)").fill("Flaky Hub");
  await page.getByPlaceholder("http://10.0.0.5:4747").fill(hubB);
  await page.getByRole("button", { name: "Add & Switch" }).click();

  const banner = page.getByTestId("hub-connection-error");
  await expect(banner).toBeVisible();
  expect(businessRequests).toEqual([]);

  healthy = true;
  await banner.getByRole("button", { name: "Retry" }).click();
  await expect(banner).toBeHidden();
  await expect(page.getByTestId("daemon-pill-btn")).toHaveText("Flaky Hub vB");
  expect(businessRequests).toContain("/api/projects");
});
