import { expect, test } from "@playwright/test";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import {
  createTempFixtures,
  ensureProjectRegistered,
  findFreePort,
  gotoHarbor,
  launchSessionAndWait,
  repoRoot,
  startIsolatedDaemon,
  typeInActiveTerminal,
  waitForTerminalText,
  type RunningDaemon,
  type TempFixtures,
} from "./helpers/harborEnv";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

interface StaticProxyServer {
  url: string;
  stop: () => Promise<void>;
}

async function startDistServer(distDir: string, daemonPort: number): Promise<StaticProxyServer> {
  const port = await findFreePort();
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (reqUrl.pathname.startsWith("/api/")) {
      const upstream = http.request(
        {
          host: "127.0.0.1",
          port: daemonPort,
          method: req.method,
          path: reqUrl.pathname + reqUrl.search,
          headers: req.headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end("upstream error");
      });
      req.pipe(upstream);
      return;
    }

    const rel = reqUrl.pathname === "/" ? "index.html" : reqUrl.pathname.replace(/^\/+/, "");
    const resolved = path.resolve(distDir, rel);
    if (!resolved.startsWith(distDir + path.sep) && resolved !== path.join(distDir, "index.html")) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.setHeader("Content-Type", MIME_TYPES[ext] ?? "application/octet-stream");
    fs.createReadStream(resolved).pipe(res);
  });

  server.on("upgrade", (req, socket, head) => {
    const upstream = net.connect(daemonPort, "127.0.0.1", () => {
      const rawHeaders = Object.entries(req.headers)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v ?? ""}`)
        .join("\r\n");
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${rawHeaders}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let fixtures: TempFixtures;
let daemon: RunningDaemon;
let distServer: StaticProxyServer;

test.beforeAll(async () => {
  const distDir = path.join(repoRoot, "apps", "web", "dist");
  if (!fs.existsSync(path.join(distDir, "index.html"))) {
    throw new Error(`Missing ${path.join(distDir, "index.html")}. Run: pnpm build:web`);
  }
  fixtures = createTempFixtures();
  daemon = await startIsolatedDaemon({
    port: await findFreePort(),
    dataDir: fixtures.dataDir,
  });
  distServer = await startDistServer(distDir, daemon.port);
});

test.afterAll(async () => {
  await distServer?.stop();
  await daemon?.stop();
  fixtures?.cleanup();
});

test("renders Mermaid sequence diagrams under production dist CSP and preserves invalid source", async ({ page }) => {
  const pageErrors: string[] = [];
  const cspErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error" && /Content Security Policy|Refused to/i.test(msg.text())) {
      cspErrors.push(msg.text());
    }
  });

  const probe = "https://diagram-resource.invalid/image.png";
  const externalRequests: string[] = [];
  await page.route(`${probe}*`, (route) => {
    externalRequests.push(route.request().url());
    return route.abort();
  });

  const invalid = "sequenceDiagram\nnot a valid message";
  const valid = `sequenceDiagram\nClient->>Server: Request\nNote over Client: <img src="${probe}">\nServer-->>Client: Response`;
  fs.writeFileSync(
    path.join(fixtures.alphaPath, "sequences-prod.md"),
    `\`\`\`mermaid\n${invalid}\n\`\`\`\n\n\`\`\`mermaid\n${valid}\n\`\`\`\n`,
  );

  await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
  await gotoHarbor(page, distServer.url);

  const hasProdCsp = await page.evaluate(() =>
    Boolean(document.querySelector('meta[http-equiv="Content-Security-Policy"]')),
  );
  expect(hasProdCsp).toBe(true);

  await page.locator(".project-card", { hasText: "proj-alpha" }).click();
  await launchSessionAndWait(page, () =>
    page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
  );
  await page.locator(".tree-row", { hasText: "sequences-prod.md" }).click();

  const preview = page.locator(".pane-preview");
  const image = preview.getByRole("img", { name: "Mermaid sequence diagram" });
  await expect(image).toBeVisible();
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
  expect(diagram.labels).toEqual(expect.arrayContaining(["Client", "Server", "Request", "Response"]));
  expect(diagram.messages).toBe(2);
  expect(externalRequests).toEqual([]);
  await expect(preview.locator("pre code")).toHaveText([invalid]);
  expect(pageErrors).toEqual([]);
  expect(cspErrors).toEqual([]);
});

test("isolates lazy modal and preview chunk 404 failures without blanking live terminal and recovers on Retry", async ({
  page,
}) => {
  await ensureProjectRegistered(daemon.url, fixtures.alphaPath, "proj-alpha");
  fs.writeFileSync(path.join(fixtures.alphaPath, "README.md"), "# Chunk Failure Test\n");
  fs.copyFileSync(
    path.join(repoRoot, "apps/desktop/icons/32x32.png"),
    path.join(fixtures.alphaPath, "thumb.png"),
  );
  await gotoHarbor(page, distServer.url);

  const fetchedAssets: string[] = [];
  page.on("request", (req) => {
    const url = req.url();
    if (url.includes("/assets/")) {
      fetchedAssets.push(url);
    }
  });

  await page.locator(".project-card", { hasText: "proj-alpha" }).click();
  const sid = await launchSessionAndWait(page, () =>
    page.locator(".agent-stage-body").getByRole("button", { name: "Shell", exact: true }).click(),
  );
  await typeInActiveTerminal(page, "echo BEFORE_CHUNK_404", sid);
  await waitForTerminalText(page, sid, "BEFORE_CHUNK_404");

  // 1. Lazy PreviewStage 404 before any preview opens -> live terminal survives -> Retry recovers cleanly.
  await page.route("**/assets/PreviewStage-*.js", (route) =>
    route.fulfill({ status: 404, body: "not found" }),
  );
  await page.locator(".tree-row", { hasText: "thumb.png" }).first().click();
  const previewErr = page.getByTestId("preview-chunk-error");
  await expect(previewErr).toBeVisible();
  await expect(page.locator(`.terminal-pane-wrap[data-session-id="${sid}"]`)).toBeVisible();

  await page.unroute("**/assets/PreviewStage-*.js");
  await previewErr.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.locator(".pane-preview img")).toBeVisible();
  // Opening a lightweight PNG still must NOT pull CodeMirror or Markdown chunks.
  expect(fetchedAssets.some((u) => /(^|\/)(codemirror|markdown)-/.test(u))).toBe(false);

  // 2. Lazy SettingsModal 404 failure -> live terminal survives -> Retry recovers after unroute.
  await page.route("**/assets/SettingsModal-*.js", (route) =>
    route.fulfill({ status: 404, body: "not found" }),
  );
  await page.locator('button[aria-label="Appearance, Font and Shortcuts Settings"]').click();
  const modalErr = page.getByTestId("overlay-chunk-error");
  await expect(modalErr).toBeVisible();
  const rootChildrenAfterModalFail = await page.evaluate(
    () => document.getElementById("root")?.childElementCount ?? 0,
  );
  expect(rootChildrenAfterModalFail).toBeGreaterThan(0);

  await page.unroute("**/assets/SettingsModal-*.js");
  await modalErr.getByRole("button", { name: "Retry", exact: true }).click();
  const settingsModal = page.locator(".modal", { hasText: "Settings" });
  await expect(settingsModal).toBeVisible();
  await settingsModal.getByRole("button", { name: "Done", exact: true }).click();
  await expect(settingsModal).toBeHidden();

  await typeInActiveTerminal(page, "echo AFTER_MODAL_CHUNK_FAIL", sid);
  await waitForTerminalText(page, sid, "AFTER_MODAL_CHUNK_FAIL");

  // 3. Lazy MarkdownPreviewBody 404 failure -> Retry recovers after unroute.
  await page.route("**/assets/MarkdownPreviewBody-*.js", (route) =>
    route.fulfill({ status: 404, body: "not found" }),
  );
  await page.locator(".tree-row", { hasText: "README.md" }).first().click();
  await expect(previewErr).toBeVisible();
  await expect(page.locator(`.terminal-pane-wrap[data-session-id="${sid}"]`)).toBeVisible();

  await page.unroute("**/assets/MarkdownPreviewBody-*.js");
  await previewErr.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.locator(".pane-preview")).toContainText("Chunk Failure Test");

  await typeInActiveTerminal(page, "echo STILL_ALIVE_AFTER_CHUNK_FAIL", sid);
  await waitForTerminalText(page, sid, "STILL_ALIVE_AFTER_CHUNK_FAIL");
});
