import fs from "node:fs";
import path from "node:path";
import type { PreToolUseHookDecision } from "../hooks/types.ts";

const SENSITIVE_FILE_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials",
  "credentials.json"
]);

const SENSITIVE_EXTENSION_PATTERN = /\.(?:pem|key|p12|pfx|keystore|jks)$/i;
const SENSITIVE_DIR_SEGMENT_PATTERN = /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.kube)(?:[\\/]|$)/i;

const EXTREME_BASH_DENY_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:^|\s)rm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(?:\s|$)/i, reason: "Refusing catastrophic root filesystem deletion (rm -rf /)." },
  { pattern: /(?:^|\s)rm\s+-[a-z]*f[a-z]*r[a-z]*\s+\/(?:\s|$)/i, reason: "Refusing catastrophic root filesystem deletion (rm -fr /)." },
  { pattern: /(?:^|\s)(?:mkfs(?:\.[a-z0-9]+)?|shutdown|reboot|halt|poweroff)(?:\s|$)/i, reason: "Refusing destructive system-level administration command." },
  { pattern: /(?:^|\s)dd\s+if=.*\sof=\/dev\/(?:sd|nvme|disk|vd)/i, reason: "Refusing raw block device overwrite via dd." }
];

const HIGH_RISK_BASH_APPROVAL_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:^|\s)rm\s+-[a-z]*r[a-z]*f[a-z]*(?:\s|$)/i, reason: "Recursive forced deletion (rm -rf)" },
  { pattern: /(?:^|\s)rm\s+-[a-z]*f[a-z]*r[a-z]*(?:\s|$)/i, reason: "Recursive forced deletion (rm -fr)" },
  { pattern: /\b(?:curl|wget)\b[^|;\n]*\|\s*(?:sh|bash|zsh|python|node)\b/i, reason: "Piping remote script directly into shell/interpreter" },
  { pattern: /\bgit\s+push\b[^;\n]*\s(?:--force|-f)(?:\s|$)/i, reason: "Force pushing git history (git push --force)" },
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: "Discarding working tree changes (git reset --hard)" },
  { pattern: /(?:^|\s)sudo\s+/i, reason: "Executing privileged command via sudo" },
  { pattern: /\bRemove-Item\b[^;\n]*-Recurse[^;\n]*-Force/i, reason: "Recursive forced deletion via PowerShell Remove-Item" }
];

const PRIVATE_OR_METADATA_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^0\.0\.0\.0$/,
  /^::1$/,
  /^\[::1\]$/,
  /^169\.254\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /\.local$/i,
  /\.internal$/i,
  /^\[?(?:fc|fd)[0-9a-f]{2}:/i,
  /^\[?fe[89ab][0-9a-f]:/i,
  /^\[?::ffff:/i,
  /^\[?::\]?$/
];

function checkSingleSensitivePath(targetPath: string): boolean {
  const normalized = path.normalize(targetPath);
  const base = path.basename(normalized).toLowerCase();

  // 允许读取/编辑模板示例文件
  if (base === ".env.example" || base === ".env.template" || base === ".env.sample") {
    return false;
  }
  if (base.startsWith(".env.") || SENSITIVE_FILE_BASENAMES.has(base)) {
    return true;
  }
  if (SENSITIVE_EXTENSION_PATTERN.test(base)) {
    return true;
  }
  if (SENSITIVE_DIR_SEGMENT_PATTERN.test(normalized)) {
    return true;
  }
  return false;
}

export function isSensitiveFilePath(targetPath: string): boolean {
  if (checkSingleSensitivePath(targetPath)) {
    return true;
  }
  try {
    const resolved = path.resolve(targetPath);
    if (fs.existsSync(resolved)) {
      const real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
      if (real !== resolved && checkSingleSensitivePath(real)) {
        return true;
      }
    }
  } catch {
    // ignore realpath errors for non-existent paths
  }
  return false;
}

export function assertSafePublicHttpUrl(
  rawUrl: string,
  options: { allowLoopback?: boolean } = {}
): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${url.protocol}". Only http and https URLs are allowed.`);
  }

  const hostname = url.hostname.toLowerCase();
  if (hostname.startsWith("169.254.") || hostname === "metadata.google.internal") {
    throw new Error(`Blocked access to cloud metadata endpoint: ${hostname}`);
  }

  if (!options.allowLoopback) {
    if (PRIVATE_OR_METADATA_HOST_PATTERNS.some((pattern) => pattern.test(hostname))) {
      throw new Error(`Blocked SSRF attempt to private or local network host: ${hostname}`);
    }
  }
  return url;
}

export function evaluateToolPermissionPolicy(input: {
  toolName: string;
  toolInput: Record<string, unknown>;
}): PreToolUseHookDecision {
  const { toolName, toolInput } = input;

  if (
    toolName === "Read" ||
    toolName === "Edit" ||
    toolName === "Write" ||
    toolName === "AttachFile"
  ) {
    const filePath = typeof toolInput.file_path === "string" ? toolInput.file_path : "";
    if (filePath && isSensitiveFilePath(filePath)) {
      return {
        decision: "require_approval",
        reason: `Accessing sensitive file requires explicit user approval: ${path.basename(filePath)}`,
        riskLevel: "high",
        category: "sensitive_file"
      };
    }
  }

  if (toolName === "Bash") {
    const command = typeof toolInput.command === "string" ? toolInput.command : "";
    for (const rule of EXTREME_BASH_DENY_PATTERNS) {
      if (rule.pattern.test(command)) {
        return {
          decision: "deny",
          reason: rule.reason,
          code: "dangerous_command_blocked"
        };
      }
    }
    for (const rule of HIGH_RISK_BASH_APPROVAL_PATTERNS) {
      if (rule.pattern.test(command)) {
        return {
          decision: "require_approval",
          reason: `${rule.reason}: ${command.slice(0, 120)}`,
          riskLevel: "high",
          category: "dangerous_command"
        };
      }
    }
  }

  return { decision: "allow" };
}
