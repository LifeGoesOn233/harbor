import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { buildSequenceRendererHtml, createFixXtermRequestModePlugin } from "./vitePlugins";

const require = createRequire(import.meta.url);

function runHooks(plugin: ReturnType<typeof createFixXtermRequestModePlugin>, command: "build" | "serve") {
  const errors: string[] = [];
  const ctx = {
    error(message: string): never {
      errors.push(message);
      throw new Error(message);
    },
  };

  const configResolved = plugin.configResolved as ((cfg: { command: string }) => void) | undefined;
  configResolved?.({ command });
  const buildStart = plugin.buildStart as ((this: typeof ctx) => void) | undefined;
  buildStart?.call(ctx);

  const transform = plugin.transform as (
    this: typeof ctx,
    code: string,
    id: string,
  ) => { code: string; map: null } | null;
  const buildEnd = plugin.buildEnd as ((this: typeof ctx, err?: Error) => void) | undefined;

  return { ctx, errors, transform, buildEnd };
}

describe("createFixXtermRequestModePlugin", () => {
  it("patches the installed @xterm/xterm@6.0.0 entry and passes buildEnd", () => {
    const plugin = createFixXtermRequestModePlugin();
    const { ctx, transform, buildEnd } = runHooks(plugin, "build");
    const xtermPath = require.resolve("@xterm/xterm/lib/xterm.mjs");
    const source = fs.readFileSync(xtermPath, "utf8");

    const result = transform.call(ctx, source, xtermPath);
    expect(result).not.toBeNull();
    expect(result?.code).not.toBe(source);
    expect(() => buildEnd?.call(ctx)).not.toThrow();
  });

  it("fails buildEnd loudly if the xterm entry path does not match any loaded module", () => {
    const plugin = createFixXtermRequestModePlugin({
      targetPath: "@xterm/xterm/dist/renamed-entry.mjs",
    });
    const { ctx, transform, buildEnd } = runHooks(plugin, "build");
    const xtermPath = require.resolve("@xterm/xterm/lib/xterm.mjs");
    const source = fs.readFileSync(xtermPath, "utf8");

    expect(transform.call(ctx, source, xtermPath)).toBeNull();
    expect(() => buildEnd?.call(ctx)).toThrow(/did not process any module matching/);
  });

  it("fails transform loudly if the entry path matches but the regex fails to match", () => {
    const plugin = createFixXtermRequestModePlugin({
      pattern: /nonExistentPatternThatNeverMatches/,
    });
    const { ctx, transform } = runHooks(plugin, "build");
    const xtermPath = require.resolve("@xterm/xterm/lib/xterm.mjs");
    const source = fs.readFileSync(xtermPath, "utf8");

    expect(() => transform.call(ctx, source, xtermPath)).toThrow(/failed to match requestMode\(\)/);
  });
});

describe("buildSequenceRendererHtml", () => {
  it("pins offline CSP script-src hashes without http/https/unsafe-inline and validates real assets", () => {
    const mermaidPath = require.resolve("@mermaid-js/tiny/dist/mermaid.tiny.js");
    const bootstrapPath = path.join(__dirname, "src/utils/sequenceRendererBootstrap.js");
    const html = buildSequenceRendererHtml(
      fs.readFileSync(mermaidPath, "utf8"),
      fs.readFileSync(bootstrapPath, "utf8"),
    );

    const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch![1];
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/\bhttp:/);
    expect(csp).not.toMatch(/\bhttps:/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toMatch(/script-src[^;]*'self'/);

    const hashes = Array.from(csp.matchAll(/'sha256-([^']+)'/g), (m) => m[1]);
    const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
    expect(hashes).toHaveLength(2);
    expect(scripts).toHaveLength(2);
    expect(hashes).toEqual(
      scripts.map((src) => crypto.createHash("sha256").update(src, "utf8").digest("base64")),
    );
  });

  it("rejects closing script tags inside bundled scripts", () => {
    expect(() => buildSequenceRendererHtml("</script><script>alert(1)", "ok()")).toThrow(
      /forbidden <\/script/,
    );
  });
});
