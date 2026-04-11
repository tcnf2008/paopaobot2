import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execSync } from "node:child_process";

if (process.platform === "win32") {
  try {
    execSync("chcp 65001", { stdio: "ignore" });
  } catch (e) {
    // Ignore error if chcp fails
  }
  process.env.PYTHONIOENCODING = "utf-8";
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const isWindows = process.platform === "win32";
const corepackName = isWindows ? "corepack.cmd" : "corepack";
const corepackPath = path.join(path.dirname(process.execPath), corepackName);
const corepackJsPath = path.join(
  path.dirname(process.execPath),
  "node_modules",
  "corepack",
  "dist",
  "corepack.js",
);

function resolveCorepackRunner() {
  if (isWindows && existsSync(corepackJsPath)) {
    return {
      command: process.execPath,
      prefixArgs: [corepackJsPath],
      displayCommand: `${process.execPath} ${corepackJsPath}`,
    };
  }

  return {
    command: existsSync(corepackPath) ? corepackPath : corepackName,
    prefixArgs: [],
    displayCommand: existsSync(corepackPath) ? corepackPath : corepackName,
  };
}

const corepackRunner = resolveCorepackRunner();

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      stdio: "inherit",
    });

    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`${command} ${args.join(" ")} failed with exit code ${code ?? "unknown"}`));
    });

    child.on("error", reject);
  });
}

async function main() {
  if (!existsSync(path.join(repoRoot, "node_modules"))) {
    console.log("Dependencies are missing. Running pnpm install...");
    await run(corepackRunner.command, [...corepackRunner.prefixArgs, "pnpm", "install", "--frozen-lockfile"]);
  }

  if (!existsSync(path.join(repoRoot, ".env")) && existsSync(path.join(repoRoot, ".env.example"))) {
    console.log("Note: .env was not found. LLM features may be unavailable until it is created.");
  }

  console.log(`Starting paopaobot desktop app from ${repoRoot}`);
  await run(corepackRunner.command, [...corepackRunner.prefixArgs, "pnpm", "dev"]);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
