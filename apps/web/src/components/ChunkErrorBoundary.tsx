import { Component, type ErrorInfo, type ReactNode } from "react";

interface ChunkErrorBoundaryProps {
  resetKey: string;
  title: string;
  variant: "pane" | "modal";
  onDismiss?: () => void;
  onRetry?: () => void;
  children: ReactNode;
}

interface ChunkErrorBoundaryState {
  error: Error | null;
  retryCount: number;
}

export class ChunkErrorBoundary extends Component<
  ChunkErrorBoundaryProps,
  ChunkErrorBoundaryState
> {
  state: ChunkErrorBoundaryState = { error: null, retryCount: 0 };

  static getDerivedStateFromError(error: Error): Partial<ChunkErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error is displayed locally inside the isolated boundary UI.
  }

  private handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && this.state.error && this.props.variant === "modal") {
      this.props.onDismiss?.();
    }
  };

  componentDidMount() {
    if (this.props.variant === "modal") {
      window.addEventListener("keydown", this.handleKeyDown);
    }
  }

  componentWillUnmount() {
    if (this.props.variant === "modal") {
      window.removeEventListener("keydown", this.handleKeyDown);
    }
  }

  componentDidUpdate(prevProps: ChunkErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  private handleRetry = () => {
    this.setState((s) => ({ error: null, retryCount: s.retryCount + 1 }));
    this.props.onRetry?.();
  };

  render() {
    const { error } = this.state;
    const { title, variant, onDismiss, children } = this.props;
    if (!error) {
      return children;
    }

    const detail = error.message || "Failed to load module chunk";

    if (variant === "modal") {
      return (
        <div
          className="modal-backdrop"
          onClick={() => onDismiss?.()}
        >
          <div
            className="modal"
            role="alertdialog"
            aria-modal="true"
            aria-label={`Failed to load ${title}`}
            data-testid="overlay-chunk-error"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 style={{ margin: "0 0 8px", fontSize: "var(--ui-text-14)" }}>
              Unable to load {title}
            </h3>
            <p
              style={{
                margin: "0 0 14px",
                color: "var(--text-muted)",
                fontSize: "var(--ui-text-12)",
                wordBreak: "break-word",
              }}
            >
              {detail}
            </p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="icon-btn" onClick={this.handleRetry}>
                Retry
              </button>
              {onDismiss && (
                <button type="button" className="icon-btn" onClick={onDismiss}>
                  Close
                </button>
              )}
              <button
                type="button"
                className="icon-btn accent-action"
                onClick={() => window.location.reload()}
              >
                Reload
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div
        className="empty-state"
        role="alert"
        data-testid="preview-chunk-error"
        style={{ padding: 24, gap: 10 }}
      >
        <div style={{ fontWeight: 600 }}>Unable to load {title}</div>
        <div
          style={{
            fontSize: "var(--ui-text-12)",
            color: "var(--text-muted)",
            maxWidth: 420,
            wordBreak: "break-word",
          }}
        >
          {detail}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="icon-btn" onClick={this.handleRetry}>
            Retry
          </button>
          <button
            type="button"
            className="icon-btn accent-action"
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}
