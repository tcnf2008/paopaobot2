export type RuntimeCapabilityManifest = {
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
