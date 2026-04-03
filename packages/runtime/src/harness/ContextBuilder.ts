import type { ConversationMessageSnapshot } from "@paopao/shared";
import {
  buildAgentTurnPromptPackage,
  type AgentTurnPromptPackage,
  type HarnessTranscriptMessage
} from "../planning/prompt.ts";
import {
  buildAssistantSummaryPromptPackage,
  type AssistantSummaryPromptPackage
} from "../summary/prompt.ts";
import type { CompletedToolRun } from "./types.ts";

export class ContextBuilder {
  buildAgentTurnContext(input: {
    fallbackUserPrompt: string;
    workspaceRoot: string;
    iterationNo: number;
    transcriptMessages: ConversationMessageSnapshot[];
  }): AgentTurnPromptPackage {
    const transcriptMessages = this.mapConversationMessagesToTranscript(input.transcriptMessages);
    const lastUserMessage = [...input.transcriptMessages]
      .reverse()
      .find((message) => message.role === "user" && message.contentText.trim().length > 0);

    return buildAgentTurnPromptPackage({
      userPrompt: lastUserMessage?.contentText.trim() || input.fallbackUserPrompt,
      workspaceRoot: input.workspaceRoot,
      iterationNo: input.iterationNo,
      transcriptMessages:
        transcriptMessages.length > 0
          ? transcriptMessages
          : [
              {
                role: "user",
                content: [
                  `Workspace root: ${input.workspaceRoot}`,
                  "",
                  `User request: ${input.fallbackUserPrompt}`
                ].join("\n")
              }
            ]
    });
  }

  buildSummaryContext(input: {
    userPrompt: string;
    toolRuns: CompletedToolRun[];
  }): AssistantSummaryPromptPackage {
    return buildAssistantSummaryPromptPackage(input);
  }

  private mapConversationMessagesToTranscript(
    messages: ConversationMessageSnapshot[]
  ): HarnessTranscriptMessage[] {
    const transcript: HarnessTranscriptMessage[] = [];

    for (const message of messages) {
      if (message.role === "user") {
        if (message.contentText.trim()) {
          transcript.push({
            role: "user",
            content: message.contentText
          });
        }
        continue;
      }

      if (message.role === "assistant") {
        if (message.messageType === "tool_use") {
          const toolCallId =
            typeof message.contentJson?.toolCallId === "string" ? message.contentJson.toolCallId : null;
          const toolName =
            typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : null;

          if (toolCallId && toolName) {
            transcript.push({
              role: "assistant",
              content: message.contentText || null,
              tool_calls: [
                {
                  id: toolCallId,
                  type: "function",
                  function: {
                    name: toolName,
                    arguments: JSON.stringify(message.contentJson?.arguments ?? {})
                  }
                }
              ]
            });
          }
          continue;
        }

        if (message.contentText.trim()) {
          transcript.push({
            role: "assistant",
            content: message.contentText,
            tool_calls: []
          });
        }
        continue;
      }

      if (message.role === "tool" && message.messageType === "tool_result") {
        const toolCallId =
          typeof message.contentJson?.toolCallId === "string" ? message.contentJson.toolCallId : null;

        if (toolCallId) {
          transcript.push({
            role: "tool",
            tool_call_id: toolCallId,
            content:
              typeof message.contentJson?.toolResult === "object" && message.contentJson.toolResult
                ? JSON.stringify(message.contentJson.toolResult, null, 2)
                : message.contentText
          });
        }
        continue;
      }

    }

    return transcript;
  }
}
