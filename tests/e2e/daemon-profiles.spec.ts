import { expect, test, type Page, type Route, type WebSocketRoute } from "@playwright/test";
import { findFreePort, startIsolatedVite, type RunningVite } from "./helpers/harborEnv";

let vite: RunningVite;
const hubB = "http://127.0.0.1:43217";
test.beforeAll(async () => {
  vite = await startIsolatedVite({ webPort: await findFreePort(), daemonUrl: hubB });
});
test.afterAll(async () => { await vite?.stop(); });

async function mockHub(page: Page, intercept?: (route: Route) => Promise<boolean>, onSocket?: (ws: WebSocketRoute) => void) {
  const sockets: string[] = [];
  await page.routeWebSocket(/\/ws$/, (ws) => { sockets.push(ws.url()); onSocket?.(ws); });
  await page.route(url => url.pathname.startsWith("/api/"), async (route) => {
    if (await intercept?.(route)) return;
    const url = new URL(route.request().url());
    const json = url.pathname === "/api/health" ? { version: url.origin === hubB ? "B" : "A" } : [];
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
    return { before, ids: client.listDaemonProfiles().map((p: {name: string}) => p.name), url: good.url,
      selected: client.setActiveDaemonProfile("bad").id };
  });
  expect(result).toEqual({ before: null, ids: ["Default Hub", "good"], url: "http://localhost:4747", selected: "default" });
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

test("legacy Hub snapshots and state events render without turn facts", async ({ page }) => {
  let socket: WebSocketRoute | undefined;
  const project = { id: "legacy-project", name: "Legacy", archived: false, pinned: false, locations: [] };
  const session = { id: "legacy-session", project_id: project.id, title: "Legacy session", state: "waiting_approval",
    node: { kind: "local" }, root_path: "/fixture", kind: "local_shell", command: "sh", cwd: "/fixture",
    archived: false, exit_code: null, args: [], commands: [], repos: [], forwards: [] };
  await mockHub(page, async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/projects") await route.fulfill({ json: [project] });
    else if (pathname === "/api/sessions") await route.fulfill({ json: [session] });
    else if (pathname === `/api/sessions/${session.id}/git/status`) {
      await route.fulfill({ json: { project_id: project.id, session_id: session.id, repos: [] } });
    } else if (pathname === `/api/sessions/${session.id}/fs/list`) {
      await route.fulfill({ json: { rel_path: "", entries: [] } });
    } else return false;
    return true;
  }, ws => { socket = ws; });
  const row = page.locator(`[data-session-id="${session.id}"].sidebar-session-row`);
  await expect(row.locator(".state-pill")).toHaveText("Approval");
  socket!.send(JSON.stringify({ type: "session_state_changed", session_id: session.id, state: "done", exit_code: null }));
  await expect(row.locator(".state-pill")).toHaveText("Done");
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
  socket!.send(JSON.stringify({ type: "session_state_changed", session_id: "ended", state: "exited", exit_code: 0 }));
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
      await route.fulfill({ status, json: { version: "late-A" } });
      return true;
    });
    await expect.poll(() => pending).toBeGreaterThan(0);
    await addB(page);
    const finished = page.waitForEvent("requestfinished", r => r.url() === `${vite.url}/api/health`);
    release();
    await finished;
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    await expect(page.getByTestId("daemon-pill-btn")).toHaveText("Hub B vB");
  });
}
