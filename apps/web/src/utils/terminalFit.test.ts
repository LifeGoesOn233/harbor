import { describe, expect, it, vi } from "vitest";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { fitTerminalSafely, proposeTerminalDimensionsSafely } from "./terminalFit";

describe("fitTerminalSafely", () => {
  it("keeps column calculation stable when viewport scrollbar toggles between 0 and 8px", () => {
    let viewportDiff = 0;
    const viewport = {} as HTMLElement;
    Object.defineProperty(viewport, "offsetWidth", { get: () => 500 });
    Object.defineProperty(viewport, "clientWidth", { get: () => 500 - viewportDiff });

    const mountEl = {
      clientWidth: 800,
      clientHeight: 400,
      querySelector: () => viewport,
    } as unknown as HTMLElement;

    const resize = vi.fn();
    let curCols = 80;
    let curRows = 24;
    const term = {
      get cols() {
        return curCols;
      },
      get rows() {
        return curRows;
      },
      options: { scrollback: 10000 },
      resize: (cols: number, rows: number) => {
        resize(cols, rows);
        curCols = cols;
        curRows = rows;
      },
      _core: {
        _renderService: {
          dimensions: {
            css: {
              cell: { width: 10, height: 20 },
            },
          },
        },
      },
    } as unknown as Terminal;

    const fit = {
      proposeDimensions: () => ({ cols: 80, rows: 20 }),
    } as unknown as FitAddon;

    // Container=800, cellWidth=10, scrollbarWidth=Math.max(8,0)+2=10 => maxCols=floor(790/10)=79.
    const first = fitTerminalSafely(term, fit, mountEl);
    expect(first).toEqual({ cols: 79, rows: 20 });

    // Viewport scrollbar appears (offsetWidth - clientWidth = 8): scrollbarWidth remains 10 => cols still 79.
    viewportDiff = 8;
    const second = fitTerminalSafely(term, fit, mountEl);
    expect(second).toEqual({ cols: 79, rows: 20 });
  });

  it("proposeTerminalDimensionsSafely computes clamped size without mutating term", () => {
    const mountEl = {
      clientWidth: 800,
      clientHeight: 400,
      querySelector: () => null,
    } as unknown as HTMLElement;

    const resize = vi.fn();
    const term = {
      cols: 80,
      rows: 24,
      options: { scrollback: 10000 },
      resize,
      _core: {
        _renderService: {
          dimensions: {
            css: {
              cell: { width: 10, height: 20 },
            },
          },
        },
      },
    } as unknown as Terminal;

    const fit = {
      proposeDimensions: () => ({ cols: 80, rows: 20 }),
    } as unknown as FitAddon;

    expect(proposeTerminalDimensionsSafely(term, fit, mountEl)).toEqual({ cols: 79, rows: 20 });
    expect(resize).not.toHaveBeenCalled();
    expect(term.cols).toBe(80);
    expect(term.rows).toBe(24);
  });
});
