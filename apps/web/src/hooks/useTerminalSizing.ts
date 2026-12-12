import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { useCallback, useRef, type MutableRefObject } from "react";
import { harborWs } from "../api/client";
import { fitTerminalSafely } from "../utils/terminalFit";

interface UseTerminalSizingArgs {
  sessionId: string;
  containerRef: MutableRefObject<HTMLDivElement | null>;
  termRef: MutableRefObject<Terminal | null>;
  fitRef: MutableRefObject<FitAddon | null>;
  visibleRef: MutableRefObject<boolean>;
  canAcceptInputRef?: MutableRefObject<boolean>;
}

/**
 * Coordinates safe viewport fitting, font/DPR refits, ResizeObserver settling,
 * and 100ms trailing-edge debounced backend `sendPtyResize` (canceling obsolete intermediate targets).
 */
export function useTerminalSizing({
  sessionId,
  containerRef,
  termRef,
  fitRef,
  visibleRef,
  canAcceptInputRef,
}: UseTerminalSizingArgs) {
  const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const ptyResizeTimerRef = useRef<number | null>(null);

  const fitAndResize = useCallback(
    (forceRefresh = false, immediateBackendResize = false) => {
      const el = containerRef.current;
      const fit = fitRef.current;
      const term = termRef.current;
      if (!visibleRef.current || !el || !fit || !term) return;
      if (el.offsetWidth === 0 || el.offsetHeight === 0) return;

      try {
        // Cancel any stale pending resize target before measuring the current viewport.
        if (ptyResizeTimerRef.current !== null) {
          window.clearTimeout(ptyResizeTimerRef.current);
          ptyResizeTimerRef.current = null;
        }
        const fitted = fitTerminalSafely(term, fit, el);
        if (!fitted) return;
        const canSendResize = canAcceptInputRef ? canAcceptInputRef.current : true;
        const last = lastSentSizeRef.current;
        const sizeChanged = !last || last.cols !== fitted.cols || last.rows !== fitted.rows;

        if (canSendResize && (!last || immediateBackendResize)) {
          if (immediateBackendResize || sizeChanged) {
            lastSentSizeRef.current = { cols: fitted.cols, rows: fitted.rows };
            harborWs.sendPtyResize(sessionId, fitted.cols, fitted.rows);
          }
        } else if (canSendResize && sizeChanged) {
          // Debounce backend SIGWINCH on continuous drag resizes and read live term size when firing.
          ptyResizeTimerRef.current = window.setTimeout(() => {
            ptyResizeTimerRef.current = null;
            const liveTerm = termRef.current;
            if (!liveTerm || !visibleRef.current) return;
            if (canAcceptInputRef && !canAcceptInputRef.current) return;
            const targetCols = liveTerm.cols;
            const targetRows = liveTerm.rows;
            const prevSent = lastSentSizeRef.current;
            if (!prevSent || prevSent.cols !== targetCols || prevSent.rows !== targetRows) {
              lastSentSizeRef.current = { cols: targetCols, rows: targetRows };
              harborWs.sendPtyResize(sessionId, targetCols, targetRows);
            }
          }, 100);
        }

        if (forceRefresh) {
          term.refresh(0, Math.max(0, term.rows - 1));
        }
      } catch {
        // ignore transient fit errors while container is hidden
      }
    },
    [sessionId, containerRef, termRef, fitRef, visibleRef, canAcceptInputRef],
  );

  const attachObservers = useCallback(
    (el: HTMLElement, onBeforeFontRefit: () => void) => {
      let resizeTimer: number | null = null;
      let resizeRaf: number | null = null;
      let fontsCancelled = false;

      const scheduleFontRefit = () => {
        window.requestAnimationFrame(() => {
          if (!visibleRef.current) return;
          onBeforeFontRefit();
          fitAndResize(true, false);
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
        scheduleFontRefit();
        armDprListener();
      };
      const armDprListener = () => {
        if (typeof window === "undefined" || !window.matchMedia) return;
        dprMedia = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
        dprMedia.addEventListener("change", onDprChange, { once: true });
      };
      armDprListener();

      const ro = new ResizeObserver(() => {
        if (!visibleRef.current) return;
        if (resizeRaf !== null) {
          window.cancelAnimationFrame(resizeRaf);
        }
        resizeRaf = window.requestAnimationFrame(() => {
          resizeRaf = null;
          fitAndResize(false, false);
        });
        if (resizeTimer !== null) {
          window.clearTimeout(resizeTimer);
        }
        resizeTimer = window.setTimeout(() => {
          resizeTimer = null;
          fitAndResize(false, false);
        }, 60);
      });
      ro.observe(el);

      return () => {
        fontsCancelled = true;
        fonts?.removeEventListener?.("loadingdone", onFontsLoaded);
        dprMedia?.removeEventListener("change", onDprChange);
        if (resizeRaf !== null) window.cancelAnimationFrame(resizeRaf);
        if (resizeTimer !== null) window.clearTimeout(resizeTimer);
        if (ptyResizeTimerRef.current !== null) {
          window.clearTimeout(ptyResizeTimerRef.current);
          ptyResizeTimerRef.current = null;
        }
        ro.disconnect();
        lastSentSizeRef.current = null;
      };
    },
    [fitAndResize, visibleRef],
  );

  return { fitAndResize, attachObservers };
}
