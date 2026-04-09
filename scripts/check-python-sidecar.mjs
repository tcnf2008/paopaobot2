import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");
const sidecarRoot = path.join(repoRoot, "python_sidecar");
const pythonPath = process.platform === "win32"
  ? path.join(sidecarRoot, ".venv", "Scripts", "python.exe")
  : path.join(sidecarRoot, ".venv", "bin", "python");
const selfcheckUrl = process.env.PAOPAO_PYTHON_SIDECAR_SELFCHECK_URL ?? "http://example.com";

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function reservePort(host) {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate port")));
        return;
      }
      const port = address.port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function main() {
  if (!fs.existsSync(pythonPath)) {
    throw new Error(`Missing sidecar interpreter at ${pythonPath}. Run scripts/setup-python-sidecar.sh first.`);
  }

  const host = "127.0.0.1";
  const port = await reservePort(host);
  const baseUrl = `http://${host}:${port}`;
  const child = spawn(
    pythonPath,
    ["-m", "uvicorn", "app.main:app", "--host", host, "--port", String(port)],
    {
      cwd: sidecarRoot,
      stdio: ["ignore", "pipe", "pipe"]
    }
  );

  child.stdout.on("data", (chunk) => process.stdout.write(chunk));
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));

  try {
    const deadline = Date.now() + 20_000;
    let health = null;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${baseUrl}/health`);
        if (response.ok) {
          health = await response.json();
          break;
        }
      } catch {
        // keep waiting
      }
      await wait(250);
    }

    if (!health) {
      throw new Error("python_sidecar health check timed out.");
    }

    const sessionsResponse = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_type: "selfcheck",
        metadata: { source: "check-python-sidecar" }
      })
    });
    if (!sessionsResponse.ok) {
      throw new Error(`Session create failed with status ${sessionsResponse.status}`);
    }
    const sessionPayload = await sessionsResponse.json();
    const sessionId = sessionPayload.data?.id;
    if (!sessionId) {
      throw new Error("Session self-check did not return a session id.");
    }

    const capabilityResponse = await fetch(`${baseUrl}/capabilities/web.fetch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        payload: {
          url: selfcheckUrl,
          max_chars: 1000
        },
        session: {
          mode: "reuse",
          session_id: sessionId
        }
      })
    });
    if (!capabilityResponse.ok) {
      throw new Error(`Capability self-check failed with status ${capabilityResponse.status}`);
    }

    await fetch(`${baseUrl}/sessions/${sessionId}`, { method: "DELETE" });

    console.log("python_sidecar startup self-check passed.");
  } finally {
    child.kill();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
