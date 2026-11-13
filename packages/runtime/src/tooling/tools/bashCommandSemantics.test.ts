import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractBaseCommand, interpretCommandResult } from "./bashCommandSemantics.ts";

describe("bashCommandSemantics", () => {
  describe("extractBaseCommand", () => {
    it("extracts simple command", () => {
      assert.strictEqual(extractBaseCommand("grep foo file.txt"), "grep");
      assert.strictEqual(extractBaseCommand("npm test"), "npm");
    });

    it("extracts base command from pipeline", () => {
      assert.strictEqual(extractBaseCommand("cat file.txt | grep -c foo"), "grep");
      assert.strictEqual(extractBaseCommand("echo $PATH | tr ':' '\\n' | grep -c '.local/bin'"), "grep");
    });

    it("extracts base command from semicolon chained commands", () => {
      const cmd = 'grep -n ".local/bin" ~/.zshrc | head -5; echo "---"; echo $PATH | tr \':\' \'\\n\' | grep -c \'.local/bin\'';
      assert.strictEqual(extractBaseCommand(cmd), "grep");
    });

    it("extracts base command from logical and/or", () => {
      assert.strictEqual(extractBaseCommand("test -f foo && diff a b"), "diff");
      assert.strictEqual(extractBaseCommand("cd /tmp || exit 1"), "exit");
    });

    it("extracts base command correctly when arguments contain quotes with semicolons or pipes", () => {
      assert.strictEqual(extractBaseCommand('git commit -m "feat: add feature; fix bug"'), "git");
      assert.strictEqual(extractBaseCommand("grep 'foo | bar' test.txt"), "grep");
    });

    it("extracts Windows cmdlets / tools", () => {
      assert.strictEqual(extractBaseCommand("findstr /c:'test' file.txt"), "findstr");
      assert.strictEqual(extractBaseCommand("fc file1.txt file2.txt"), "fc");
    });

    it("ignores env vars and prefixes like sudo / env", () => {
      assert.strictEqual(extractBaseCommand("FOO=1 BAR=2 sudo -u user /usr/bin/rg 'pattern'"), "rg");
      assert.strictEqual(extractBaseCommand("env NODE_ENV=production node server.js"), "node");
    });
  });

  describe("interpretCommandResult", () => {
    it("treats exit code 0 as success for any command", () => {
      assert.deepStrictEqual(interpretCommandResult("grep foo", 0, "foo", ""), {
        isError: false
      });
      assert.deepStrictEqual(interpretCommandResult("npm test", 0, "pass", ""), {
        isError: false
      });
    });

    it("interprets grep / rg exit code 1 as non-error with message", () => {
      const res = interpretCommandResult("echo hello | grep world", 1, "", "");
      assert.strictEqual(res.isError, false);
      assert.strictEqual(res.message, "No matches found");

      const rgRes = interpretCommandResult("rg world", 1, "", "");
      assert.strictEqual(rgRes.isError, false);
      assert.strictEqual(rgRes.message, "No matches found");
    });

    it("interprets grep exit code >= 2 as error", () => {
      const res = interpretCommandResult("grep --invalid-flag", 2, "", "grep: unrecognized option");
      assert.strictEqual(res.isError, true);
    });

    it("interprets diff exit code 1 as non-error with message", () => {
      const res = interpretCommandResult("diff file1.txt file2.txt", 1, "diff output", "");
      assert.strictEqual(res.isError, false);
      assert.strictEqual(res.message, "Files differ");
    });

    it("interprets test / [ exit code 1 as non-error with message", () => {
      const res1 = interpretCommandResult("test -f /tmp/no-such-file", 1, "", "");
      assert.strictEqual(res1.isError, false);
      assert.strictEqual(res1.message, "Condition is false");

      const res2 = interpretCommandResult("[ -d /tmp/foo ]", 1, "", "");
      assert.strictEqual(res2.isError, false);
      assert.strictEqual(res2.message, "Condition is false");
    });

    it("interprets other commands exit code !== 0 as error with code", () => {
      const res = interpretCommandResult("python3 -c 'import missing'", 1, "", "ModuleNotFoundError");
      assert.strictEqual(res.isError, true);
      assert.strictEqual(res.message, "Command failed with exit code 1");
    });
  });
});
