import test from "node:test";
import assert from "node:assert/strict";
import {
  containsToolCallMarkup,
  findWorkspaceFolderByPath,
  getWorkspaceDefaultCwd,
  getWorkspaceRoots,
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

test("multi-folder workspace helper functions resolve roots and default cwd", () => {
  const wsWithFolders = {
    id: "ws_test_multi",
    name: "Fullstack Project",
    folders: [
      {
        id: "fld_frontend",
        name: "frontend",
        path: "/projects/my-app/frontend",
        isDefaultCwd: false,
        addedAt: "2026-01-01T00:00:00Z"
      },
      {
        id: "fld_backend",
        name: "backend",
        path: "/projects/my-app/backend",
        isDefaultCwd: true,
        addedAt: "2026-01-01T00:00:00Z"
      }
    ],
    defaultFolderId: "fld_backend",
    createdAt: "2026-01-01T00:00:00Z",
    lastOpenedAt: "2026-01-01T00:00:00Z"
  };

  assert.deepEqual(getWorkspaceRoots(wsWithFolders), [
    "/projects/my-app/frontend",
    "/projects/my-app/backend"
  ]);
  assert.equal(getWorkspaceDefaultCwd(wsWithFolders), "/projects/my-app/backend");

  const found = findWorkspaceFolderByPath(wsWithFolders, "/projects/my-app/frontend/src/App.tsx");
  assert.equal(found?.id, "fld_frontend");

  const notFound = findWorkspaceFolderByPath(wsWithFolders, "/other/path/file.ts");
  assert.equal(notFound, null);

  // 兼容老单根结构
  const wsLegacy = {
    id: "ws_legacy",
    name: "Legacy Project",
    rootPath: "/projects/legacy",
    lastOpenedAt: "2026-01-01T00:00:00Z"
  };
  assert.deepEqual(getWorkspaceRoots(wsLegacy), ["/projects/legacy"]);
  assert.equal(getWorkspaceDefaultCwd(wsLegacy), "/projects/legacy");
});
