import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { useCallback, useRef, type MutableRefObject } from "react";
import { harborWs } from "../api/client";
import { refreshTerminalRenderer } from "../api/webglPool";
import { isResizeDragging, subscribeResizeDragEnd } from "../utils/resizeDragState";
import { fitTerminalSafely, proposeTerminalDimensionsSafely } from "../utils/terminalFit";

const OS_WINDOW_RESIZE_DEBOUNCE_MS = 150;
const DEFERRED_LOCAL_RESIZE_FALLBACK_MS = 1800;

interface UseTerminalSizingArgs {
  sessionId: string;
  containerRef: MutableRefObject<HTMLDivElement | null>;
  termRef: MutableRefObject<Terminal | null>;
  fitRef: MutableRefObject<FitAddon | null>;
  visibleRef: MutableRefObject<boolean>;
  canAcceptInputRef?: MutableRefObject<boolean>;
  deferLocalResizeRef?: MutableRefObject<boolean>;
}

/**
 * Coordinates safe viewport fitting, font/DPR refits, sash drag freeze with 0ms commit
 * on pointer release, single-stage 150ms trailing OS window resize debounce, and zero
 * redundant SIGWINCH when container dimensions match the server's tracked size.
 */
export function useTerminalSizing({
  sessionId,
  containerRef,
  termRef,
  fitRef,
  visibleRef,
  canAcceptInputRef,
  deferLocalResizeRef,
}: UseTerminalSizingArgs) {
  const hasServerSizeRef = useRef(false);
  const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const osResizeTimerRef = useRef<number | null>(null);
  const pendingLocalResizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const pendingLocalResizeTimerRef = useRef<number | null>(null);

  const clearPendingLocalResize = useCallback(() => {
    if (pendingLocalResizeTimerRef.current !== null) {
      window.clearTimeout(pendingLocalResizeTimerRef.current);
      pendingLocalResizeTimerRef.current = null;
    }
    pendingLocalResizeRef.current = null;
  }, []);

  const flushPendingLocalResize = useCallback(() => {
    if (pendingLocalResizeTimerRef.current !== null) {
      window.clearTimeout(pendingLocalResizeTimerRef.current);
      pendingLocalResizeTimerRef.current = null;
    }
    const pending = pendingLocalResizeRef.current;
    pendingLocalResizeRef.current = null;
    const term = termRef.current;
    if (pending && term && (term.cols !== pending.cols || term.rows !== pending.rows)) {
      term.resize(pending.cols, pending.rows);
    }
  }, [termRef]);

  const setServerSize = useCallback((cols: number, rows: number) => {
    hasServerSizeRef.current = true;
    if (cols > 0 && rows > 0) {
      lastSentSizeRef.current = { cols, rows };
    }
  }, []);

  const resetServerSize = useCallback(() => {
    hasServerSizeRef.current = false;
    lastSentSizeRef.current = null;
    clearPendingLocalResize();
  }, [clearPendingLocalResize]);

  const fitLocalOnly = useCallback(() => {
    if (isResizeDragging()) {
      return null;
    }
    const el = containerRef.current;
    const fit = fitRef.current;
    const term = termRef.current;
    if (!visibleRef.current || !el || !fit || !term) return null;
    if (el.offsetWidth === 0 || el.offsetHeight === 0) return null;
    try {
      return fitTerminalSafely(term, fit, el);
    } catch {
      return null;
    }
  }, [containerRef, termRef, fitRef, visibleRef]);

  const fitAndResize = useCallback(
    (clearAtlas = false, _immediateBackendResize = false) => {
      if (isResizeDragging()) {
        return;
      }
      const el = containerRef.current;
      const fit = fitRef.current;
      const term = termRef.current;
      if (!visibleRef.current || !el || !fit || !term) return;
      if (el.offsetWidth === 0 || el.offsetHeight === 0) return;

      try {
        if (osResizeTimerRef.current !== null) {
          window.clearTimeout(osResizeTimerRef.current);
          osResizeTimerRef.current = null;
        }
        const proposed = proposeTerminalDimensionsSafely(term, fit, el);
        if (!proposed) return;

        const canSendResize = canAcceptInputRef ? canAcceptInputRef.current : true;
        const deferLocal =
          Boolean(deferLocalResizeRef?.current) &&
          hasServerSizeRef.current &&
          canSendResize &&
          !clearAtlas;

        let fitted = proposed;
        if (deferLocal) {
          if (term.cols !== proposed.cols || term.rows !== proposed.rows) {
            const pendingChanged =
              !pendingLocalResizeRef.current ||
              pendingLocalResizeRef.current.cols !== proposed.cols ||
              pendingLocalResizeRef.current.rows !== proposed.rows;
            pendingLocalResizeRef.current = proposed;
            if (pendingChanged || pendingLocalResizeTimerRef.current === null) {
              if (pendingLocalResizeTimerRef.current !== null) {
                window.clearTimeout(pendingLocalResizeTimerRef.current);
              }
              pendingLocalResizeTimerRef.current = window.setTimeout(() => {
                pendingLocalResizeTimerRef.current = null;
                flushPendingLocalResize();
              }, DEFERRED_LOCAL_RESIZE_FALLBACK_MS);
            }
          } else {
            clearPendingLocalResize();
          }
        } else {
          clearPendingLocalResize();
          const applied = fitTerminalSafely(term, fit, el);
          if (!applied) return;
          fitted = applied;
        }

        if (hasServerSizeRef.current) {
          const last = lastSentSizeRef.current;
          const sizeChanged = !last || last.cols !== fitted.cols || last.rows !== fitted.rows;

          if (canSendResize && sizeChanged) {
            lastSentSizeRef.current = { cols: fitted.cols, rows: fitted.rows };
            harborWs.sendPtyResize(sessionId, fitted.cols, fitted.rows);
          }
        }

        if (clearAtlas) {
          refreshTerminalRenderer(term, true);
        }
      } catch {
        // ignore transient fit errors while container is hidden
      }
    },
    [
      sessionId,
      containerRef,
      termRef,
      fitRef,
      visibleRef,
      canAcceptInputRef,
      deferLocalResizeRef,
      clearPendingLocalResize,
      flushPendingLocalResize,
    ],
  );

  const attachObservers = useCallback(
    (el: HTMLElement, onBeforeFontRefit: () => void) => {
      let fontsCancelled = false;

      const scheduleFontRefit = () => {
        window.requestAnimationFrame(() => {
          if (!visibleRef.current || isResizeDragging()) return;
          onBeforeFontRefit();
          fitAndResize(true, true);
        });
      };

      const fonts = typeof document !== "undefined" ? document.fonts : undefined;
      void fonts?.ready?.then(() => {
        if (!fontsCancelled) scheduleFontRefit();
      });
      const onFontsLoaded = () => {
        if (!fontsCancelled) scheduleFontRefit();
      };
      fonts?.addEventListener?.("loadingdone", onFontsLoaded);

      let dprMedia: MediaQueryList | null = null;
      const onDprChange = () => {
        if (termRef.current) {
          refreshTerminalRenderer(termRef.current, true);
        }
        scheduleFontRefit();
        armDprListener();
      };
      const armDprListener = () => {
        if (typeof window === "undefined" || !window.matchMedia) return;
        dprMedia = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
        dprMedia.addEventListener("change", onDprChange, { once: true });
      };
      armDprListener();

      const unsubDragEnd = subscribeResizeDragEnd(() => {
        if (!visibleRef.current) return;
        // Commit frontend term.resize() + backend sendPtyResize() synchronously (0ms) on release
        // without flushing WebGL glyph textures on routine layout resizes.
        fitAndResize(false, true);
      });

      const ro = new ResizeObserver(() => {
        if (!visibleRef.current) return;
        if (isResizeDragging()) {
          // Freeze both term.resize() and backend SIGWINCH while dragging internal sashes.
          if (osResizeTimerRef.current !== null) {
            window.clearTimeout(osResizeTimerRef.current);
            osResizeTimerRef.current = null;
          }
          return;
        }
        if (osResizeTimerRef.current !== null) {
          window.clearTimeout(osResizeTimerRef.current);
        }
        osResizeTimerRef.current = window.setTimeout(() => {
          osResizeTimerRef.current = null;
          if (!visibleRef.current || isResizeDragging()) return;
          fitAndResize(false, true);
        }, OS_WINDOW_RESIZE_DEBOUNCE_MS);
      });
      ro.observe(el);

      return () => {
        fontsCancelled = true;
        fonts?.removeEventListener?.("loadingdone", onFontsLoaded);
        dprMedia?.removeEventListener("change", onDprChange);
        unsubDragEnd();
        if (osResizeTimerRef.current !== null) {
          window.clearTimeout(osResizeTimerRef.current);
          osResizeTimerRef.current = null;
        }
        ro.disconnect();
        hasServerSizeRef.current = false;
        lastSentSizeRef.current = null;
        clearPendingLocalResize();
      };
    },
    [fitAndResize, visibleRef, termRef, clearPendingLocalResize],
  );

  return {
    fitLocalOnly,
    fitAndResize,
    setServerSize,
    resetServerSize,
    clearPendingLocalResize,
    flushPendingLocalResize,
    hasPendingLocalResize: () => pendingLocalResizeRef.current !== null,
    attachObservers,
  };
}
