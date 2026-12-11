import type { LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useOverlayStore } from "../stores/overlayStore";

export function MenuAction({ icon: Icon, children, shortcut, danger, disabled, onClick }: {
  icon: LucideIcon;
  children: ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className={danger ? "term-ctx-item danger" : "term-ctx-item"} disabled={disabled} onClick={onClick}>
      <Icon aria-hidden="true" />
      {children}
      {shortcut && <span className="kbd">{shortcut}</span>}
    </button>
  );
}

export function ViewportContextMenu({ x, y, onClose, label, className = "wb-tab-context-menu", children }: {
  x: number; y: number; onClose: () => void; label?: string; className?: string; children: ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const place = () => {
      // clientX/Y and DOMRects are viewport pixels; fixed offsets inherit web UI zoom.
      const zoom = Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
      const inset = 4;
      menu.style.maxWidth = `${Math.max(0, window.innerWidth - 2 * inset) / zoom}px`;
      menu.style.maxHeight = `${Math.max(0, window.innerHeight - 2 * inset) / zoom}px`;
      const { width, height } = menu.getBoundingClientRect();
      const left = Math.max(inset, Math.min(x, window.innerWidth - inset - width));
      const top = Math.max(inset, Math.min(y, window.innerHeight - inset - height));
      menu.style.left = `${left / zoom}px`;
      menu.style.top = `${top / zoom}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(menu);
    window.addEventListener("resize", place);
    return () => { observer.disconnect(); window.removeEventListener("resize", place); };
  }, [x, y]);

  useEffect(() => {
    const unregisterOverlay = useOverlayStore.getState().registerContextMenu();
    const outside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      unregisterOverlay();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [onClose]);
  return createPortal(<div ref={menuRef} className={`term-context-menu ${className}`.trim()}
    role={label ? "menu" : undefined} aria-label={label}
    onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>{children}</div>, document.body);
}
