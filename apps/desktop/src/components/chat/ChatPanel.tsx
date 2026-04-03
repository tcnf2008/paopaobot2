import React, { useEffect, useRef, useState } from "react";
import type { SessionSnapshot, TranscriptMessageSnapshot } from "@paopao/shared";
import { MessageContent } from "./MessageContent";
import { Composer } from "./Composer";

const AUTO_SCROLL_THRESHOLD_PX = 80;

type RenderItem =
  | {
      type: "message";
      key: string;
      message: TranscriptMessageSnapshot;
    }
  | {
      type: "turn";
      key: string;
      turnId: string;
      userMessage: TranscriptMessageSnapshot;
      processMessages: TranscriptMessageSnapshot[];
      finalMessage: TranscriptMessageSnapshot | null;
      isRunning: boolean;
    };

type ChatPanelProps = {
  session: SessionSnapshot | null;
  messages: TranscriptMessageSnapshot[];
  streamingText: string;
  streamingToolName: string | null;
  streamingToolArguments: string;
  isStreaming: boolean;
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

const ChevronIcon = ({ expanded }: { expanded: boolean }) => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    style={{ transform: expanded ? "rotate(180deg)" : "rotate(0deg)", transition: "transform 0.2s ease" }}
  >
    <polyline points="6 9 12 15 18 9" />
  </svg>
);

function formatMessageTime(value: string): string {
  return new Date(value).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit"
  });
}

function formatDuration(start: string, end: string): string {
  const durationMs = Math.max(0, new Date(end).getTime() - new Date(start).getTime());
  const totalSeconds = Math.round(durationMs / 1000);

  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }

  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function getToolName(message: TranscriptMessageSnapshot): string | null {
  return typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : null;
}

function getStepTitle(message: TranscriptMessageSnapshot): string {
  const toolName = getToolName(message);

  if (message.kind === "tool_use") {
    return toolName ? `调用 ${toolName}` : "调用工具";
  }

  if (message.kind === "tool_result") {
    return toolName ? `${toolName} 输出` : "工具输出";
  }

  if (message.kind === "summary") {
    return "上下文压缩";
  }

  if (message.kind === "status") {
    return "等待输入";
  }

  if (message.kind === "error") {
    return toolName ? `${toolName} 失败` : "执行错误";
  }

  return "执行步骤";
}

function buildRenderItems(
  messages: TranscriptMessageSnapshot[],
  sessionStatus: SessionSnapshot["status"] | null | undefined
): RenderItem[] {
  const items: RenderItem[] = [];
  let pendingTurn:
    | {
        turnId: string;
        userMessage: TranscriptMessageSnapshot;
        processMessages: TranscriptMessageSnapshot[];
        finalMessage: TranscriptMessageSnapshot | null;
      }
    | null = null;

  const flushPendingTurn = () => {
    if (!pendingTurn) {
      return;
    }

    const isRunning =
      ["resuming", "querying_model", "executing_tool", "compacting", "retrying"].includes(
        sessionStatus ?? ""
      ) &&
      pendingTurn.finalMessage === null &&
      pendingTurn.userMessage.id === messages.filter((message) => message.role === "user").at(-1)?.id;

    items.push({
      type: "message",
      key: pendingTurn.userMessage.id,
      message: pendingTurn.userMessage
    });

    if (pendingTurn.processMessages.length > 0 || pendingTurn.finalMessage) {
      items.push({
        type: "turn",
        key: `turn-${pendingTurn.turnId}`,
        turnId: pendingTurn.turnId,
        userMessage: pendingTurn.userMessage,
        processMessages: pendingTurn.processMessages,
        finalMessage: pendingTurn.finalMessage,
        isRunning
      });
    }

    pendingTurn = null;
  };

  for (const message of messages) {
    if (message.role === "user" && message.kind === "text") {
      flushPendingTurn();
      pendingTurn = {
        turnId: message.id,
        userMessage: message,
        processMessages: [],
        finalMessage: null
      };
      continue;
    }

    if (!pendingTurn) {
      items.push({
        type: "message",
        key: message.id,
        message
      });
      continue;
    }

    const isFinalAssistantMessage =
      message.role === "assistant" &&
      (message.kind === "text" || message.kind === "status" || message.kind === "error");

    if (isFinalAssistantMessage) {
      if (pendingTurn.finalMessage) {
        pendingTurn.processMessages.push(pendingTurn.finalMessage);
      }
      pendingTurn.finalMessage = message;
      continue;
    }

    pendingTurn.processMessages.push(message);
  }

  flushPendingTurn();
  return items;
}

function renderMessageCard(message: TranscriptMessageSnapshot) {
  return (
    <article key={message.id} className={`message-card message-${message.role}`}>
      <div className="message-meta">
        <span>
          {message.role} / {message.kind}
        </span>
        <span>{formatMessageTime(message.createdAt)}</span>
      </div>
      <MessageContent content={message.contentText} />
    </article>
  );
}

export function ChatPanel({
  session,
  messages,
  streamingText,
  streamingToolName,
  streamingToolArguments,
  isStreaming,
  disabled,
  onSendMessage,
  onToggleSidebar
}: ChatPanelProps) {
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef(true);
  const [expandedTurns, setExpandedTurns] = useState<Record<string, boolean>>({});
  const renderItems = buildRenderItems(messages, session?.status);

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

  useEffect(() => {
    setExpandedTurns((current) => {
      const next: Record<string, boolean> = {};
      let changed = false;

      for (const item of renderItems) {
        if (item.type !== "turn") {
          continue;
        }

        const existingValue = current[item.turnId];
        const defaultValue = item.isRunning;
        const nextValue = existingValue ?? defaultValue;
        next[item.turnId] = item.isRunning ? true : nextValue;

        if (current[item.turnId] !== next[item.turnId]) {
          changed = true;
        }
      }

      if (Object.keys(current).length !== Object.keys(next).length) {
        changed = true;
      }

      return changed ? next : current;
    });
  }, [renderItems]);

  function handleMessageListScroll(): void {
    const element = messageListRef.current;
    if (!element) {
      return;
    }

    const distanceToBottom = element.scrollHeight - element.clientHeight - element.scrollTop;
    shouldAutoScrollRef.current = distanceToBottom <= AUTO_SCROLL_THRESHOLD_PX;
  }

  function toggleTurn(turnId: string): void {
    setExpandedTurns((current) => ({
      ...current,
      [turnId]: !current[turnId]
    }));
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
          <div className="empty-state premium-empty">
            <div className="sparkle-icon">✨</div>
            <h3>欢迎使用 泡泡Bot</h3>
            <p>打开一个工作区，开启 AI 协作之旅。您可以试试：</p>
            <div className="empty-suggestions">
              <code>Read README.md</code>
              <code>Grep TODO --path src</code>
              <code>Bash pwd</code>
            </div>
          </div>
        ) : null}

        {renderItems.map((item) => {
          if (item.type === "message") {
            return renderMessageCard(item.message);
          }

          const isExpanded = expandedTurns[item.turnId] ?? item.isRunning;
          const lastVisibleMessage =
            item.finalMessage ?? item.processMessages[item.processMessages.length - 1] ?? item.userMessage;
          const executionLabel = item.isRunning
            ? `执行中 ${formatDuration(item.userMessage.createdAt, new Date().toISOString())}`
            : `Worked for ${formatDuration(item.userMessage.createdAt, lastVisibleMessage.createdAt)}`;

          return (
            <section key={item.key} className="message-turn">
              {item.processMessages.length > 0 ? (
                <div className="execution-shell">
                  <div className="execution-divider">
                    <span>{executionLabel}</span>
                  </div>

                  <button
                    type="button"
                    className="execution-toggle"
                    onClick={() => toggleTurn(item.turnId)}
                    aria-expanded={isExpanded}
                  >
                    <span>
                      {item.processMessages.length} 个执行步骤
                      {item.isRunning ? " · 正在更新" : ""}
                    </span>
                    <span className="execution-toggle-action">
                      {isExpanded ? "收起" : "展开"}
                      <ChevronIcon expanded={isExpanded} />
                    </span>
                  </button>

                  {isExpanded ? (
                    <div className="execution-steps">
                      {item.processMessages.map((message) => (
                        <article key={message.id} className="execution-step">
                          <div className="execution-step-head">
                            <span className="execution-step-title">{getStepTitle(message)}</span>
                            <span className="execution-step-time">
                              {formatMessageTime(message.createdAt)}
                            </span>
                          </div>
                          <MessageContent content={message.contentText} />
                        </article>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {item.finalMessage ? renderMessageCard(item.finalMessage) : null}
            </section>
          );
        })}

        {isStreaming || streamingText || streamingToolName || streamingToolArguments ? (
          <section className="message-turn">
            <div className="execution-shell">
              <div className="execution-divider">
                <span>模型流式输出中</span>
              </div>

              <div className="execution-steps">
                {streamingToolName || streamingToolArguments ? (
                  <article className="execution-step">
                    <div className="execution-step-head">
                      <span className="execution-step-title">
                        {streamingToolName ? `准备调用 ${streamingToolName}` : "准备调用工具"}
                      </span>
                    </div>
                    <MessageContent content={streamingToolArguments || "..."} />
                  </article>
                ) : null}
              </div>
            </div>

            {streamingText ? (
              <article className="message-card message-assistant">
                <div className="message-meta">
                  <span>assistant / streaming</span>
                  <span>live</span>
                </div>
                <MessageContent content={streamingText} />
              </article>
            ) : null}
          </section>
        ) : null}
      </div>

      <Composer disabled={disabled} onSend={onSendMessage} />
    </section>
  );
}
