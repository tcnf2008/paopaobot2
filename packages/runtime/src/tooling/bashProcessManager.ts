import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";

export type BackgroundProcessStatus = "running" | "completed" | "failed" | "killed";

export type BackgroundProcessRecord = {
  id: string;
  command: string;
  cwd: string;
  sessionId?: string | null;
  pid: number | undefined;
  status: BackgroundProcessStatus;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  outputBuffer: string[];
  totalLines: number;
  error?: string;
};

class BashProcessManager {
  private static readonly MAX_BUFFER_LINES = 1_000;
  private static readonly MAX_BUFFER_CHARS = 128 * 1024; // 128 KB
  private static readonly MAX_TERMINATED_RECORDS = 50;
  private readonly processes = new Map<string, {
    record: BackgroundProcessRecord;
    child: ChildProcess;
  }>();

  private idCounter = 0;

  private generateId(): string {
    this.idCounter += 1;
    return `bg_proc_${Date.now()}_${this.idCounter}`;
  }

  private pruneTerminatedProcesses(): void {
    const terminated = Array.from(this.processes.entries())
      .filter(([_, entry]) => entry.record.status !== "running")
      .sort((a, b) => (a[1].record.endedAt ?? 0) - (b[1].record.endedAt ?? 0));

    while (terminated.length > BashProcessManager.MAX_TERMINATED_RECORDS) {
      const oldest = terminated.shift();
      if (oldest) {
        this.processes.delete(oldest[0]);
      }
    }
  }

  /**
   * 启动一个常驻后台进程
   */
  async startProcess(options: {
    command: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    shellPath: string;
    shellArgs: string[];
    sessionId?: string | null;
    initialWaitMs?: number;
  }): Promise<{ record: BackgroundProcessRecord; initialOutput: string }> {
    const id = this.generateId();
    const startedAt = Date.now();

    const child = spawn(options.shellPath, options.shellArgs, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32"
    });

    const record: BackgroundProcessRecord = {
      id,
      command: options.command,
      cwd: options.cwd,
      sessionId: options.sessionId ?? null,
      pid: child.pid,
      status: "running",
      startedAt,
      outputBuffer: [],
      totalLines: 0
    };

    let lineRemainder = "";

    const appendOutput = (data: Buffer | string) => {
      lineRemainder += data.toString();
      const lines = lineRemainder.split("\n");
      lineRemainder = lines.pop() ?? "";
      for (const line of lines) {
        record.outputBuffer.push(line);
        record.totalLines += 1;
      }

      // 控制缓冲区长度
      if (record.outputBuffer.length > BashProcessManager.MAX_BUFFER_LINES) {
        record.outputBuffer = record.outputBuffer.slice(-BashProcessManager.MAX_BUFFER_LINES);
      }
      let totalLength = record.outputBuffer.reduce((sum, line) => sum + line.length, 0);
      while (totalLength > BashProcessManager.MAX_BUFFER_CHARS && record.outputBuffer.length > 1) {
        const removed = record.outputBuffer.shift();
        if (removed) {
          totalLength -= removed.length;
        }
      }
    };

    child.stdout?.on("data", appendOutput);
    child.stderr?.on("data", appendOutput);

    child.on("close", (code, signal) => {
      if (lineRemainder) {
        record.outputBuffer.push(lineRemainder);
        record.totalLines += 1;
        lineRemainder = "";
      }
      record.endedAt = Date.now();
      record.exitCode = code;
      record.signal = signal;
      if (record.status === "running") {
        record.status = code === 0 ? "completed" : "failed";
      }
      this.pruneTerminatedProcesses();
    });

    child.on("error", (err) => {
      record.endedAt = Date.now();
      record.status = "failed";
      record.error = err.message;
      record.outputBuffer.push(`Process launch error: ${err.message}`);
      this.pruneTerminatedProcesses();
    });

    this.processes.set(id, { record, child });

    // 初步等待一小段时间捕获启动初期的日志（如失败报错或就绪信息）
    const waitMs = options.initialWaitMs ?? 800;
    await new Promise((resolve) => setTimeout(resolve, waitMs));

    return {
      record,
      initialOutput: record.outputBuffer.join("\n").trim()
    };
  }

  /**
   * 获取后台进程详情及最新输出
   */
  getProcess(id: string): {
    record: BackgroundProcessRecord;
    recentOutput: string;
    runtimeDurationMs: number;
  } | null {
    const entry = this.processes.get(id);
    if (!entry) {
      return null;
    }

    const { record } = entry;
    const now = record.endedAt ?? Date.now();
    const runtimeDurationMs = now - record.startedAt;

    return {
      record,
      recentOutput: record.outputBuffer.join("\n").trim(),
      runtimeDurationMs
    };
  }

  /**
   * 列出指定 Session 或所有活跃进程
   */
  listProcesses(sessionId?: string | null): Array<{
    id: string;
    pid: number | undefined;
    command: string;
    status: BackgroundProcessStatus;
    runtimeDurationMs: number;
    startedAt: number;
  }> {
    const results = [];
    const now = Date.now();
    for (const { record } of this.processes.values()) {
      if (sessionId && record.sessionId !== sessionId) {
        continue;
      }
      const duration = (record.endedAt ?? now) - record.startedAt;
      results.push({
        id: record.id,
        pid: record.pid,
        command: record.command,
        status: record.status,
        runtimeDurationMs: duration,
        startedAt: record.startedAt
      });
    }
    return results;
  }

  /**
   * 终止指定后台进程
   */
  async killProcess(id: string): Promise<boolean> {
    const entry = this.processes.get(id);
    if (!entry) {
      return false;
    }

    const { record, child } = entry;
    record.status = "killed";
    record.endedAt = Date.now();

    if (child.pid && child.exitCode === null) {
      try {
        if (process.platform === "win32") {
          spawn("taskkill", ["/pid", child.pid.toString(), "/T", "/F"]);
        } else {
          try {
            process.kill(-child.pid, "SIGTERM");
          } catch {
            child.kill("SIGTERM");
          }
          // Escalation: if process does not exit in 1.5s, SIGKILL
          setTimeout(() => {
            if (child.exitCode === null && !child.killed) {
              try {
                process.kill(-child.pid!, "SIGKILL");
              } catch {
                child.kill("SIGKILL");
              }
            }
          }, 1500).unref();
        }
      } catch {
        child.kill("SIGKILL");
      }
    }

    this.pruneTerminatedProcesses();
    return true;
  }

  /**
   * 清理某个 Session 下的所有后台进程
   */
  async killAllForSession(sessionId: string): Promise<void> {
    const kills = [];
    for (const [id, entry] of this.processes.entries()) {
      if (entry.record.sessionId === sessionId && entry.record.status === "running") {
        kills.push(this.killProcess(id));
      }
    }
    await Promise.all(kills);
  }
}

export const bashProcessManager = new BashProcessManager();
