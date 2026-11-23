import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AttachmentStore } from "./AttachmentStore.ts";
import { StorageLayout } from "./storageLayout.ts";

test("AttachmentStore imports local files preserving optional originalName and mimeType", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "attachment-test-"));
  const storageLayout = new StorageLayout({
    dataRoot: tmpDir,
    skillsRoot: path.join(tmpDir, "skills"),
    workspaceIdFromRoot: () => "ws_test"
  });

  let idCounter = 0;
  const store = new AttachmentStore({
    createId: (prefix) => `${prefix}_${++idCounter}`,
    nowIso: () => new Date().toISOString(),
    storageLayout
  });

  const sourceFile = path.join(tmpDir, "temp-hashed_photo.dat");
  fs.writeFileSync(sourceFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])); // PNG magic bytes

  const sessionId = "session_test_att";

  // Case 1: Without originalName, uses basename of the file
  const att1 = store.importLocalFile({
    rootPath: tmpDir,
    workspaceId: "ws_test",
    sessionId,
    localPath: sourceFile,
    source: "user_upload"
  });
  assert.equal(att1.name, "temp-hashed_photo.dat");
  assert.equal(att1.originalName, "temp-hashed_photo.dat");
  assert.ok(fs.existsSync(att1.storagePath));

  // Case 2: With originalName and mimeType, uses the preserved filename and mimeType
  const att2 = store.importLocalFile({
    rootPath: tmpDir,
    workspaceId: "ws_test",
    sessionId,
    localPath: att1.storagePath,
    originalName: "original_diagram.png",
    mimeType: "image/png",
    source: "user_upload"
  });

  assert.equal(att2.name, "original_diagram.png");
  assert.equal(att2.originalName, "original_diagram.png");
  assert.equal(att2.mimeType, "image/png");
  assert.equal(att2.previewKind, "image");
  assert.ok(fs.existsSync(att2.storagePath));
  assert.ok(att2.storagePath.endsWith("-original_diagram.png"));

  // Check readAttachment
  const readBack = store.readAttachment(tmpDir, sessionId, att2.assetId);
  assert.ok(readBack);
  assert.equal(readBack.name, "original_diagram.png");
  assert.equal(readBack.mimeType, "image/png");

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
