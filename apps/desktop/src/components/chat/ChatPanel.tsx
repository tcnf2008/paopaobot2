import React, { useEffect, useRef } from "react";
import type { ConversationSnapshot, ConversationMessageSnapshot } from "@paopao/shared";
import { MessageContent } from "./MessageContent";
import { Composer } from "./Composer";

const AUTO_SCROLL_THRESHOLD_PX = 80;

interface ChatPanelProps {
  conversation: ConversationSnapshot | null;
  messages: ConversationMessageSnapshot[];
  disabled: boolean;
  onSendMessage: (draft: string) => Promise<void>;
}

export function ChatPanel({ conversation, messages, disabled, onSendMessage }: ChatPanelProps) {
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef(true);

  useEffect(() => {
    const element = messageListRef.current;
    if (!element) {
      return;
    }

    shouldAutoScrollRef.current = true;
    element.scrollTop = element.scrollHeight;
  }, [conversation?.id]);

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
        <div>
          <div className="section-label">Chat</div>
          <h2>{conversation?.title ?? "Conversation"}</h2>
        </div>
      </div>

      <div
        ref={messageListRef}
        className="message-list"
        onScroll={handleMessageListScroll}
      >
        {messages.length === 0 ? (
          <div className="empty-state">
            打开一个工作区，然后试试：
            <br />
            `Read README.md`
            <br />
            `Grep 任务 --path docs`
            <br />
            `Bash pwd`
          </div>
        ) : null}

        {messages.map((message) => (
          <article
            key={message.id}
            className={`message-card message-${message.role}`}
          >
            <div className="message-meta">
              <span>{message.role}</span>
              <span>{new Date(message.createdAt).toLocaleTimeString()}</span>
            </div>
            <MessageContent content={message.contentText} />
            {message.taskId ? <div className="message-link">Task {message.taskId}</div> : null}
          </article>
        ))}
      </div>

      <Composer disabled={disabled} onSend={onSendMessage} />
    </section>
  );
}
