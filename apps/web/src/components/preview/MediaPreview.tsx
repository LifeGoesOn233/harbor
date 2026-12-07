import { ExternalLink, Grid2x2, Minus, Music2, Plus, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";

export type MediaPreviewKind = "image" | "pdf" | "video" | "audio";

interface MediaPreviewProps {
  kind: MediaPreviewKind;
  rawUrl: string;
  relPath: string;
  fileSize?: number;
  onOpenExternally?: () => void;
  onImageLightbox?: (src: string, alt: string) => void;
  onImageError?: () => void;
}

function formatSize(bytes?: number): string | null {
  if (bytes === undefined || !Number.isFinite(bytes)) return null;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatDuration(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return "";
  const total = Math.round(secs);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

export function MediaPreview({
  kind,
  rawUrl,
  relPath,
  fileSize,
  onOpenExternally,
  onImageLightbox,
  onImageError,
}: MediaPreviewProps) {
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [checkerboard, setCheckerboard] = useState(false);
  const [naturalDims, setNaturalDims] = useState<{ w: number; h: number } | null>(null);
  const [mediaDuration, setMediaDuration] = useState<number | null>(null);
  const [loadErr, setLoadErr] = useState(false);

  useEffect(() => {
    setZoom("fit");
    setNaturalDims(null);
    setMediaDuration(null);
    setLoadErr(false);
  }, [rawUrl, kind]);

  const sizeLabel = formatSize(fileSize);

  const openExternallyBtn =
    onOpenExternally ? (
      <button
        type="button"
        className="icon-btn"
        onClick={onOpenExternally}
        title="Open with system application"
      >
        <ExternalLink size={12} />
        Open Externally
      </button>
    ) : null;

  if (kind === "image") {
    const zoomFactor = zoom === "fit" ? null : zoom / 100;
    const imgStyle =
      zoomFactor && naturalDims
        ? {
            width: `${Math.round(naturalDims.w * zoomFactor)}px`,
            height: `${Math.round(naturalDims.h * zoomFactor)}px`,
            maxWidth: "none",
            maxHeight: "none",
          }
        : zoomFactor
          ? {
              transform: `scale(${zoomFactor})`,
              transformOrigin: "center center",
            }
          : undefined;

    return (
      <div className={`image-preview-stage ${checkerboard ? "image-checkerboard" : ""}`}>
        <div className="image-preview-canvas">
          <img
            src={rawUrl}
            alt={relPath}
            className="image-preview-img"
            style={imgStyle}
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setNaturalDims({ w: img.naturalWidth, h: img.naturalHeight });
              }
            }}
            onClick={() => onImageLightbox?.(rawUrl, relPath)}
            onError={() => onImageError?.()}
          />
        </div>
        <div className="media-toolbar">
          <div className="image-preview-meta">
            <span>{relPath}</span>
            {naturalDims && (
              <span>
                {naturalDims.w}×{naturalDims.h}
              </span>
            )}
            {sizeLabel && <span>{sizeLabel}</span>}
          </div>
          <div className="media-toolbar-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={() =>
                setZoom((z) => Math.max(25, (z === "fit" ? 100 : z) - 25))
              }
              title="Zoom Out"
              aria-label="Zoom Out"
            >
              <Minus size={12} />
            </button>
            <button
              type="button"
              className={`icon-btn ${zoom === "fit" ? "active" : ""}`}
              onClick={() => setZoom("fit")}
              title="Fit to Stage"
            >
              Fit
            </button>
            <button
              type="button"
              className={`icon-btn ${zoom === 100 ? "active" : ""}`}
              onClick={() => setZoom(100)}
              title="Actual Size (100%)"
            >
              100%
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() =>
                setZoom((z) => Math.min(300, (z === "fit" ? 100 : z) + 25))
              }
              title="Zoom In"
              aria-label="Zoom In"
            >
              <Plus size={12} />
            </button>
            {zoom !== "fit" && <span className="tag">{zoom}%</span>}
            <button
              type="button"
              className={`icon-btn ${checkerboard ? "active" : ""}`}
              onClick={() => setCheckerboard((v) => !v)}
              title="Toggle alpha checkerboard"
              aria-label="Toggle checkerboard"
            >
              <Grid2x2 size={12} />
            </button>
            {openExternallyBtn}
          </div>
        </div>
      </div>
    );
  }

  if (kind === "pdf") {
    return (
      <div className="pdf-preview-stage" data-testid="pdf-preview-stage">
        <div className="media-toolbar">
          <div className="image-preview-meta">
            <span>{relPath}</span>
            {sizeLabel && <span>{sizeLabel}</span>}
          </div>
          <div className="media-toolbar-actions">
            <a
              className="icon-btn"
              href={rawUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="Open PDF in New Tab"
            >
              <ExternalLink size={12} />
              Open in New Tab
            </a>
            {openExternallyBtn}
          </div>
        </div>
        <iframe src={rawUrl} title={relPath} className="pdf-preview-frame" />
      </div>
    );
  }

  if (kind === "video") {
    return (
      <div className="video-preview-stage" data-testid="video-preview-stage">
        {loadErr ? (
          <div className="empty-state">
            <div>Unable to play video in browser ({relPath})</div>
            {openExternallyBtn}
          </div>
        ) : (
          <div className="video-player-wrap">
            <video
              controls
              preload="metadata"
              src={rawUrl}
              className="video-preview-player"
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                if (v.videoWidth > 0 && v.videoHeight > 0) {
                  setNaturalDims({ w: v.videoWidth, h: v.videoHeight });
                }
                if (Number.isFinite(v.duration)) {
                  setMediaDuration(v.duration);
                }
              }}
              onError={() => setLoadErr(true)}
            />
          </div>
        )}
        <div className="media-toolbar">
          <div className="image-preview-meta">
            <span>{relPath}</span>
            {naturalDims && (
              <span>
                {naturalDims.w}×{naturalDims.h}
              </span>
            )}
            {mediaDuration !== null && <span>{formatDuration(mediaDuration)}</span>}
            {sizeLabel && <span>{sizeLabel}</span>}
          </div>
          <div className="media-toolbar-actions">
            {loadErr && (
              <button type="button" className="icon-btn" onClick={() => setLoadErr(false)}>
                <RotateCcw size={12} />
                Retry
              </button>
            )}
            {openExternallyBtn}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="audio-preview-stage" data-testid="audio-preview-stage">
      <div className="audio-preview-card">
        <div className="audio-preview-head">
          <Music2 size={18} color="var(--accent)" />
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="preview-filepath">{relPath}</div>
            <div className="image-preview-meta">
              {sizeLabel && <span>{sizeLabel}</span>}
              {mediaDuration !== null && <span>{formatDuration(mediaDuration)}</span>}
            </div>
          </div>
        </div>
        {loadErr ? (
          <div className="error-banner">Unable to play audio in browser.</div>
        ) : (
          <audio
            controls
            preload="metadata"
            src={rawUrl}
            className="audio-preview-player"
            onLoadedMetadata={(e) => {
              if (Number.isFinite(e.currentTarget.duration)) {
                setMediaDuration(e.currentTarget.duration);
              }
            }}
            onError={() => setLoadErr(true)}
          />
        )}
        {openExternallyBtn && (
          <div className="media-toolbar-actions">{openExternallyBtn}</div>
        )}
      </div>
    </div>
  );
}
