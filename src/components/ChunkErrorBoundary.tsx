import React from "react";
import { tr } from "../i18n";
import {
  CHUNK_RELOAD_KEY,
  isChunkLoadError,
  shouldAutoReloadForChunkError,
} from "../utils/chunkError";

export { isChunkLoadError, shouldAutoReloadForChunkError };

interface ChunkErrorBoundaryProps {
  children: React.ReactNode;
  label?: string;
  onClose?: () => void;
}

interface ChunkErrorBoundaryState {
  error: Error | null;
  reloading: boolean;
}

export class ChunkErrorBoundary extends React.Component<ChunkErrorBoundaryProps, ChunkErrorBoundaryState> {
  state: ChunkErrorBoundaryState = { error: null, reloading: false };

  static getDerivedStateFromError(error: unknown): ChunkErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error ?? "Unknown error")),
      reloading: false,
    };
  }

  componentDidCatch(error: unknown) {
    if (!isChunkLoadError(error)) return;
    try {
      const last = window.sessionStorage.getItem(CHUNK_RELOAD_KEY);
      if (shouldAutoReloadForChunkError(last)) {
        window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
        this.setState({ reloading: true });
        window.location.reload();
      }
    } catch {
      // sessionStorage unavailable; keep manual reload UI
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    const isChunk = isChunkLoadError(this.state.error);
    return (
      <div className="empty-state" role="alert" style={{ gap: "10px", padding: "24px" }}>
        <div style={{ fontWeight: 600 }}>
          {this.state.reloading
            ? tr("새 버전으로 화면을 다시 불러오는 중입니다...", "Reloading to load the updated app...")
            : isChunk
              ? tr(
                  `${this.props.label ? `${this.props.label} ` : ""}모듈을 불러오지 못했습니다. 앱이 업데이트되었을 수 있습니다.`,
                  `Failed to load ${this.props.label ? `${this.props.label} ` : ""}module. The app may have been updated.`
                )
              : tr(
                  `${this.props.label ? `${this.props.label} ` : ""}화면을 표시하는 중 오류가 발생했습니다.`,
                  `Something went wrong while rendering ${this.props.label ? `${this.props.label}` : "this view"}.`
                )}
        </div>
        {!this.state.reloading && (
          <div style={{ display: "flex", gap: "8px", justifyContent: "center" }}>
            <button
              type="button"
              className="btn primary"
              onClick={() => window.location.reload()}
            >
              {tr("새로고침", "Reload")}
            </button>
            {this.props.onClose && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  this.setState({ error: null, reloading: false });
                  this.props.onClose?.();
                }}
              >
                {tr("닫기", "Close")}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }
}
