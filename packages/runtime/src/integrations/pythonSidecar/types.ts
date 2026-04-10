export type PythonCapabilityRequestEnvelope<Payload extends Record<string, unknown>> = {
  request_id?: string | null;
  session?: PythonSidecarSessionBinding | null;
  payload: Payload;
};

export type PythonSidecarSessionBinding = {
  mode?: "stateless" | "reuse";
  session_id?: string | null;
  session_type?: string | null;
  metadata?: Record<string, unknown> | null;
};

export type PythonSidecarHealthResponse = {
  ok: true;
  service: string;
  protocol_version: string;
  capabilities: string[];
  capability_manifests: PythonCapabilityManifest[];
  session_support: {
    enabled: boolean;
    transport: "in_memory";
  };
};

export type PythonCapabilityManifest = {
  name: string;
  description: string;
  provider: string;
  input_schema: Record<string, unknown>;
  tags: string[];
  session: {
    mode: "stateless" | "optional" | "required";
    session_type: string | null;
  };
};

export type PythonSidecarSessionSnapshot = {
  id: string;
  session_type: string;
  status: string;
  metadata: Record<string, unknown>;
  resource_hints: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  expires_at: string;
};

export type PythonCapabilitySuccess<Data extends Record<string, unknown>> = {
  ok: true;
  data: Data;
  meta: {
    capability: string;
    provider: string;
    duration_ms: number | null;
    [key: string]: unknown;
  };
};

export type PythonCapabilityFailure = {
  ok: false;
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown> | null;
  };
  meta?: {
    capability?: string;
    provider?: string;
    duration_ms?: number | null;
    [key: string]: unknown;
  } | null;
};

export type PythonCapabilityResponse<Data extends Record<string, unknown>> =
  | PythonCapabilitySuccess<Data>
  | PythonCapabilityFailure;

export type WebFetchCapabilityRequest = {
  url: string;
  max_chars?: number;
  extraction_mode?: "article" | "technical_doc" | "portal";
};

export type WebFetchCapabilityResponseData = {
  url: string;
  final_url: string;
  title: string | null;
  excerpt: string | null;
  content_markdown: string;
  content_text: string;
  section_titles: string[];
  content_type: string | null;
  status_code: number;
  word_count: number;
};

export interface PythonSidecarClientLike {
  callCapability<Payload extends Record<string, unknown>, Data extends Record<string, unknown>>(input: {
    capability: string;
    payload: Payload;
    session?: PythonSidecarSessionBinding | null;
  }): Promise<PythonCapabilityResponse<Data>>;
  createSession(input: {
    sessionType: string;
    metadata?: Record<string, unknown>;
  }): Promise<PythonSidecarSessionSnapshot>;
  getSession(sessionId: string): Promise<PythonSidecarSessionSnapshot | null>;
  deleteSession(sessionId: string): Promise<boolean>;
  listCapabilities(): Promise<PythonCapabilityManifest[]>;
}
