import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import electron from "vite-plugin-electron/simple";

const repoRoot = path.resolve(__dirname, "../..");

export default defineConfig({
  resolve: {
    alias: {
      "@paopao/shared": path.resolve(repoRoot, "packages/shared/src/index.ts"),
      "@paopao/runtime": path.resolve(repoRoot, "packages/runtime/src/index.ts")
    }
  },
  plugins: [
    react(),
    electron({
      main: {
        entry: "electron/main.ts",
        vite: {
          build: {
            rollupOptions: {
              external: [/^node:/]
            }
          }
        }
      },
      preload: {
        input: path.join(__dirname, "electron/preload.ts"),
        vite: {
          build: {
            rollupOptions: {
              external: [/^node:/]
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
