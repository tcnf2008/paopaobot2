import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { Logger } from "pino";
import type { PythonSidecarHealthResponse } from "./types.ts";

type PythonSidecarManagerOptions = {
  repoRoot?: string;
  logger: Logger;
};

type PythonSidecarConfig = {
  baseUrlOverride: string | null;
  host: string;
  portOverride: number | null;
  startupTimeoutMs: number;
  healthcheckIntervalMs: number;
  pythonExecutableOverride: string | null;
};

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_HEALTHCHECK_INTERVAL_MS = 250;
const REQUIRED_PROTOCOL_VERSION = "2026-04-09";

function parsePositiveInt(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function reserveEphemeralPort(host: string): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate sidecar port.")));
        return;
      }
      const port = address.port;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });
}

function resolveRepoRoot(repoRoot?: string): string {
  return path.resolve(repoRoot ?? process.cwd());
}

function readPythonSidecarConfig(env: NodeJS.ProcessEnv = process.env): PythonSidecarConfig {
  return {
    baseUrlOverride: env.PAOPAO_PYTHON_SIDECAR_BASE_URL?.trim() || null,
    host: env.PAOPAO_PYTHON_SIDECAR_HOST?.trim() || DEFAULT_HOST,
    portOverride: parsePositiveInt(env.PAOPAO_PYTHON_SIDECAR_PORT),
    startupTimeoutMs:
      parsePositiveInt(env.PAOPAO_PYTHON_SIDECAR_STARTUP_TIMEOUT_MS) ?? DEFAULT_STARTUP_TIMEOUT_MS,
    healthcheckIntervalMs:
      parsePositiveInt(env.PAOPAO_PYTHON_SIDECAR_HEALTHCHECK_INTERVAL_MS) ?? DEFAULT_HEALTHCHECK_INTERVAL_MS,
    pythonExecutableOverride: env.PAOPAO_PYTHON_SIDECAR_PYTHON?.trim() || null
  };
}

function resolveDefaultPythonExecutable(repoRoot?: string): string {
  const sidecarRoot = path.join(resolveRepoRoot(repoRoot), "python_sidecar");
  if (process.platform === "win32") {
    return path.join(sidecarRoot, ".venv", "Scripts", "python.exe");
  }
  return path.join(sidecarRoot, ".venv", "bin", "python");
}

export class PythonSidecarManager {
  private readonly config: PythonSidecarConfig;

  private readonly sidecarRoot: string;

  private childProcess: ChildProcess | null = null;

  private baseUrlPromise: Promise<string> | null = null;

  private cleanupRegistered = false;

  constructor(private readonly options: PythonSidecarManagerOptions) {
    this.config = readPythonSidecarConfig();
    this.sidecarRoot = path.join(resolveRepoRoot(options.repoRoot), "python_sidecar");
  }

  async getBaseUrl(): Promise<string> {
    if (this.config.baseUrlOverride) {
      return this.config.baseUrlOverride;
    }
    if (!this.baseUrlPromise) {
      this.baseUrlPromise = this.startManagedSidecar().catch((error: unknown) => {
        this.baseUrlPromise = null;
        throw error;
      });
    }
    return await this.baseUrlPromise;
  }

  private async startManagedSidecar(): Promise<string> {
    const pythonExecutable =
      this.config.pythonExecutableOverride ?? resolveDefaultPythonExecutable(this.options.repoRoot);
    if (!fs.existsSync(pythonExecutable)) {
      throw new Error(
        `Python sidecar interpreter not found at ${pythonExecutable}. Create python_sidecar/.venv before using WebFetch.`
      );
    }

    const port = this.config.portOverride ?? await reserveEphemeralPort(this.config.host);
    const baseUrl = `http://${this.config.host}:${port}`;
    const child = spawn(
      pythonExecutable,
      [
        "-m",
        "uvicorn",
        "app.main:app",
        "--host",
        this.config.host,
        "--port",
        String(port)
      ],
      {
        cwd: this.sidecarRoot,
        env: {
          ...process.env,
          PYTHONUNBUFFERED: "1"
        },
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    this.childProcess = child;
    this.registerCleanup();

    child.stdout?.on("data", (chunk) => {
      this.options.logger.debug({ output: String(chunk).trim() }, "Python sidecar stdout");
    });
    child.stderr?.on("data", (chunk) => {
      this.options.logger.warn({ output: String(chunk).trim() }, "Python sidecar stderr");
    });
    child.once("exit", (code, signal) => {
      this.options.logger.warn({ code, signal }, "Python sidecar exited");
      this.childProcess = null;
      this.baseUrlPromise = null;
    });

    await this.waitForHealthy(baseUrl, child);
    this.options.logger.info({ baseUrl }, "Python sidecar ready");
    return baseUrl;
  }

  private async waitForHealthy(baseUrl: string, child: ChildProcess): Promise<void> {
    const startedAt = Date.now();
    while (Date.now() - startedAt < this.config.startupTimeoutMs) {
      if (child.exitCode !== null) {
        throw new Error(`Python sidecar exited early with code ${child.exitCode}.`);
      }
      try {
        const response = await fetch(`${baseUrl}/health`, {
          signal: AbortSignal.timeout(this.config.healthcheckIntervalMs)
        });
        if (response.ok) {
          const payload = await response.json() as PythonSidecarHealthResponse;
          this.validateHealthPayload(payload);
          return;
        }
      } catch {
        // Keep polling until timeout.
      }
      await wait(this.config.healthcheckIntervalMs);
    }

    throw new Error(
      `Python sidecar did not become healthy within ${this.config.startupTimeoutMs}ms.`
    );
  }

  private registerCleanup(): void {
    if (this.cleanupRegistered) {
      return;
    }
    this.cleanupRegistered = true;
    process.once("exit", () => {
      if (this.childProcess && this.childProcess.exitCode === null) {
        this.childProcess.kill();
      }
    });
  }

  private validateHealthPayload(payload: PythonSidecarHealthResponse): void {
    if (payload.protocol_version !== REQUIRED_PROTOCOL_VERSION) {
      throw new Error(
        `Python sidecar protocol mismatch: expected ${REQUIRED_PROTOCOL_VERSION}, got ${payload.protocol_version}.`
      );
    }
    if (!payload.session_support?.enabled) {
      throw new Error("Python sidecar session support is required but was not reported by /health.");
    }
    if (!payload.capabilities.includes("web.fetch")) {
      throw new Error("Python sidecar is missing required capability web.fetch.");
    }
    if (!payload.capability_manifests.some((manifest) => manifest.name === "web.fetch")) {
      throw new Error("Python sidecar is missing required manifest for web.fetch.");
    }
  }
}
