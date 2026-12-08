import fs from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { createFixXtermRequestModePlugin } from "./vitePlugins";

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
