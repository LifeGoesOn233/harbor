import { getDesktopWindowControls } from "../api/desktopBridge";

const dragEndListeners = new Set<() => void>();
let activeDragCount = 0;

export function beginResizeDrag(): void {
  activeDragCount += 1;
}

export function endResizeDrag(): void {
  if (activeDragCount === 0) return;
  activeDragCount -= 1;
  if (activeDragCount === 0) {
    for (const cb of [...dragEndListeners]) {
      cb();
    }
  }
}

export function isResizeDragging(): boolean {
  return activeDragCount > 0;
}

export function subscribeResizeDragEnd(cb: () => void): () => void {
  dragEndListeners.add(cb);
  return () => {
    dragEndListeners.delete(cb);
  };
}

/** Bridges Electron native OS window `will-resize` / `resized` signals into drag freeze refcounting. */
export function bindDesktopWindowResizeDrag(
  subscribe?: (cb: (resizing: boolean) => void) => () => void,
): () => void {
  const listener = subscribe ?? getDesktopWindowControls()?.onResizeStateChange;
  if (!listener) return () => {};
  let active = false;
  const unsubscribe = listener((resizing) => {
    if (resizing) {
      if (active) return;
      active = true;
      beginResizeDrag();
    } else if (active) {
      active = false;
      endResizeDrag();
    }
  });
  return () => {
    unsubscribe();
    if (active) {
      active = false;
      endResizeDrag();
    }
  };
}
