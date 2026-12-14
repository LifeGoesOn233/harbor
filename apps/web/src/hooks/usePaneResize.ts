import { useCallback, type MouseEvent, type RefObject } from "react";
import { beginResizeDrag, endResizeDrag } from "../utils/resizeDragState";

export function usePaneResize(
  leftWrapRef: RefObject<HTMLDivElement | null>,
  rightWrapRef: RefObject<HTMLDivElement | null>,
  showLeft: boolean,
  showRight: boolean,
  leftWidth: number,
  rightWidth: number,
) {
  return useCallback(
    (
      wrapRef: RefObject<HTMLDivElement | null>,
      onCommit: (width: number) => void,
      initial: number,
      sign: 1 | -1,
      min: number,
      max: number,
    ) =>
      (e: MouseEvent<HTMLDivElement>) => {
        e.preventDefault();
        const resizerEl = e.currentTarget;
        const startX = e.clientX;
        const startWidth = wrapRef.current?.offsetWidth ?? initial;
        let latestWidth = startWidth;
        const otherW =
          (wrapRef !== leftWrapRef && showLeft ? (leftWrapRef.current?.offsetWidth ?? leftWidth) : 0) +
          (wrapRef !== rightWrapRef && showRight
            ? (rightWrapRef.current?.offsetWidth ?? rightWidth)
            : 0);
        const resizerCount = (showLeft ? 1 : 0) + (showRight ? 1 : 0);
        const maxW = Math.min(
          max,
          Math.max(min, window.innerWidth - 320 - 58 - otherW - resizerCount * 6),
        );
        resizerEl.classList.add("dragging");
        const prevSelect = document.body.style.userSelect;
        const prevCursor = document.body.style.cursor;
        document.body.style.userSelect = "none";
        document.body.style.cursor = "col-resize";
        beginResizeDrag();

        let ended = false;
        const onMove = (ev: globalThis.MouseEvent) => {
          latestWidth = Math.max(min, Math.min(maxW, startWidth + (ev.clientX - startX) * sign));
          if (wrapRef.current) wrapRef.current.style.width = `${latestWidth}px`;
        };
        const onUp = () => {
          if (ended) return;
          ended = true;
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          window.removeEventListener("blur", onUp);
          resizerEl.classList.remove("dragging");
          document.body.style.userSelect = prevSelect;
          document.body.style.cursor = prevCursor;
          try {
            onCommit(latestWidth);
          } finally {
            endResizeDrag();
          }
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        window.addEventListener("blur", onUp);
      },
    [leftWrapRef, rightWrapRef, showLeft, showRight, leftWidth, rightWidth],
  );
}
