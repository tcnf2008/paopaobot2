import React, { useState, useEffect, useRef } from "react";
import { MarkdownRenderer } from "./MarkdownRenderer";

interface ThinkingPillProps {
  thought: string;
  isStreaming?: boolean;
  durationMs?: number;
}

export function ThinkingPill({ thought, isStreaming = false, durationMs }: ThinkingPillProps) {
  // 流式过程中默认展开，完成后默认折叠
  const [isExpanded, setIsExpanded] = useState(isStreaming);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const previousIsStreamingRef = useRef(isStreaming);

  useEffect(() => {
    if (!isStreaming) {
      return;
    }
    const startTime = Date.now();
    const timer = setInterval(() => {
      setElapsedSeconds(Math.max(1, Math.round((Date.now() - startTime) / 1000)));
    }, 1000);
    return () => clearInterval(timer);
  }, [isStreaming]);

  // 仅在流式从 true 变为 false 时自动折叠
  useEffect(() => {
    if (previousIsStreamingRef.current && !isStreaming) {
      setIsExpanded(false);
    }
    previousIsStreamingRef.current = isStreaming;
  }, [isStreaming]);

  if (!thought && !isStreaming) {
    return null;
  }

  const durationText = durationMs
    ? `${Math.max(1, Math.round(durationMs / 1000))}s`
    : elapsedSeconds > 0
      ? `${elapsedSeconds}s`
      : "";

  return (
    <div className={`thinking-pill-container ${isStreaming ? "is-streaming" : ""}`}>
      <button
        type="button"
        className="thinking-pill-header"
        onClick={() => setIsExpanded((prev) => !prev)}
        title="点击展开或收起深度思考链"
      >
        <span className="thinking-pill-icon">
          {isStreaming ? (
            <span className="thinking-pulse-dot" />
          ) : (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 2a7 7 0 0 1 7 7c0 2.38-1.19 4.47-3 5.74V17a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2v-2.26C6.19 13.47 5 11.38 5 9a7 7 0 0 1 7-7z" />
              <line x1="9" y1="21" x2="15" y2="21" />
            </svg>
          )}
        </span>
        <span className="thinking-pill-title">
          {isStreaming ? "深度思考中..." : "深度思考"}
        </span>
        {durationText ? <span className="thinking-pill-duration">{durationText}</span> : null}
        <span className="thinking-pill-arrow">
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            style={{
              transform: isExpanded ? "rotate(180deg)" : "rotate(0deg)",
              transition: "transform 0.2s ease"
            }}
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </span>
      </button>

      {isExpanded && (
        <div className="thinking-pill-content">
          <div className="thinking-pill-inner">
            <MarkdownRenderer content={thought || "(正在形成思维链...)"} />
          </div>
        </div>
      )}
    </div>
  );
}
