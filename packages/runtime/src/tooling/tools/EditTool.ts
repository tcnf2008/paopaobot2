import fs from "node:fs";
import path from "node:path";
import { buildTool } from "../buildTool.ts";
import {
  coerceOptionalBoolean,
  coerceRequiredString,
  ensureExistingFile,
  ensurePathInsideWorkspace,
  truncatePreview
} from "../common.ts";

type EditBlock = {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
};

type EditToolInput = {
  file_path: string;
  old_string?: string;
  new_string?: string;
  replace_all?: boolean;
  patch?: string;
  edits?: EditBlock[];
};

function replaceOne(source: string, oldString: string, newString: string): string {
  const index = source.indexOf(oldString);
  if (index === -1) {
    throw new Error("Edit target not found in file.");
  }

  if (source.indexOf(oldString, index + oldString.length) !== -1) {
    throw new Error("Edit target is ambiguous. Use replace_all or provide a more specific old_string.");
  }

  return `${source.slice(0, index)}${newString}${source.slice(index + oldString.length)}`;
}

function applyEditBlock(source: string, block: EditBlock): string {
  if (block.replace_all) {
    if (!source.includes(block.old_string)) {
      throw new Error("Edit target not found in file.");
    }
    return source.split(block.old_string).join(block.new_string);
  }

  return replaceOne(source, block.old_string, block.new_string);
}

function parseSearchReplacePatch(patch: string): EditBlock[] {
  const normalized = patch.replace(/\r\n/g, "\n");
  const matches = [...normalized.matchAll(/<<<<<<< SEARCH\n([\s\S]*?)\n=======\n([\s\S]*?)\n>>>>>>> REPLACE/g)];

  if (matches.length === 0) {
    throw new Error(
      "Patch format is invalid. Use SEARCH/REPLACE blocks with <<<<<<< SEARCH, =======, and >>>>>>> REPLACE."
    );
  }

  return matches.map((match) => ({
    old_string: match[1],
    new_string: match[2]
  }));
}

function normalizeEditBlocks(input: Record<string, unknown>): EditBlock[] {
  if (typeof input.patch === "string" && input.patch.trim()) {
    return parseSearchReplacePatch(input.patch);
  }

  if (Array.isArray(input.edits) && input.edits.length > 0) {
    return input.edits.map((entry, index) => {
      if (!entry || typeof entry !== "object") {
        throw new Error(`edits[${index}] must be an object.`);
      }

      const record = entry as Record<string, unknown>;
      return {
        old_string: typeof record.old_string === "string" ? record.old_string : "",
        new_string: typeof record.new_string === "string" ? record.new_string : "",
        replace_all: coerceOptionalBoolean(record.replace_all, `edits[${index}].replace_all`)
      };
    });
  }

  if (typeof input.old_string === "string" && typeof input.new_string === "string") {
    return [
      {
        old_string: input.old_string,
        new_string: input.new_string,
        replace_all: coerceOptionalBoolean(input.replace_all, "replace_all")
      }
    ];
  }

  throw new Error("Edit requires either patch, edits, or old_string/new_string.");
}

export const EditTool = buildTool({
  name: "Edit",
  description: `Apply one or more targeted edits to an existing file.

Usage:
- Prefer Edit for targeted changes to existing files.
- The most stable mode is patch with SEARCH/REPLACE blocks that include surrounding context.
- You can also provide edits[] for multiple replacements, or the legacy old_string/new_string fields for one replacement.
- By default each replacement must match exactly once.
- Set replace_all only when every occurrence should change the same way.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      file_path: {
        type: "string",
        description: "Absolute path to the file inside the workspace."
      },
      patch: {
        type: "string",
        description:
          "Preferred patch format using one or more SEARCH/REPLACE blocks: <<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE"
      },
      edits: {
        type: "array",
        description: "Optional explicit list of edit blocks to apply sequentially.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            old_string: {
              type: "string",
              description: "Exact existing content to replace."
            },
            new_string: {
              type: "string",
              description: "Replacement content."
            },
            replace_all: {
              type: "boolean",
              description: "Whether to replace all exact occurrences for this block."
            }
          },
          required: ["old_string", "new_string"]
        },
        minItems: 1
      },
      old_string: {
        type: "string",
        description: "Legacy single-edit field: exact existing content to replace."
      },
      new_string: {
        type: "string",
        description: "Legacy single-edit field: replacement content."
      },
      replace_all: {
        type: "boolean",
        description: "Legacy single-edit field: whether to replace all exact occurrences."
      }
    },
    required: ["file_path"]
  },
  maxResultSizeChars: 20_000,
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  parseCommand() {
    return null;
  },
  normalizeInput(input, context): EditToolInput {
    return {
      file_path: ensurePathInsideWorkspace(
        context.workspaceRoot,
        coerceRequiredString(input.file_path, "file_path")
      ),
      old_string: typeof input.old_string === "string" ? input.old_string : undefined,
      new_string: typeof input.new_string === "string" ? input.new_string : undefined,
      replace_all: coerceOptionalBoolean(input.replace_all, "replace_all"),
      patch: typeof input.patch === "string" ? input.patch : undefined,
      edits: normalizeEditBlocks(input)
    };
  },
  getInputSummary(input): string {
    return path.relative(process.cwd(), input.file_path) || input.file_path;
  },
  getStepTitle(input): string {
    return `Edit file ${path.basename(input.file_path)}`;
  },
  async execute(input) {
    ensureExistingFile(input.file_path);

    const current = fs.readFileSync(input.file_path, "utf8");
    const edits = input.edits ?? [];
    const next = edits.reduce((source, edit) => applyEditBlock(source, edit), current);

    fs.writeFileSync(input.file_path, next, "utf8");

    return {
      rawOutputText: next,
      preview: truncatePreview(`Edited ${input.file_path}`),
      mimeType: "text/plain",
      artifactKind: "diff" as const,
      llmContent: {
        file_path: input.file_path,
        edit_mode: input.patch ? "patch" : edits.length > 1 ? "multi_edit" : "single_edit",
        edit_count: edits.length,
        patch_preview: input.patch ? truncatePreview(input.patch, 1000) : null,
        edits: edits.map((edit) => ({
          replace_all: Boolean(edit.replace_all),
          old_string_preview: truncatePreview(edit.old_string, 400),
          new_string_preview: truncatePreview(edit.new_string, 400)
        }))
      }
    };
  }
});
