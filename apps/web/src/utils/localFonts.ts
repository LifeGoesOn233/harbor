export interface LocalFontDescriptor {
  family: string;
}

export type LocalFontDiscoverySource = "installed" | "suggested";

export interface LocalFontDiscoveryResult {
  fonts: string[];
  source: LocalFontDiscoverySource;
}

declare global {
  interface Window {
    queryLocalFonts?: () => Promise<LocalFontDescriptor[]>;
  }
}

export const FALLBACK_FONT_CANDIDATES: readonly string[] = [
  "Maple Mono NF CN",
  "Maple Mono NF",
  "JetBrainsMono Nerd Font",
  "JetBrains Mono",
  "CaskaydiaCove Nerd Font",
  "FiraCode Nerd Font",
  "Fira Code",
  "Hack Nerd Font",
  "MesloLGS NF",
  "Iosevka Nerd Font",
  "Iosevka",
  "Sarasa Mono SC",
  "Cascadia Code",
  "Cascadia Mono",
  "SF Mono",
  "Menlo",
  "Consolas",
  "DejaVu Sans Mono",
  "Liberation Mono",
  "Ubuntu Mono",
  "Noto Sans Mono",
  "Noto Sans Mono CJK SC",
  "Source Code Pro",
  "Inter",
  "Noto Sans CJK SC",
  "PingFang SC",
  "Microsoft YaHei",
  "Segoe UI",
  "Roboto",
  "SF Pro Text",
];

export const DEFAULT_SUGGESTED_FONTS: readonly string[] = [
  "JetBrains Mono",
  "Fira Code",
  "Cascadia Code",
  "SF Mono",
  "Menlo",
  "Consolas",
  "DejaVu Sans Mono",
  "Inter",
];

export function rankLocalFonts(names: Iterable<string>): string[] {
  const seen = new Set<string>();
  const fonts: string[] = [];
  for (const raw of names) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    fonts.push(trimmed);
  }

  const bucketFor = (name: string): number => {
    const lower = name.toLowerCase();
    if (lower.includes("maple") && lower.includes("nf")) return 0;
    if (lower.includes("nerd") || lower.includes(" nf")) return 1;
    if (
      /(mono|code|consolas|menlo|iosevka|fira|meslo|hack|sarasa)/i.test(lower)
    ) {
      return 2;
    }
    return 3;
  };

  fonts.sort((a, b) => {
    const diff = bucketFor(a) - bucketFor(b);
    if (diff !== 0) return diff;
    return a.toLowerCase().localeCompare(b.toLowerCase());
  });
  return fonts;
}

const FONT_PROBE_SAMPLE = "mmmmmmmmmmlli10OQWM@#%&+-=>|<~";
const FONT_PROBE_BASELINES = ["monospace", "sans-serif", "serif"] as const;
const FONT_PROBE_SIZE_PX = 72;
const FONT_PROBE_EPSILON = 0.01;

function createCanvasWidthMeasurer(): ((font: string, sample: string) => number | null) | null {
  if (typeof document === "undefined") return null;
  try {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext?.("2d");
    if (!ctx || typeof ctx.measureText !== "function") return null;
    return (font: string, sample: string) => {
      ctx.font = font;
      const w = ctx.measureText(sample)?.width;
      return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : null;
    };
  } catch {
    return null;
  }
}

/**
 * Uses Canvas 2D metric differential comparison against generic baselines
 * (`monospace`, `sans-serif`, `serif`) to detect locally installed fonts when
 * `window.queryLocalFonts` is unavailable or denied. Returns `[]` if no candidate
 * can be genuinely verified as installed.
 */
export function probeInstalledFonts(
  measureWidth?: (font: string, sample: string) => number | null,
): string[] {
  const measurer = measureWidth ?? createCanvasWidthMeasurer();
  if (!measurer) return [];

  const baselineWidths = new Map<string, number>();
  for (const base of FONT_PROBE_BASELINES) {
    try {
      const w = measurer(`${FONT_PROBE_SIZE_PX}px ${base}`, FONT_PROBE_SAMPLE);
      if (typeof w !== "number" || !Number.isFinite(w) || w <= 0) {
        return [];
      }
      baselineWidths.set(base, w);
    } catch {
      return [];
    }
  }

  // Reject environments whose text measurement diverges on an impossible sentinel family.
  for (const base of FONT_PROBE_BASELINES) {
    try {
      const w = measurer(
        `${FONT_PROBE_SIZE_PX}px "__HarborFontProbeSentinel__", ${base}`,
        FONT_PROBE_SAMPLE,
      );
      const baseW = baselineWidths.get(base)!;
      if (typeof w !== "number" || Math.abs(w - baseW) > FONT_PROBE_EPSILON) {
        return [];
      }
    } catch {
      return [];
    }
  }

  const detected: string[] = [];
  for (const candidate of FALLBACK_FONT_CANDIDATES) {
    const quoted = candidate.replaceAll('"', '\\"');
    let installed = false;
    for (const base of FONT_PROBE_BASELINES) {
      try {
        const w = measurer(
          `${FONT_PROBE_SIZE_PX}px "${quoted}", ${base}`,
          FONT_PROBE_SAMPLE,
        );
        const baseW = baselineWidths.get(base)!;
        if (typeof w === "number" && Number.isFinite(w) && Math.abs(w - baseW) > FONT_PROBE_EPSILON) {
          installed = true;
          break;
        }
      } catch {
        // ignore individual candidate failure
      }
    }
    if (installed) {
      detected.push(candidate);
    }
  }
  return rankLocalFonts(detected);
}

let cachedResult: LocalFontDiscoveryResult | null = null;
let inflightDiscovery: Promise<LocalFontDiscoveryResult> | null = null;

export function resetLocalFontsCache(): void {
  cachedResult = null;
  inflightDiscovery = null;
}

export async function discoverLocalFontsWithSource(opts?: {
  force?: boolean;
}): Promise<LocalFontDiscoveryResult> {
  if (!opts?.force && cachedResult !== null) {
    return cachedResult;
  }
  if (!opts?.force && inflightDiscovery) {
    return inflightDiscovery;
  }

  const run = (async (): Promise<LocalFontDiscoveryResult> => {
    if (typeof window !== "undefined" && typeof window.queryLocalFonts === "function") {
      try {
        const descriptors = await window.queryLocalFonts();
        const families = descriptors
          .map((d) => (typeof d?.family === "string" ? d.family : ""))
          .filter((name) => name.trim().length > 0);
        if (families.length > 0) {
          cachedResult = { fonts: rankLocalFonts(families), source: "installed" };
          return cachedResult;
        }
      } catch {
        // Fall through to Canvas metric probing when permission is denied or blocked.
      }
    }

    const probed = probeInstalledFonts();
    if (probed.length > 0) {
      cachedResult = { fonts: probed, source: "installed" };
      return cachedResult;
    }

    cachedResult = {
      fonts: rankLocalFonts(DEFAULT_SUGGESTED_FONTS),
      source: "suggested",
    };
    return cachedResult;
  })();

  inflightDiscovery = run;
  try {
    return await run;
  } finally {
    if (inflightDiscovery === run) {
      inflightDiscovery = null;
    }
  }
}

export async function discoverLocalFonts(opts?: { force?: boolean }): Promise<string[]> {
  return (await discoverLocalFontsWithSource(opts)).fonts;
}
