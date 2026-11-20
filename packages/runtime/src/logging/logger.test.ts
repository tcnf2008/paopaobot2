import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_MAX_LOG_SIZE_BYTES,
  DEFAULT_MAX_LOG_BACKUPS,
  formatBeijingTimestamp,
  getRotatedLogFilePath,
  resolveMaxLogBackups,
  resolveMaxLogSizeBytes,
  resolveProcessRuntimeInfo,
  resolveRotatedLogFilePath,
  RotatingFileDestination,
  createAppLogger,
  resetLogDestinationsForTesting
} from "./logger.ts";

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

test("default log limits conform to 2GB and 1 backup", () => {
  assert.equal(DEFAULT_MAX_LOG_SIZE_BYTES, 2 * 1024 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_LOG_BACKUPS, 1);
  assert.equal(resolveMaxLogSizeBytes(), 2 * 1024 * 1024 * 1024);
  assert.equal(resolveMaxLogBackups(), 1);
});

test("resolveMaxLogSizeBytes and resolveMaxLogBackups respect options and environment variables", () => {
  assert.equal(resolveMaxLogSizeBytes(5000), 5000);
  assert.equal(resolveMaxLogBackups(3), 3);

  const originalEnvSize = process.env.PAOPAO_MAX_LOG_SIZE_BYTES;
  const originalEnvBackups = process.env.PAOPAO_MAX_LOG_BACKUPS;

  try {
    process.env.PAOPAO_MAX_LOG_SIZE_BYTES = "1048576";
    process.env.PAOPAO_MAX_LOG_BACKUPS = "2";

    assert.equal(resolveMaxLogSizeBytes(), 1048576);
    assert.equal(resolveMaxLogBackups(), 2);
  } finally {
    if (originalEnvSize !== undefined) {
      process.env.PAOPAO_MAX_LOG_SIZE_BYTES = originalEnvSize;
    } else {
      delete process.env.PAOPAO_MAX_LOG_SIZE_BYTES;
    }
    if (originalEnvBackups !== undefined) {
      process.env.PAOPAO_MAX_LOG_BACKUPS = originalEnvBackups;
    } else {
      delete process.env.PAOPAO_MAX_LOG_BACKUPS;
    }
  }
});

test("rotated log file paths are formatted as <basename>.<index><ext>", () => {
  const filePath = "/tmp/logs/app.log";
  assert.equal(getRotatedLogFilePath(filePath, 1), "/tmp/logs/app.1.log");
  assert.equal(getRotatedLogFilePath(filePath, 2), "/tmp/logs/app.2.log");
  assert.match(resolveRotatedLogFilePath("/tmp/paopao-data", 1), /[\\/]logs[\\/]app\.1\.log$/);
});

test("RotatingFileDestination rotates log file when size limit is exceeded", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-rot-test-"));
  const logFilePath = path.join(tempDir, "app.log");
  const rotatedFilePath = path.join(tempDir, "app.1.log");

  const dest = new RotatingFileDestination({
    logFilePath,
    maxFileSizeBytes: 50,
    maxBackups: 1
  });

  try {
    dest.write("12345678901234567890\n"); // 21 bytes
    assert.equal(dest.size, 21);
    assert.equal(fs.existsSync(rotatedFilePath), false);

    dest.write("12345678901234567890\n"); // 21 bytes, total 42 bytes
    assert.equal(dest.size, 42);
    assert.equal(fs.existsSync(rotatedFilePath), false);

    // 3rd write: 42 + 21 = 63 > 50, should trigger rotation before write
    dest.write("12345678901234567890\n");

    assert.equal(fs.existsSync(rotatedFilePath), true);
    assert.equal(fs.statSync(rotatedFilePath).size, 42);
    assert.equal(fs.statSync(logFilePath).size, 21);
    assert.equal(dest.size, 21);
  } finally {
    dest.destroy();
  }
});

test("RotatingFileDestination rotates on startup if initial log file already exceeds limit", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-rot-init-"));
  const logFilePath = path.join(tempDir, "app.log");
  const rotatedFilePath = path.join(tempDir, "app.1.log");

  // Create pre-existing file with 100 bytes
  fs.writeFileSync(logFilePath, "x".repeat(100), "utf8");
  assert.equal(fs.statSync(logFilePath).size, 100);

  const dest = new RotatingFileDestination({
    logFilePath,
    maxFileSizeBytes: 50,
    maxBackups: 1
  });

  try {
    // Initial file was >= 50 bytes, so it should be rotated on construction
    assert.equal(fs.existsSync(rotatedFilePath), true);
    assert.equal(fs.statSync(rotatedFilePath).size, 100);
    assert.equal(fs.statSync(logFilePath).size, 0);
    assert.equal(dest.size, 0);

    dest.write("new content\n");
    assert.equal(fs.statSync(logFilePath).size, 12);
  } finally {
    dest.destroy();
  }
});

test("RotatingFileDestination handles multiple backups and drops oldest", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-rot-multi-"));
  const logFilePath = path.join(tempDir, "app.log");
  const b1 = path.join(tempDir, "app.1.log");
  const b2 = path.join(tempDir, "app.2.log");

  const dest = new RotatingFileDestination({
    logFilePath,
    maxFileSizeBytes: 30,
    maxBackups: 2
  });

  try {
    dest.write("chunk-1\n"); // 8 bytes
    dest.write("chunk-2-fills-up\n"); // 17 bytes, total 25 bytes

    // Exceeds 30: rotates app.log -> app.1.log
    dest.write("chunk-3\n"); // 8 bytes in new app.log
    assert.equal(fs.existsSync(b1), true);
    assert.equal(fs.existsSync(b2), false);

    dest.write("chunk-4-fills-up\n"); // 17 bytes, total 25 bytes

    // Exceeds 30 again: rotates app.1.log -> app.2.log, app.log -> app.1.log
    dest.write("chunk-5\n");
    assert.equal(fs.existsSync(b1), true);
    assert.equal(fs.existsSync(b2), true);

    dest.write("chunk-6-fills-up\n");

    // Exceeds 30 third time: app.2.log is removed and replaced by previous app.1.log
    dest.write("chunk-7\n");
    assert.equal(fs.existsSync(b1), true);
    assert.equal(fs.existsSync(b2), true);
    assert.equal(fs.existsSync(path.join(tempDir, "app.3.log")), false);
  } finally {
    dest.destroy();
  }
});

test("RotatingFileDestination handles maxBackups = 0 without retaining backup files", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-rot-zero-"));
  const logFilePath = path.join(tempDir, "app.log");
  const b1 = path.join(tempDir, "app.1.log");

  const dest = new RotatingFileDestination({
    logFilePath,
    maxFileSizeBytes: 30,
    maxBackups: 0
  });

  try {
    dest.write("chunk-1-long-content\n"); // 21 bytes
    dest.write("chunk-2-exceeds-limit\n"); // 22 bytes, total would be 43 > 30

    assert.equal(fs.existsSync(b1), false);
    assert.equal(fs.existsSync(logFilePath), true);
    assert.equal(fs.statSync(logFilePath).size, 22);
  } finally {
    dest.destroy();
  }
});

test("createAppLogger writes through RotatingFileDestination and shares destination across loggers", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-logger-integ-"));
  resetLogDestinationsForTesting();

  try {
    const loggerA = createAppLogger({
      dataRoot: tempDir,
      name: "test-logger-a",
      maxFileSizeBytes: 200,
      maxBackups: 1
    });

    const loggerB = createAppLogger({
      dataRoot: tempDir,
      name: "test-logger-b",
      maxFileSizeBytes: 200,
      maxBackups: 1
    });

    const logFilePath = path.join(tempDir, "logs", "app.log");
    const rotatedFilePath = path.join(tempDir, "logs", "app.1.log");

    for (let i = 0; i < 5; i++) {
      loggerA.info({ i }, "Message from logger A");
      loggerB.info({ i }, "Message from logger B");
    }

    assert.equal(fs.existsSync(logFilePath), true);
    assert.equal(fs.existsSync(rotatedFilePath), true);
    // Both files should be within the 200-byte limit
    assert.ok(fs.statSync(rotatedFilePath).size <= 200);
    assert.ok(fs.statSync(logFilePath).size <= 200);
  } finally {
    resetLogDestinationsForTesting();
  }
});

test("createAppLogger delivers debug level logs to fileDestination without dropping them", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paopao-logger-debug-"));
  resetLogDestinationsForTesting();

  try {
    const logger = createAppLogger({
      dataRoot: tempDir,
      name: "test-debug-logger",
      level: "debug",
      maxFileSizeBytes: 10000,
      maxBackups: 1
    });

    logger.debug({ payload: "test-debug-value" }, "This is a debug message");

    const logFilePath = path.join(tempDir, "logs", "app.log");
    assert.equal(fs.existsSync(logFilePath), true);
    const content = fs.readFileSync(logFilePath, "utf8");
    assert.match(content, /"level":20/);
    assert.match(content, /test-debug-value/);
    assert.match(content, /This is a debug message/);
  } finally {
    resetLogDestinationsForTesting();
  }
});
