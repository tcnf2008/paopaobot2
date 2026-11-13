import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { buildAugmentedPath, syncProcessShellEnvironment, getSyncedEnvironment } from "./shellEnvironment.ts";

describe("shellEnvironment", () => {
  it("buildAugmentedPath preserves existing entries and prepends existing candidate directories", () => {
    const original = ["/usr/bin", "/bin"].join(path.delimiter);
    const augmented = buildAugmentedPath(original);
    const entries = augmented.split(path.delimiter);

    assert.ok(entries.includes("/usr/bin"));
    assert.ok(entries.includes("/bin"));

    // Check that there are no duplicates
    const uniqueEntries = new Set(entries);
    assert.strictEqual(entries.length, uniqueEntries.size);
  });

  it("syncProcessShellEnvironment updates process.env.PATH and returns non-empty string", () => {
    const result = syncProcessShellEnvironment();
    assert.ok(typeof result === "string" && result.length > 0);
    assert.strictEqual(process.env.PATH, result);
  });

  it("getSyncedEnvironment returns object with updated PATH", () => {
    const env = getSyncedEnvironment({ CUSTOM_VAR: "test" });
    assert.strictEqual(env.CUSTOM_VAR, "test");
    assert.ok(typeof env.PATH === "string" && (env.PATH as string).length > 0);
  });
});
