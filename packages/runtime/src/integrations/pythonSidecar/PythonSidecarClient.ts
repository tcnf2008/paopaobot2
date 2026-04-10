import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type {
  PythonCapabilityManifest,
  PythonCapabilityRequestEnvelope,
  PythonCapabilityResponse,
  PythonSidecarHealthResponse,
  PythonSidecarClientLike
} from "./types.ts";
import { PythonSidecarManager } from "./PythonSidecarManager.ts";

type PythonSidecarClientOptions = {
  manager: PythonSidecarManager;
  logger: Logger;
};

export class PythonSidecarClient implements PythonSidecarClientLike {
  constructor(private readonly options: PythonSidecarClientOptions) {}

  async callCapability<Payload extends Record<string, unknown>, Data extends Record<string, unknown>>(input: {
    capability: string;
    payload: Payload;
    session?: import("./types.ts").PythonSidecarSessionBinding | null;
  }): Promise<PythonCapabilityResponse<Data>> {
    const baseUrl = await this.options.manager.getBaseUrl();
    const requestBody: PythonCapabilityRequestEnvelope<Payload> = {
      request_id: `pyreq_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      session: input.session ?? null,
      payload: input.payload
    };
    const response = await fetch(`${baseUrl}/capabilities/${encodeURIComponent(input.capability)}`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify(requestBody)
    });
    const bodyText = await response.text();
    let parsed: PythonCapabilityResponse<Data>;
    try {
      parsed = JSON.parse(bodyText) as PythonCapabilityResponse<Data>;
    } catch {
      throw new Error(
        `Python sidecar returned non-JSON response for ${input.capability} (status ${response.status}).`
      );
    }

    if (!response.ok) {
      const errorMessage =
        !parsed.ok && parsed.error?.message
          ? parsed.error.message
          : `Python sidecar request failed for ${input.capability} with status ${response.status}.`;
      throw new Error(errorMessage);
    }
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }

    this.options.logger.debug(
      {
        capability: input.capability,
        provider: parsed.meta.provider,
        durationMs: parsed.meta.duration_ms
      },
      "Python sidecar capability completed"
    );
    return parsed;
  }

  async createSession(input: {
    sessionType: string;
    metadata?: Record<string, unknown>;
  }) {
    const baseUrl = await this.options.manager.getBaseUrl();
    const response = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        session_type: input.sessionType,
        metadata: input.metadata ?? {}
      })
    });
    const payload = await response.json() as { data?: import("./types.ts").PythonSidecarSessionSnapshot };
    if (!response.ok || !payload.data) {
      throw new Error(`Python sidecar failed to create ${input.sessionType} session.`);
    }
    return payload.data;
  }

  async getSession(sessionId: string) {
    const baseUrl = await this.options.manager.getBaseUrl();
    const response = await fetch(`${baseUrl}/sessions/${encodeURIComponent(sessionId)}`);
    if (response.status === 404) {
      return null;
    }
    const payload = await response.json() as { data?: import("./types.ts").PythonSidecarSessionSnapshot };
    if (!response.ok || !payload.data) {
      throw new Error(`Python sidecar failed to read session ${sessionId}.`);
    }
    return payload.data;
  }

  async deleteSession(sessionId: string) {
    const baseUrl = await this.options.manager.getBaseUrl();
    const response = await fetch(`${baseUrl}/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE"
    });
    return response.ok;
  }

  async listCapabilities(): Promise<PythonCapabilityManifest[]> {
    const baseUrl = await this.options.manager.getBaseUrl();
    const response = await fetch(`${baseUrl}/capabilities`, {
      headers: {
        Accept: "application/json"
      }
    });
    if (!response.ok) {
      throw new Error("Python sidecar failed to list capabilities.");
    }
    const payload = await response.json() as {
      capabilities?: PythonCapabilityManifest[];
    };
    return payload.capabilities ?? [];
  }
}
