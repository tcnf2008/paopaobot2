import type { ConversationMessageSnapshot } from "@paopao/shared";
import {
  buildAgentTurnPromptPackage,
  type AgentTurnPromptPackage,
  type HarnessTranscriptMessage
} from "../planning/prompt.ts";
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

  extractCompletedToolRunsFromTranscript(
    messages: ConversationMessageSnapshot[]
  ): CompletedToolRun[] {
    const toolUseById = new Map<
      string,
      {
        toolName: string;
        toolInputJson: string;
        toolInputSummary: string;
      }
    >();
    const completedToolRuns: CompletedToolRun[] = [];

    for (const message of messages) {
      if (message.role === "assistant" && message.messageType === "tool_use") {
        const toolCallId =
          typeof message.contentJson?.toolCallId === "string" ? message.contentJson.toolCallId : null;
        const toolName =
          typeof message.contentJson?.toolName === "string" ? message.contentJson.toolName : null;

        if (!toolCallId || !toolName) {
          continue;
        }

        toolUseById.set(toolCallId, {
          toolName,
          toolInputJson: JSON.stringify(message.contentJson?.arguments ?? {}),
          toolInputSummary:
            typeof message.contentJson?.inputSummary === "string"
              ? message.contentJson.inputSummary
              : toolName
        });
        continue;
      }

      if (message.role === "tool" && message.messageType === "tool_result") {
        const toolCallId =
          typeof message.contentJson?.toolCallId === "string" ? message.contentJson.toolCallId : null;

        if (!toolCallId) {
          continue;
        }

        const priorToolUse = toolUseById.get(toolCallId);
        const toolName =
          typeof message.contentJson?.toolName === "string"
            ? message.contentJson.toolName
            : priorToolUse?.toolName ?? "Bash";
        const toolResult =
          typeof message.contentJson?.toolResult === "object" && message.contentJson.toolResult
            ? (message.contentJson.toolResult as Record<string, unknown>)
            : { preview: message.contentText };

        completedToolRuns.push({
          toolCallId,
          toolName,
          toolInputJson: priorToolUse?.toolInputJson ?? "{}",
          toolInputSummary: priorToolUse?.toolInputSummary ?? toolName,
          toolPreview: message.contentText,
          toolLlmContent: toolResult,
          outputArtifactId:
            typeof message.contentJson?.outputArtifactId === "string"
              ? message.contentJson.outputArtifactId
              : null
        });
      }
    }

    return completedToolRuns;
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
