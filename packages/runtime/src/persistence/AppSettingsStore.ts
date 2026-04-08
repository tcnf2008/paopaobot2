import fs from "node:fs";
import path from "node:path";
import type { AppSettings } from "@paopao/shared";
import { writeJsonAtomic } from "./taskStoreUtils.ts";

const DEFAULT_APP_SETTINGS: AppSettings = {
  accessPermission: "workspace_only"
};

type AppSettingsStoreOptions = {
  path: string;
};

export class AppSettingsStore {
  constructor(private readonly options: AppSettingsStoreOptions) {}

  private ensureParentDir(): void {
    fs.mkdirSync(path.dirname(this.options.path), { recursive: true });
  }

  read(): AppSettings {
    if (!fs.existsSync(this.options.path)) {
      return DEFAULT_APP_SETTINGS;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(this.options.path, "utf8")) as Partial<AppSettings>;
      return {
        accessPermission:
          parsed.accessPermission === "full_disk_access" ? "full_disk_access" : "workspace_only"
      };
    } catch {
      return DEFAULT_APP_SETTINGS;
    }
  }

  write(input: Partial<AppSettings>): AppSettings {
    const nextSettings: AppSettings = {
      ...this.read(),
      ...input,
      accessPermission:
        input.accessPermission === "full_disk_access" ? "full_disk_access" : "workspace_only"
    };

    this.ensureParentDir();
    writeJsonAtomic(this.options.path, nextSettings);
    return nextSettings;
  }
}
