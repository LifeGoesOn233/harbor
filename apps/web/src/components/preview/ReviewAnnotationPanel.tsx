import { Send, Trash2, X } from "lucide-react";
import type { PreviewAnnotation } from "../../utils/previewState";

interface AnnotationComposerProps {
  annotatingRef: string;
  draft: string;
  onDraftChange: (next: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export function AnnotationComposer({
  annotatingRef,
  draft,
  onDraftChange,
  onSubmit,
  onCancel,
}: AnnotationComposerProps) {
  return (
    <form
      className="annotation-composer"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <span className="tag tag-accent" title={annotatingRef}>
        {annotatingRef}
      </span>
      <input
        type="text"
        className="input"
        aria-label="Review comment"
        placeholder="Write a review comment for this reference..."
        value={draft}
        autoFocus
        onChange={(e) => onDraftChange(e.target.value)}
      />
      <button
        type="submit"
        className="icon-btn accent-action"
        disabled={!draft.trim()}
      >
        Add
      </button>
      <button type="button" className="icon-btn" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

interface ReviewAnnotationsBarProps {
  annotations: PreviewAnnotation[];
  hasActiveSession: boolean;
  sendingReview: boolean;
  reviewSent: boolean;
  onSendAll: () => void;
  onRemove: (id: string) => void;
}

export function ReviewAnnotationsBar({
  annotations,
  hasActiveSession,
  sendingReview,
  reviewSent,
  onSendAll,
  onRemove,
}: ReviewAnnotationsBarProps) {
  if (annotations.length === 0 && !reviewSent) return null;
  return (
    <div className="preview-annotations-bar" aria-label="Review Annotations">
      <div className="preview-annotations-head">
        <span style={{ fontWeight: 600, fontSize: "var(--ui-text-11-5)" }}>
          Review Queue ({annotations.length})
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {hasActiveSession && annotations.length > 0 && (
            <button
              type="button"
              className="icon-btn accent-action"
              disabled={sendingReview}
              onClick={onSendAll}
            >
              <Send size={11} />
              Send Review ({annotations.length}) to TUI
            </button>
          )}
          {reviewSent && annotations.length === 0 && (
            <span className="tag" style={{ color: "var(--status-ok)" }}>
              Review Sent
            </span>
          )}
        </div>
      </div>
      {annotations.length > 0 && (
        <div className="preview-annotations-list">
          {annotations.map((ann) => (
            <div key={ann.id} className="preview-annotation-item">
              <span className="tag tag-accent">{ann.refString}</span>
              <span className="preview-annotation-text">{ann.comment}</span>
              <button
                type="button"
                className="icon-btn"
                onClick={() => onRemove(ann.id)}
                aria-label={`Remove annotation ${ann.refString}`}
                title="Remove annotation"
              >
                <Trash2 size={11} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ImageLightbox({
  lightbox,
  onClose,
}: {
  lightbox: { src: string; alt: string } | null;
  onClose: () => void;
}) {
  if (!lightbox) return null;
  return (
    <div
      className="image-lightbox-backdrop"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Image Preview Lightbox"
    >
      <div className="image-lightbox-content" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="image-lightbox-close"
          onClick={onClose}
          aria-label="Close Lightbox"
          title="Close (Esc)"
        >
          <X size={16} />
        </button>
        <img src={lightbox.src} alt={lightbox.alt} />
        {lightbox.alt && <div className="image-lightbox-caption">{lightbox.alt}</div>}
      </div>
    </div>
  );
}
