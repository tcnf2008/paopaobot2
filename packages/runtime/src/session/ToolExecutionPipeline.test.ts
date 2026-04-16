import test from "node:test";
import assert from "node:assert/strict";
import { formatToolExecutionErrorForUser } from "./ToolExecutionPipeline.ts";

test("formatToolExecutionErrorForUser appends nested cause details", () => {
  const cause = Object.assign(
    new Error("Client network socket disconnected before secure TLS connection was established"),
    { code: "ECONNRESET" }
  );
  const error = new Error("fetch failed", { cause });

  assert.equal(
    formatToolExecutionErrorForUser(error, "WebFetch"),
    "fetch failed: ECONNRESET: Client network socket disconnected before secure TLS connection was established"
  );
});

test("formatToolExecutionErrorForUser avoids duplicating the same cause text", () => {
  const error = new Error("Fetched page is too large to process.", {
    cause: new Error("Fetched page is too large to process.")
  });

  assert.equal(
    formatToolExecutionErrorForUser(error, "WebFetch"),
    "Fetched page is too large to process."
  );
});

test("formatToolExecutionErrorForUser falls back to a generic tool failure message", () => {
  assert.equal(formatToolExecutionErrorForUser("boom", "WebFetch"), "Tool WebFetch failed.");
});
