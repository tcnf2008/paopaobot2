import type { TranscriptMessageSnapshot } from "@paopao/shared";

function hasAttachments(message: TranscriptMessageSnapshot | null | undefined): boolean {
  return Boolean(message?.attachments && message.attachments.length > 0);
}

function isAssistantRenderableMessage(
  message: TranscriptMessageSnapshot | null | undefined
): message is TranscriptMessageSnapshot {
  return Boolean(
    message &&
      message.role === "assistant" &&
      (message.kind === "text" || message.kind === "status" || message.kind === "error")
  );
}

export function getDisplayedTurnMessage(input: {
  finalMessage: TranscriptMessageSnapshot | null;
  processMessages: TranscriptMessageSnapshot[];
  userMessage: TranscriptMessageSnapshot;
}): TranscriptMessageSnapshot {
  const baseMessage =
    input.finalMessage ?? input.processMessages[input.processMessages.length - 1] ?? input.userMessage;

  if (hasAttachments(baseMessage)) {
    return baseMessage;
  }

  const attachmentSource = [...input.processMessages]
    .reverse()
    .find((message) => isAssistantRenderableMessage(message) && hasAttachments(message));

  if (!attachmentSource?.attachments?.length) {
    return baseMessage;
  }

  return {
    ...baseMessage,
    attachments: attachmentSource.attachments
  };
}
