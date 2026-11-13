import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

let cachedSyncedPath: string | null = null;

/**
 * 补全常见的开发者 PATH 目录（针对 macOS/Linux GUI 桌面应用启动时缺失用户终端环境变量的问题）
 */
export function buildAugmentedPath(basePath: string = process.env.PATH || ""): string {
  const delimiter = path.delimiter;
  const currentEntries = basePath.split(delimiter).filter(Boolean);
  const entrySet = new Set(currentEntries);
  const home = process.env.HOME || process.env.USERPROFILE || "";

  // 常见开发工具链路径（按优先级排列）
  const candidateDirs: string[] = [];

  if (home) {
    candidateDirs.push(path.join(home, ".local", "bin")); // 如 claude code, uv, pipx, poetry
    candidateDirs.push(path.join(home, ".cargo", "bin")); // 如 rust/cargo
    candidateDirs.push(path.join(home, "go", "bin")); // 如 go
  }

  if (process.platform === "darwin") {
    candidateDirs.push("/opt/homebrew/bin");
    candidateDirs.push("/opt/homebrew/sbin");
    candidateDirs.push("/usr/local/bin");
    candidateDirs.push("/usr/local/sbin");
  } else if (process.platform === "linux") {
    candidateDirs.push("/usr/local/bin");
    candidateDirs.push("/usr/local/sbin");
    candidateDirs.push("/usr/bin");
    candidateDirs.push("/bin");
  }

  // 过滤出存在且未在 PATH 中的目录
  const toPrepend: string[] = [];
  for (const dir of candidateDirs) {
    if (!entrySet.has(dir) && existsSync(dir)) {
      toPrepend.push(dir);
      entrySet.add(dir);
    }
  }

  return [...toPrepend, ...currentEntries].join(delimiter);
}

/**
 * 从用户的登录 Shell 中探测真实的 PATH（带超时保护与异常降级）
 */
function probeShellPath(): string | null {
  if (process.platform === "win32") {
    return null;
  }

  const shellCandidates = [
    process.env.SHELL,
    existsSync("/bin/zsh") ? "/bin/zsh" : null,
    existsSync("/bin/bash") ? "/bin/bash" : null
  ].filter((s): s is string => Boolean(s));

  const shell = shellCandidates[0];
  if (!shell) {
    return null;
  }

  const marker = "__PAOPAO_SHELL_PATH__";
  // 优先使用 -lc (Login Shell)，通常仅耗时 10-20ms，避免 -i (Interactive) 触发耗时的自动补全和主题插件
  try {
    const rawOutput = execSync(`${shell} -lc 'echo -n "${marker}"; echo -n "$PATH"'`, {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        ...process.env
      }
    });

    const markerIndex = rawOutput.indexOf(marker);
    if (markerIndex !== -1) {
      const extractedPath = rawOutput.slice(markerIndex + marker.length).trim();
      if (extractedPath) {
        return extractedPath;
      }
    }
  } catch {
    // 降级：如果 -lc 失败，尝试 -ilc (Interactive Login Shell)
    try {
      const rawOutput = execSync(`${shell} -ilc 'echo -n "${marker}"; echo -n "$PATH"'`, {
        encoding: "utf8",
        timeout: 2500,
        stdio: ["ignore", "pipe", "ignore"]
      });
      const markerIndex = rawOutput.indexOf(marker);
      if (markerIndex !== -1) {
        const extractedPath = rawOutput.slice(markerIndex + marker.length).trim();
        if (extractedPath) {
          return extractedPath;
        }
      }
    } catch {
      // 探测失败降级走候选目录补全
    }
  }

  return null;
}

/**
 * 同步并增强当前进程的 Shell PATH 环境变量
 */
export function syncProcessShellEnvironment(): string {
  if (cachedSyncedPath) {
    process.env.PATH = cachedSyncedPath;
    return cachedSyncedPath;
  }

  const shellPath = probeShellPath();
  const basePath = shellPath || process.env.PATH || "";
  const finalPath = buildAugmentedPath(basePath);

  cachedSyncedPath = finalPath;
  process.env.PATH = finalPath;
  return finalPath;
}

/**
 * 重置缓存（主要供单元测试使用）
 */
export function resetSyncedPathCacheForTest(): void {
  cachedSyncedPath = null;
}

/**
 * 获取注入了同步 PATH 的环境字典
 */
export function getSyncedEnvironment(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const syncedPath = syncProcessShellEnvironment();
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: syncedPath
  };
  if (process.platform === "win32") {
    env.Path = syncedPath;
  }
  return env;
}
