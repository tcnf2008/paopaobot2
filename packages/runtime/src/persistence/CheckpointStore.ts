import fs from "node:fs";
import path from "node:path";
import type { HarnessCheckpoint } from "../harness/types.ts";

type CheckpointStoreOptions = {
  dataRoot: string;
};

export class CheckpointStore {
  constructor(private readonly options: CheckpointStoreOptions) {}

  writeCheckpoint(runId: string, checkpoint: HarnessCheckpoint): string {
    const checkpointDir = path.join(this.options.dataRoot, "checkpoints");
    fs.mkdirSync(checkpointDir, { recursive: true });

    const tmpPath = path.join(checkpointDir, `${runId}.json.tmp`);
    const finalPath = path.join(checkpointDir, `${runId}.json`);
    fs.writeFileSync(tmpPath, JSON.stringify(checkpoint, null, 2), "utf8");
    fs.renameSync(tmpPath, finalPath);

    return finalPath;
  }

  readCheckpoint(checkpointUri: string): HarnessCheckpoint | null {
    if (!fs.existsSync(checkpointUri)) {
      return null;
    }

    const raw = fs.readFileSync(checkpointUri, "utf8");
    return JSON.parse(raw) as HarnessCheckpoint;
  }
}
