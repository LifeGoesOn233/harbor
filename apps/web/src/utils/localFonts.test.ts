import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  discoverLocalFonts,
  discoverLocalFontsWithSource,
  probeInstalledFonts,
  rankLocalFonts,
  resetLocalFontsCache,
} from "./localFonts";

describe("localFonts", () => {
  beforeEach(() => {
    resetLocalFontsCache();
    vi.restoreAllMocks();
    delete window.queryLocalFonts;
  });

  it("deduplicates case-insensitively and prioritizes Maple NF, Nerd Font, and mono fonts", () => {
    const ranked = rankLocalFonts([
      "Segoe UI",
      "FiraCode Nerd Font",
      "maple mono nf cn",
      "Maple Mono NF CN",
      "Inter",
      "JetBrains Mono",
    ]);
    expect(ranked).toEqual([
      "maple mono nf cn",
      "FiraCode Nerd Font",
      "JetBrains Mono",
      "Inter",
      "Segoe UI",
    ]);
  });

  it("uses window.queryLocalFonts when supported and reports installed source", async () => {
    const spy = vi.fn(async () => [
      { family: "Inter" },
      { family: "Maple Mono NF CN" },
      { family: "JetBrains Mono" },
      { family: "Inter" },
    ]);
    window.queryLocalFonts = spy;

    const first = await discoverLocalFontsWithSource();
    const second = await discoverLocalFonts();

    expect(first).toEqual({
      fonts: ["Maple Mono NF CN", "JetBrains Mono", "Inter"],
      source: "installed",
    });
    expect(second).toEqual(first.fonts);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("falls back honestly to suggested fonts when queryLocalFonts and Canvas probing cannot confirm installed fonts", async () => {
    window.queryLocalFonts = vi.fn(async () => {
      throw new DOMException("Denied", "NotAllowedError");
    });

    const result = await discoverLocalFontsWithSource();
    expect(result.source).toBe("suggested");
    expect(result.fonts.length).toBeGreaterThan(0);
    expect(result.fonts).toContain("JetBrains Mono");
  });

  it("uses Canvas metric differential comparison and rejects broken or baseline-only environments", () => {
    // Only Consolas (differs on serif) and Inter (differs on monospace) diverge from baselines.
    const detected = probeInstalledFonts((font) => {
      if (font.includes('"Consolas"') && font.endsWith("serif")) return 412;
      if (font.includes('"Inter"') && font.endsWith("monospace")) return 395;
      if (font.endsWith("monospace")) return 400;
      if (font.endsWith("sans-serif")) return 380;
      if (font.endsWith("serif")) return 370;
      return 400;
    });
    expect(detected).toEqual(["Consolas", "Inter"]);

    // Baseline-only environment (all candidates match generic fallback) returns empty list, NOT static defaults.
    const noneDetected = probeInstalledFonts((font) => {
      if (font.endsWith("monospace")) return 400;
      if (font.endsWith("sans-serif")) return 380;
      return 370;
    });
    expect(noneDetected).toEqual([]);

    // Unreliable environment where sentinel diverges returns empty list.
    const brokenSentinel = probeInstalledFonts((font) => {
      if (font.includes("__HarborFontProbeSentinel__")) return 999;
      return 400;
    });
    expect(brokenSentinel).toEqual([]);
  });
});
