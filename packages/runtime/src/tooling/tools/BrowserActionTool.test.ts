import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createToolPlanFromInput } from "../registry.ts";

const ctx = {
  workspaceRoot: process.cwd(),
  accessPermission: "workspace_only" as const
};

describe("BrowserActionTool schema & validation", () => {
  it("requires selector for click and wait_for", () => {
    assert.throws(
      () => createToolPlanFromInput("BrowserAction", { action: "click" }, ctx),
      /requires 'selector'/
    );
    assert.throws(
      () => createToolPlanFromInput("BrowserAction", { action: "wait_for" }, ctx),
      /requires 'selector'/
    );
  });

  it("requires both selector and value for type and select", () => {
    assert.throws(
      () => createToolPlanFromInput("BrowserAction", { action: "type", selector: "@e1" }, ctx),
      /requires both 'selector' and 'value'/
    );
    assert.throws(
      () => createToolPlanFromInput("BrowserAction", { action: "select", value: "opt1" }, ctx),
      /requires both 'selector' and 'value'/
    );
  });

  it("requires key (not value) for press", () => {
    assert.throws(
      () => createToolPlanFromInput("BrowserAction", { action: "press", value: "Enter" }, ctx),
      /requires 'key' \(not 'value'\)/
    );
    assert.doesNotThrow(() => {
      createToolPlanFromInput("BrowserAction", { action: "press", key: "Enter" }, ctx);
    });
  });

  it("defaults scroll direction to down", () => {
    const plan = createToolPlanFromInput("BrowserAction", { action: "scroll", amount: 300 }, ctx);
    assert.strictEqual(plan.input.direction, "down");
  });
});
