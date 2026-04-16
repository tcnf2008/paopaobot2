import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatBeijingTimestamp, resolveProcessRuntimeInfo } from "./logger.ts";

test("formatBeijingTimestamp renders ISO timestamps in +08:00", () => {
  assert.equal(
    formatBeijingTimestamp("2026-04-16T03:00:00.123Z"),
    "2026-04-16T11:00:00.123+08:00"
  );
});

test("resolveProcessRuntimeInfo reports process metadata in Beijing time", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-logger-"));
  const entryPath = path.join(tempDir, "entry.js");
  fs.writeFileSync(entryPath, "console.log('test');\n", "utf8");
  const targetMtime = new Date("2026-04-16T04:05:06.789Z");
  fs.utimesSync(entryPath, targetMtime, targetMtime);

  const info = resolveProcessRuntimeInfo(entryPath);

  assert.match(info.processStartAt, /\+08:00$/);
  assert.equal(info.entryLastModifiedAt, "2026-04-16T12:05:06.789+08:00");
  assert.equal(info.buildId, "entry.js@2026-04-16T12:05:06.789+08:00");
});
