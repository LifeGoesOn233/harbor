import { useEffect, useMemo, useRef, type MouseEvent, type RefObject, type SyntheticEvent } from "react";
import { harborApi } from "../../api/client";
import { canOpenOwnedPath, desktopOwnsPaths, openOwnedPath } from "../../api/desktopPaths";
import type { SessionSummary } from "../../generated";
import { renderMarkdownToSafeHtml } from "../../utils/markdown";
import { resolveMarkdownHref } from "../../utils/terminalLinks";

interface MarkdownPreviewBodyProps {
  viewKey: string | null;
  fileContent: string;
  fileRelPath: string;
  session: SessionSummary | null | undefined;
  loading: boolean;
  editing: boolean;
  initialScrollTop: number;
  viewerRef: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  onOpenFileLink?: (relPath: string, opts?: { startLine?: number; endLine?: number }) => void;
  onImageLightbox: (src: string, alt: string) => void;
  onContextMenu: (x: number, y: number, selectedText: string) => void;
  onShowToast?: (msg: string) => void;
}

export function MarkdownPreviewBody({
  viewKey,
  fileContent,
  fileRelPath,
  session,
  loading,
  editing,
  initialScrollTop,
  viewerRef,
  onScroll,
  onOpenFileLink,
  onImageLightbox,
  onContextMenu,
  onShowToast,
}: MarkdownPreviewBodyProps) {
  const renderedMarkdownHtml = useMemo(() => {
    const diagrams: string[] = [];
    const __html = renderMarkdownToSafeHtml(fileContent, {
      registerSequence: () => {
        if (diagrams.length >= 16) return undefined;
        const marker = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) =>
          n.toString(16),
        ).join("-");
        diagrams.push(marker);
        return marker;
      },
      resolveImageSrc: (rawSrc) => {
        const trimmed = rawSrc.trim();
        if (!trimmed) return null;
        if (
          /^https?:\/\//i.test(trimmed) ||
          /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i.test(trimmed)
        ) {
          return trimmed;
        }
        if (!session) return null;
        const resolved = resolveMarkdownHref(trimmed, fileRelPath, session);
        if (resolved?.kind === "workspace" && session.capabilities.fs_raw) {
          return harborApi.sessionRawFileUrl(session.id, resolved.relPath);
        }
        return null;
      },
    });
    return { __html, diagrams };
  }, [
    fileContent,
    fileRelPath,
    session?.id,
    session?.root_path,
    session?.cwd,
    session?.capabilities.fs_raw,
  ]);

  const initialScrollTopRef = useRef(initialScrollTop);
  initialScrollTopRef.current = initialScrollTop;

  useEffect(() => {
    const root = viewerRef.current;
    if (editing || loading || !root) return;

    for (const anchor of root.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      const href = anchor.getAttribute("href");
      if (!href) continue;
      if (/^https?:\/\//i.test(href)) {
        anchor.title = `Open external link: ${href}`;
        continue;
      }
      if (!session) continue;
      const resolved = resolveMarkdownHref(href, fileRelPath, session);
      if (!resolved) {
        if (href.startsWith("/") || href.startsWith("~/") || /^file:\/\//i.test(href)) {
          anchor.title = `Remote host path (${href}) cannot be opened locally`;
        }
        continue;
      }
      if (resolved.kind === "workspace") {
        anchor.title = `Click to open ${resolved.relPath}`;
      } else if (canOpenOwnedPath(session.node.kind)) {
        anchor.title = `Click to open ${resolved.absPath}`;
      } else {
        anchor.title = `Remote host path (${resolved.absPath}) cannot be opened locally`;
      }
    }

    if (!renderedMarkdownHtml.diagrams.length) return;
    const controller = new AbortController();
    const initialTop = root.scrollTop;
    void import("../../utils/sequencePreview")
      .then(({ renderSequences }) => {
        if (!controller.signal.aborted) {
          renderSequences(
            root,
            renderedMarkdownHtml.diagrams,
            controller.signal,
            root.scrollTop === initialTop ? initialScrollTopRef.current : 0,
          );
        }
      })
      .catch(() => {
        /* Keep the original code if the renderer cannot be loaded. */
      });
    return () => controller.abort();
  }, [editing, loading, viewKey, renderedMarkdownHtml, viewerRef, fileRelPath, session]);

  const handleClick = (e: MouseEvent<HTMLDivElement>) => {
    const imgEl = (e.target as HTMLElement | null)?.closest("img");
    if (imgEl && imgEl.getAttribute("src") && !imgEl.dataset.broken) {
      e.preventDefault();
      e.stopPropagation();
      onImageLightbox(
        imgEl.currentSrc || imgEl.src,
        imgEl.alt || imgEl.getAttribute("data-raw-src") || fileRelPath || "Image",
      );
      return;
    }

    const anchor = (e.target as HTMLElement | null)?.closest("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href) return;
    e.preventDefault();
    if (/^https?:\/\//i.test(href)) {
      window.open(href, "_blank", "noopener,noreferrer");
      return;
    }
    if (!session) return;
    const resolved = resolveMarkdownHref(href, fileRelPath, session);
    if (!resolved) {
      if (href.startsWith("/") || href.startsWith("~/") || /^file:\/\//i.test(href)) {
        onShowToast?.(
          `Remote session cannot open external host path locally (${href})`,
        );
      }
      return;
    }
    if (resolved.kind === "workspace") {
      onOpenFileLink?.(resolved.relPath, {
        startLine: resolved.startLine,
        endLine: resolved.endLine,
      });
    } else if (desktopOwnsPaths(session.node.kind)) {
      openOwnedPath(session.node.kind, resolved.absPath);
    } else {
      onShowToast?.(
        `Remote session cannot open external host path locally (${resolved.absPath})`,
      );
    }
  };

  const handleErrorCapture = (e: SyntheticEvent<HTMLDivElement>) => {
    const targetEl = e.target as HTMLElement | null;
    if (!(targetEl instanceof HTMLImageElement)) return;
    if (targetEl.dataset.broken) return;
    targetEl.dataset.broken = "true";
    targetEl.style.display = "none";
    const fallback = document.createElement("span");
    fallback.className = "md-img-missing";
    const rawSrc = targetEl.getAttribute("data-raw-src") || targetEl.alt || "image";
    fallback.textContent = `[Image failed to load: ${rawSrc}]`;
    fallback.title = rawSrc;
    targetEl.insertAdjacentElement("afterend", fallback);
  };

  const handleContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    if (!fileRelPath) return;
    const selectionText = window.getSelection()?.toString() ?? "";
    e.preventDefault();
    e.stopPropagation();
    onContextMenu(e.clientX, e.clientY, selectionText);
  };

  return (
    <div
      key={`${viewKey ?? "empty"}::md`}
      ref={viewerRef}
      className="markdown-preview"
      onScroll={onScroll}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onErrorCapture={handleErrorCapture}
      dangerouslySetInnerHTML={renderedMarkdownHtml}
    />
  );
}
