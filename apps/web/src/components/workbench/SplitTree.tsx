import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { beginResizeDrag, endResizeDrag } from "../../utils/resizeDragState";
import type { LayoutNode, PaneNode, SplitDirection } from "../../utils/workbenchLayout";

interface SplitTreeProps {
  node: LayoutNode;
  stageMaximized: boolean;
  renderPane: (pane: PaneNode) => ReactNode;
  onUpdateSplitRatio: (splitId: string, ratio: number) => void;
}

export function SplitTree({
  node,
  stageMaximized,
  renderPane,
  onUpdateSplitRatio,
}: SplitTreeProps) {
  const startSplitResize = (splitId: string, direction: SplitDirection) => {
    return (e: ReactMouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const splitEl = e.currentTarget.parentElement;
      if (!splitEl) return;
      const rect = splitEl.getBoundingClientRect();
      const total = direction === "horizontal" ? rect.width : rect.height;
      if (total <= 20) return;

      const resizerEl = e.currentTarget;
      const firstChild = resizerEl.previousElementSibling as HTMLElement | null;
      const secondChild = resizerEl.nextElementSibling as HTMLElement | null;
      let latestRatio: number | null = null;

      resizerEl.classList.add("dragging");
      const prevSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      document.body.style.userSelect = "none";
      document.body.style.cursor = direction === "horizontal" ? "col-resize" : "row-resize";
      beginResizeDrag();

      let ended = false;
      const onMove = (ev: MouseEvent) => {
        const pos = direction === "horizontal" ? ev.clientX - rect.left : ev.clientY - rect.top;
        const ratio = Math.max(0.15, Math.min(0.85, pos / total));
        latestRatio = ratio;
        if (firstChild && secondChild) {
          firstChild.style.flex = `${ratio} 1 0%`;
          secondChild.style.flex = `${1 - ratio} 1 0%`;
        }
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
          if (latestRatio !== null) {
            onUpdateSplitRatio(splitId, latestRatio);
          }
        } finally {
          endResizeDrag();
        }
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onUp);
    };
  };

  if (node.type === "pane") {
    return <>{renderPane(node)}</>;
  }

  const [first, second] = node.children;
  return (
    <div
      key={node.id}
      className={`wb-split wb-split-${node.direction}`}
      data-split-id={node.id}
      data-split-direction={node.direction}
    >
      <div className="wb-split-child" style={{ flex: stageMaximized ? 1 : `${node.ratio} 1 0%` }}>
        <SplitTree
          node={first}
          stageMaximized={stageMaximized}
          renderPane={renderPane}
          onUpdateSplitRatio={onUpdateSplitRatio}
        />
      </div>
      <div
        className={`wb-resizer wb-resizer-${node.direction}`}
        onMouseDown={startSplitResize(node.id, node.direction)}
      />
      <div className="wb-split-child" style={{ flex: stageMaximized ? 1 : `${1 - node.ratio} 1 0%` }}>
        <SplitTree
          node={second}
          stageMaximized={stageMaximized}
          renderPane={renderPane}
          onUpdateSplitRatio={onUpdateSplitRatio}
        />
      </div>
    </div>
  );
}
