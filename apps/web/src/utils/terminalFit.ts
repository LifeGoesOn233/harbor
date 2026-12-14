import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";

interface XtermCellDimensions {
  _core?: {
    _renderService?: {
      dimensions?: {
        css?: {
          cell?: {
            width?: number;
            height?: number;
          };
        };
      };
    };
  };
}

let cachedPlatformScrollbarWidth: number | null = null;

function measurePlatformScrollbarWidth(): number {
  if (cachedPlatformScrollbarWidth !== null) {
    return cachedPlatformScrollbarWidth;
  }
  if (typeof document === "undefined" || !document.body) {
    return 8;
  }
  try {
    const probe = document.createElement("div");
    probe.style.position = "fixed";
    probe.style.left = "-9999px";
    probe.style.top = "-9999px";
    probe.style.width = "100px";
    probe.style.height = "100px";
    probe.style.overflowY = "scroll";
    probe.style.visibility = "hidden";
    document.body.appendChild(probe);
    const w = probe.offsetWidth - probe.clientWidth;
    document.body.removeChild(probe);
    cachedPlatformScrollbarWidth = w > 0 ? w : 8;
  } catch {
    cachedPlatformScrollbarWidth = 8;
  }
  return cachedPlatformScrollbarWidth;
}

/**
 * Safely computes and applies terminal cols/rows against an unpadded mount container,
 * clamping FitAddon's proposal to avoid bottom prompt clipping and right-edge overflow.
 */
export function proposeTerminalDimensionsSafely(
  term: Terminal,
  fit: FitAddon,
  mountEl: HTMLElement,
): { cols: number; rows: number } | null {
  if (mountEl.clientWidth <= 0 || mountEl.clientHeight <= 0) {
    return null;
  }

  const proposed = fit.proposeDimensions();
  if (!proposed || Number.isNaN(proposed.cols) || Number.isNaN(proposed.rows)) {
    return null;
  }

  let cols = Math.max(2, proposed.cols);
  let rows = Math.max(1, proposed.rows);

  const cell = (term as unknown as XtermCellDimensions)._core?._renderService?.dimensions?.css
    ?.cell;
  if (cell && cell.width && cell.width > 0 && cell.height && cell.height > 0) {
    let scrollbarWidth = 0;
    if (term.options.scrollback !== 0) {
      const baseWidth = measurePlatformScrollbarWidth();
      const viewport = mountEl.querySelector<HTMLElement>(".xterm-viewport");
      const measured = viewport ? Math.max(0, viewport.offsetWidth - viewport.clientWidth) : 0;
      scrollbarWidth = Math.max(baseWidth, measured) + 2;
    }
    const maxRows = Math.max(1, Math.floor(mountEl.clientHeight / cell.height));
    const maxCols = Math.max(2, Math.floor((mountEl.clientWidth - scrollbarWidth) / cell.width));
    rows = Math.max(1, Math.min(rows, maxRows));
    cols = Math.max(2, Math.min(cols, maxCols));
  }

  return { cols, rows };
}

export function fitTerminalSafely(
  term: Terminal,
  fit: FitAddon,
  mountEl: HTMLElement,
): { cols: number; rows: number } | null {
  const next = proposeTerminalDimensionsSafely(term, fit, mountEl);
  if (!next) {
    return null;
  }

  if (term.cols !== next.cols || term.rows !== next.rows) {
    term.resize(next.cols, next.rows);
  }

  return { cols: term.cols, rows: term.rows };
}
