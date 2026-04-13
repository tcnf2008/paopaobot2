import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import electron from "vite-plugin-electron/simple";

const repoRoot = path.resolve(__dirname, "../..");
const canvasShimPath = path.resolve(__dirname, "electron/shims/canvas.ts");
const sharedAliases = {
  "@paopao/shared": path.resolve(repoRoot, "packages/shared/src/index.ts"),
  "@paopao/runtime": path.resolve(repoRoot, "packages/runtime/src/index.ts"),
  canvas: canvasShimPath
};
const mainWatchRoots = [
  path.resolve(repoRoot, "apps/desktop/electron"),
  path.resolve(repoRoot, "packages/runtime/src"),
  path.resolve(repoRoot, "packages/shared/src")
];
const electronMainExternal = [
  /^node:/,
  /^puppeteer$/,
  /^puppeteer-core$/,
  /^@puppeteer\//,
  /^ws$/,
  /^bufferutil$/,
  /^utf-8-validate$/
];

function collectWatchEntries(rootPath: string): string[] {
  if (!fs.existsSync(rootPath)) {
    return [];
  }

  const entries = [rootPath];
  const queue = [rootPath];

  while (queue.length > 0) {
    const currentPath = queue.shift();
    if (!currentPath) {
      continue;
    }

    for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
      const nextPath = path.join(currentPath, entry.name);
      entries.push(nextPath);
      if (entry.isDirectory()) {
        queue.push(nextPath);
      }
    }
  }

  return entries;
}

function watchExternalElectronSources(label: string, roots: string[]): Plugin {
  return {
    name: `watch-external-electron-sources:${label}`,
    buildStart() {
      for (const rootPath of roots) {
        for (const watchedPath of collectWatchEntries(rootPath)) {
          this.addWatchFile(watchedPath);
        }
      }
    }
  };
}

function createMainOnStart() {
  let hasStartedElectronApp = false;

  return async ({
    startup
  }: {
    startup: (argv?: string[], options?: import("node:child_process").SpawnOptions) => Promise<void>;
    reload: () => void;
  }) => {
    console.log(
      hasStartedElectronApp
        ? "[paopao] Main bundle rebuilt, restarting Electron app."
        : "[paopao] Main bundle ready, starting Electron app."
    );
    await startup();
    hasStartedElectronApp = true;
  };
}

export default defineConfig({
  resolve: {
    alias: sharedAliases
  },
  plugins: [
    react(),
    electron({
      main: {
        entry: "electron/main.ts",
        onstart: createMainOnStart(),
        vite: {
          resolve: {
            alias: sharedAliases
          },
          plugins: [watchExternalElectronSources("main", mainWatchRoots)],
          build: {
            rollupOptions: {
              external: electronMainExternal
            }
          }
        }
      },
      preload: {
        input: path.join(__dirname, "electron/preload.ts"),
        vite: {
          resolve: {
            alias: sharedAliases
          },
          build: {
            rollupOptions: {
              external: electronMainExternal
            }
          }
        }
      }
    })
  ],
  build: {
    outDir: "dist"
  }
});
