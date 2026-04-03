import React, { useEffect, useRef } from "react";
import type { SessionSnapshot, TranscriptMessageSnapshot } from "@paopao/shared";
import { MessageContent } from "./MessageContent";
import { Composer } from "./Composer";

const AUTO_SCROLL_THRESHOLD_PX = 80;

type ChatPanelProps = {
  session: SessionSnapshot | null;
  messages: TranscriptMessageSnapshot[];
  disabled: boolean;
  onSendMessage: (draft: string) => Promise<void>;
  onToggleSidebar?: () => void;
};

const PanelLeftIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
    <line x1="9" y1="3" x2="9" y2="21" />
  </svg>
);

export function ChatPanel({
  session,
  messages,
  disabled,
  onSendMessage,
  onToggleSidebar
}: ChatPanelProps) {
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef(true);

  useEffect(() => {
    const element = messageListRef.current;
    if (!element) {
      return;
    }

    shouldAutoScrollRef.current = true;
    element.scrollTop = element.scrollHeight;
  }, [session?.id]);

  useEffect(() => {
    const element = messageListRef.current;
    if (!element || !shouldAutoScrollRef.current) {
      return;
    }

    element.scrollTop = element.scrollHeight;
  }, [messages]);

  function handleMessageListScroll(): void {
    const element = messageListRef.current;
    if (!element) {
      return;
    }

    const distanceToBottom = element.scrollHeight - element.clientHeight - element.scrollTop;
    shouldAutoScrollRef.current = distanceToBottom <= AUTO_SCROLL_THRESHOLD_PX;
  }

  return (
    <section className="panel panel-chat">
      <div className="panel-header">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            {onToggleSidebar ? (
              <button
                onClick={onToggleSidebar}
                className="icon-button"
                title="Toggle Sidebar (Cmd+B)"
              >
                <PanelLeftIcon />
              </button>
            ) : null}
            <div>
              <div className="section-label">Session</div>
              <h2>{session?.title ?? "Conversation"}</h2>
            </div>
          </div>
          <div className="section-label">{session?.status ?? "idle"}</div>
        </div>
      </div>

      <div ref={messageListRef} className="message-list" onScroll={handleMessageListScroll}>
        {messages.length === 0 ? (
          <div className="empty-state">
            打开一个工作区，然后试试：
            <br />
            `Read README.md`
            <br />
            `Grep TODO --path src`
            <br />
            `Bash pwd`
          </div>
        ) : null}

        {messages.map((message) => (
          <article key={message.id} className={`message-card message-${message.role}`}>
            <div className="message-meta">
              <span>
                {message.role} / {message.kind}
              </span>
              <span>{new Date(message.createdAt).toLocaleTimeString()}</span>
            </div>
            <MessageContent content={message.contentText} />
          </article>
        ))}
      </div>

      <Composer disabled={disabled} onSend={onSendMessage} />
    </section>
  );
}
