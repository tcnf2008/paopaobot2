import React, { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

function CodeBlock({ children, className, ...props }: any) {
  const [copied, setCopied] = useState(false);
  const [collapsed, setCollapsed] = useState(true);
  
  // Extract string content correctly from children array/object
  const content = React.Children.toArray(children).join("");
  const isMultiLine = content.includes("\\n") && content.split("\\n").length > 1;
  const isLong = content.split("\\n").length > 15;

  const handleCopy = () => {
    navigator.clipboard.writeText(content).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const match = /language-(\\w+)/.exec(className || "");

  if (!isMultiLine && !match) {
    return <code className={className} {...props}>{children}</code>;
  }

  return (
    <div className="code-block-wrapper">
      <div className="code-block-header">
        <span className="code-block-lang">{match ? match[1] : "text"}</span>
        <button type="button" className="code-block-action" onClick={handleCopy} title="Copy code">
          {copied ? (
             <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="20 6 9 17 4 12" /></svg>
          ) : (
             <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
          )}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <div className={`code-block-content ${collapsed && isLong ? "collapsed" : ""}`}>
        <pre {...props}>
          <code className={className}>{children}</code>
        </pre>
        {collapsed && isLong && (
          <div className="code-block-overlay">
            <button type="button" onClick={() => setCollapsed(false)}>
              展开完整代码
            </button>
          </div>
        )}
      </div>
      {!collapsed && isLong && (
        <button type="button" className="code-block-collapse-btn" onClick={() => setCollapsed(true)}>
          收起代码 <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="18 15 12 9 6 15" /></svg>
        </button>
      )}
    </div>
  );
}

export function MarkdownRenderer({ content }: { content: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        code: CodeBlock as any
      }}
    >
      {content}
    </ReactMarkdown>
  );
}
