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

/**
 * Safely computes and applies terminal cols/rows against an unpadded mount container,
 * clamping FitAddon's proposal to avoid bottom prompt clipping and right-edge overflow.
 */
export function fitTerminalSafely(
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
      const viewport = mountEl.querySelector<HTMLElement>(".xterm-viewport");
      if (viewport) {
        const measured = viewport.offsetWidth - viewport.clientWidth;
        scrollbarWidth = measured > 0 ? measured + 2 : 10;
      } else {
        scrollbarWidth = 10;
      }
    }
    const maxRows = Math.max(1, Math.floor(mountEl.clientHeight / cell.height));
    const maxCols = Math.max(2, Math.floor((mountEl.clientWidth - scrollbarWidth) / cell.width));
    rows = Math.max(1, Math.min(rows, maxRows));
    cols = Math.max(2, Math.min(cols, maxCols));
  }

  if (term.cols !== cols || term.rows !== rows) {
    term.resize(cols, rows);
  }

  return { cols: term.cols, rows: term.rows };
}
