import React, { Suspense, lazy } from "react";

const MarkdownRenderer = lazy(() =>
  import("./MarkdownRenderer").then((module) => ({
    default: module.MarkdownRenderer
  }))
);

function looksLikeMarkdown(content: string): boolean {
  const normalized = content.trim();
  if (!normalized) {
    return false;
  }

  return [
    /^#{1,6}\s/m,
    /```/,
    /^\s*[-*+]\s/m,
    /^\s*\d+\.\s/m,
    />\s/m,
    /\[.+?\]\(.+?\)/,
    /`[^`]+`/,
    /\*\*[^*]+\*\*/,
    /__[^_]+__/,
    /^\|.+\|$/m
  ].some((pattern) => pattern.test(normalized));
}

export const MessageContent = React.memo(function MessageContent({ content }: { content: string }) {
  if (!looksLikeMarkdown(content)) {
    return (
      <div className="message-content">
        <div className="message-content-text">{content}</div>
      </div>
    );
  }

  return (
    <div className="message-content markdown-body">
      <Suspense
        fallback={
          <div className="markdown-loading">
            {content}
          </div>
        }
      >
        <MarkdownRenderer content={content} />
      </Suspense>
    </div>
  );
});
