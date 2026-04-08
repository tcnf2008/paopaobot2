import test from "node:test";
import assert from "node:assert/strict";
import {
  containsToolCallMarkup,
  isSimulatedToolCallText,
  parseTextualToolCallMarkup,
  parseToolArgumentsFromText,
  parseToolNameFromText,
  sanitizeAssistantTextForDisplay
} from "./index.ts";

test("shared tool-call helpers parse textual markup", () => {
  const text = [
    "Calling Grep: inspect matching files.",
    "<tool_call>",
    "<arg_key>Grep<arg_key><arg_key>pattern</arg_key><arg_value>tool|Tool</arg_value>",
    "<arg_key>path</arg_key><arg_value>D:\\githubProjects\\paopaobot2\\packages\\runtime\\src</arg_value>",
    "</tool_call>"
  ].join("");

  assert.equal(containsToolCallMarkup(text), true);
  assert.equal(parseToolNameFromText(text), "Grep");
  assert.deepEqual(parseToolArgumentsFromText(text), {
    pattern: "tool|Tool",
    path: "D:\\githubProjects\\paopaobot2\\packages\\runtime\\src"
  });
  assert.deepEqual(parseTextualToolCallMarkup(text), {
    toolName: "Grep",
    arguments: {
      pattern: "tool|Tool",
      path: "D:\\githubProjects\\paopaobot2\\packages\\runtime\\src"
    }
  });
});

test("shared tool-call helpers suppress protocol markup from display text", () => {
  const text = [
    "Calling Read: inspect the file.",
    "<tool_call>",
    "<arg_key>Read<arg_key><arg_key>file_path</arg_key><arg_value>D:\\githubProjects\\paopaobot2\\example.ts</arg_value>",
    "</tool_call>"
  ].join("");

  assert.equal(sanitizeAssistantTextForDisplay(text, true), null);
  assert.equal(
    sanitizeAssistantTextForDisplay('Calling Bash<arg_key>command</arg_key><arg_value>pwd</arg_value>', false),
    null
  );
  assert.equal(isSimulatedToolCallText('Calling Bash<arg_key>command</arg_key><arg_value>pwd</arg_value>'), true);
  assert.equal(sanitizeAssistantTextForDisplay("Normal assistant text.", false), "Normal assistant text.");
});
