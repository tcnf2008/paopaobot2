export type AssistantSummaryPromptPackage = {
  systemPrompt: string;
  userPrompt: string;
  toolRunsText: string;
  toolRunsJson: string;
};

export function buildAssistantSummaryPromptPackage(input: {
  userPrompt: string;
  toolRuns: Array<{
    toolName: string;
    toolInputSummary: string;
    toolPreview: string;
    toolLlmContent: Record<string, unknown>;
    outputArtifactId: string | null;
  }>;
}): AssistantSummaryPromptPackage {
  const toolRunsText = input.toolRuns
    .map((toolRun, index) =>
      [
        `Tool step ${index + 1}: ${toolRun.toolName}`,
        `Input: ${toolRun.toolInputSummary}`,
        `Preview:`,
        toolRun.toolPreview,
        toolRun.outputArtifactId
          ? `Persisted artifact id: ${toolRun.outputArtifactId}`
          : null
      ]
        .filter(Boolean)
        .join("\n")
    )
    .join("\n\n");

  return {
    systemPrompt: [
      "You are the answering layer for paopaobot.",
      "Write the assistant's final reply to the user based only on the completed tool results.",
      "Be concise, factual, and directly answer the user's request.",
      "Do not mention internal harness or tool-selection details unless they are directly relevant.",
      "If the available tool results are partial or truncated, say so clearly.",
      "Synthesize across multiple tool results when needed.",
      "Do not invent information that is not supported by the tool results."
    ].join("\n"),
    userPrompt: input.userPrompt,
    toolRunsText,
    toolRunsJson: JSON.stringify(
      input.toolRuns.map((toolRun) => ({
        tool_name: toolRun.toolName,
        tool_input_summary: toolRun.toolInputSummary,
        tool_preview: toolRun.toolPreview,
        tool_result: toolRun.toolLlmContent,
        output_artifact_id: toolRun.outputArtifactId
      })),
      null,
      2
    )
  };
}
