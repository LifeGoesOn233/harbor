import { describe, expect, it, vi } from "vitest";
import {
  beginResizeDrag,
  bindDesktopWindowResizeDrag,
  endResizeDrag,
  isResizeDragging,
  subscribeResizeDragEnd,
} from "./resizeDragState";

describe("resizeDragState", () => {
  it("freezes while refcounted drags are active and notifies listeners at 0ms when final drag ends", () => {
    const onDragEnd = vi.fn();
    const unsub = subscribeResizeDragEnd(onDragEnd);

    expect(isResizeDragging()).toBe(false);
    beginResizeDrag();
    expect(isResizeDragging()).toBe(true);
    beginResizeDrag();
    endResizeDrag();
    expect(isResizeDragging()).toBe(true);
    expect(onDragEnd).not.toHaveBeenCalled();

    endResizeDrag();
    expect(isResizeDragging()).toBe(false);
    expect(onDragEnd).toHaveBeenCalledTimes(1);

    unsub();
  });

  it("bridges desktop window resize events idempotently and cleans up if unmounted mid-resize", () => {
    const onDragEnd = vi.fn();
    const unsubEnd = subscribeResizeDragEnd(onDragEnd);
    let emit: ((resizing: boolean) => void) | null = null;
    const unsubSource = vi.fn();

    const dispose = bindDesktopWindowResizeDrag((cb) => {
      emit = cb;
      return unsubSource;
    });

    expect(isResizeDragging()).toBe(false);
    emit!(true);
    emit!(true);
    expect(isResizeDragging()).toBe(true);
    expect(onDragEnd).not.toHaveBeenCalled();

    emit!(false);
    emit!(false);
    expect(isResizeDragging()).toBe(false);
    expect(onDragEnd).toHaveBeenCalledTimes(1);

    // Unmounting while a native resize is active must release its drag hold cleanly.
    emit!(true);
    expect(isResizeDragging()).toBe(true);
    dispose();
    expect(unsubSource).toHaveBeenCalledTimes(1);
    expect(isResizeDragging()).toBe(false);
    expect(onDragEnd).toHaveBeenCalledTimes(2);

    unsubEnd();
  });
});
