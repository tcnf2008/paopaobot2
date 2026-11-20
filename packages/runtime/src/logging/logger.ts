import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pino, { type Level, type Logger } from "pino";

export const APP_DIR_NAME = ".paopao";
export const LOG_FILE_NAME = "app.log";
export const BEIJING_UTC_OFFSET_HOURS = 8;
export const DEFAULT_MAX_LOG_SIZE_BYTES = 2 * 1024 * 1024 * 1024; // 2GB (2 GiB)
export const DEFAULT_MAX_LOG_BACKUPS = 1;

export type LoggerOptions = {
  dataRoot?: string;
  level?: string;
  name?: string;
  maxFileSizeBytes?: number;
  maxBackups?: number;
};

export type RotatingFileDestinationOptions = {
  logFilePath: string;
  maxFileSizeBytes?: number;
  maxBackups?: number;
};

let rootLogger: Logger | null = null;
let rootLoggerKey: string | null = null;
const destinations = new Map<string, RotatingFileDestination>();

export type ProcessRuntimeInfo = {
  pid: number;
  processStartAt: string;
  entryPath: string | null;
  entryLastModifiedAt: string | null;
  buildId: string | null;
  nodeEnv: string | null;
  viteDevServerUrl: string | null;
};

function padTimePart(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

export function formatBeijingTimestamp(input: Date | number | string = Date.now()): string {
  const source = input instanceof Date ? input : new Date(input);
  const beijingEpochMs = source.getTime() + BEIJING_UTC_OFFSET_HOURS * 60 * 60 * 1000;
  const beijingDate = new Date(beijingEpochMs);

  return `${beijingDate.getUTCFullYear()}-${padTimePart(beijingDate.getUTCMonth() + 1)}-${padTimePart(beijingDate.getUTCDate())}T${padTimePart(beijingDate.getUTCHours())}:${padTimePart(beijingDate.getUTCMinutes())}:${padTimePart(beijingDate.getUTCSeconds())}.${padTimePart(beijingDate.getUTCMilliseconds(), 3)}+08:00`;
}

function beijingPinoTimestamp(): string {
  return `,"time":"${formatBeijingTimestamp()}"`;
}

export function resolveProcessRuntimeInfo(entryPathCandidate?: string | null): ProcessRuntimeInfo {
  const entryPath = entryPathCandidate ? path.resolve(entryPathCandidate) : null;
  const processStartAt = formatBeijingTimestamp(Date.now() - Math.round(process.uptime() * 1000));
  const entryLastModifiedAt =
    entryPath && fs.existsSync(entryPath) ? formatBeijingTimestamp(fs.statSync(entryPath).mtime) : null;
  const buildId =
    entryPath && entryLastModifiedAt
      ? `${path.basename(entryPath)}@${entryLastModifiedAt}`
      : null;

  return {
    pid: process.pid,
    processStartAt,
    entryPath,
    entryLastModifiedAt,
    buildId,
    nodeEnv: process.env.NODE_ENV ?? null,
    viteDevServerUrl: process.env.VITE_DEV_SERVER_URL ?? null
  };
}

export function resolveMaxLogSizeBytes(candidate?: number): number {
  if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
    return Math.floor(candidate);
  }
  const envValue = process.env.PAOPAO_MAX_LOG_SIZE_BYTES;
  if (envValue) {
    const parsed = Number(envValue);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_MAX_LOG_SIZE_BYTES;
}

export function resolveMaxLogBackups(candidate?: number): number {
  if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
    return Math.floor(candidate);
  }
  const envValue = process.env.PAOPAO_MAX_LOG_BACKUPS;
  if (envValue) {
    const parsed = Number(envValue);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_MAX_LOG_BACKUPS;
}

export function resolveDataRoot(dataRoot?: string): string {
  return path.resolve(dataRoot ?? path.join(os.homedir(), APP_DIR_NAME));
}

export function resolveLogFilePath(dataRoot?: string): string {
  return path.join(resolveDataRoot(dataRoot), "logs", LOG_FILE_NAME);
}

export function getRotatedLogFilePath(logFilePath: string, backupIndex = 1): string {
  const ext = path.extname(logFilePath);
  const base = path.basename(logFilePath, ext);
  return path.join(path.dirname(logFilePath), `${base}.${backupIndex}${ext}`);
}

export function resolveRotatedLogFilePath(dataRoot?: string, backupIndex = 1): string {
  return getRotatedLogFilePath(resolveLogFilePath(dataRoot), backupIndex);
}

/**
 * 轮转日志目标流 (RotatingFileDestination)
 *
 * 保证单个日志文件不超过设定上限（默认 2GB）。
 * 达到上限时自动触发日志轮转，保留最近的历史备份，超期备份自动清除。
 * 支持同步写入，确保进程退出、致命异常时日志不丢失。
 */
export class RotatingFileDestination {
  readonly logFilePath: string;
  readonly maxFileSizeBytes: number;
  readonly maxBackups: number;
  private currentSize: number = 0;
  private fd: number | null = null;
  private closed: boolean = false;

  constructor(options: RotatingFileDestinationOptions) {
    this.logFilePath = path.resolve(options.logFilePath);
    this.maxFileSizeBytes = resolveMaxLogSizeBytes(options.maxFileSizeBytes);
    this.maxBackups = resolveMaxLogBackups(options.maxBackups);

    fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });

    if (fs.existsSync(this.logFilePath)) {
      try {
        const stat = fs.statSync(this.logFilePath);
        this.currentSize = stat.size;
        if (this.currentSize >= this.maxFileSizeBytes) {
          this.rotate();
        }
      } catch (err) {
        console.error("Failed to inspect initial log file size:", err);
      }
    }

    this.open();
  }

  get size(): number {
    return this.currentSize;
  }

  private open(): void {
    if (this.closed) {
      return;
    }
    if (this.fd === null) {
      try {
        this.fd = fs.openSync(this.logFilePath, "a");
      } catch (err) {
        console.error("Failed to open log file:", err);
      }
    }
  }

  private closeFd(): void {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch (err) {
        console.error("Failed to close log file descriptor:", err);
      }
      this.fd = null;
    }
  }

  rotate(): void {
    this.closeFd();
    try {
      if (this.maxBackups <= 0) {
        if (fs.existsSync(this.logFilePath)) {
          fs.unlinkSync(this.logFilePath);
        }
      } else {
        const oldest = getRotatedLogFilePath(this.logFilePath, this.maxBackups);
        if (fs.existsSync(oldest)) {
          try {
            fs.unlinkSync(oldest);
          } catch (err) {
            console.error("Failed to remove oldest log backup:", err);
          }
        }

        for (let i = this.maxBackups - 1; i >= 1; i--) {
          const from = getRotatedLogFilePath(this.logFilePath, i);
          const to = getRotatedLogFilePath(this.logFilePath, i + 1);
          if (fs.existsSync(from)) {
            try {
              if (fs.existsSync(to)) {
                fs.unlinkSync(to);
              }
              fs.renameSync(from, to);
            } catch (err) {
              console.error(`Failed to rotate log backup ${i} -> ${i + 1}:`, err);
            }
          }
        }

        if (fs.existsSync(this.logFilePath)) {
          const firstBackup = getRotatedLogFilePath(this.logFilePath, 1);
          if (fs.existsSync(firstBackup)) {
            try {
              fs.unlinkSync(firstBackup);
            } catch {}
          }
          fs.renameSync(this.logFilePath, firstBackup);
        }
      }
    } catch (err) {
      console.error("Failed to rotate log file, falling back to truncation:", err);
      try {
        if (fs.existsSync(this.logFilePath)) {
          fs.truncateSync(this.logFilePath, 0);
        }
      } catch (truncateErr) {
        console.error("Failed to truncate log file:", truncateErr);
      }
    }

    try {
      if (fs.existsSync(this.logFilePath)) {
        this.currentSize = fs.statSync(this.logFilePath).size;
      } else {
        this.currentSize = 0;
      }
    } catch {
      // 保留上一刻大小，防止在 stat 异常时误重置为 0 导致溢出
    }

    this.open();
  }

  write(chunk: string | Uint8Array): void {
    if (this.closed) {
      return;
    }
    const chunkLength =
      typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.length;

    if (this.currentSize > 0 && this.currentSize + chunkLength > this.maxFileSizeBytes) {
      this.rotate();
    }

    if (this.fd === null) {
      this.open();
    }

    if (this.fd !== null) {
      try {
        if (typeof chunk === "string") {
          fs.writeSync(this.fd, chunk);
        } else {
          fs.writeSync(this.fd, chunk, 0, chunk.length);
        }
        this.currentSize += chunkLength;
      } catch (err) {
        console.error("Failed to write to log file:", err);
      }
    }
  }

  flushSync(): void {
    if (this.fd !== null) {
      try {
        fs.fsyncSync(this.fd);
      } catch {}
    }
  }

  end(): void {
    this.destroy();
  }

  destroy(): void {
    this.closed = true;
    this.closeFd();
  }
}

export function getOrCreateRotatingDestination(
  logFilePath: string,
  options: { maxFileSizeBytes?: number; maxBackups?: number } = {}
): RotatingFileDestination {
  const resolvedPath = path.resolve(logFilePath);
  let dest = destinations.get(resolvedPath);
  if (!dest) {
    dest = new RotatingFileDestination({
      logFilePath: resolvedPath,
      maxFileSizeBytes: options.maxFileSizeBytes,
      maxBackups: options.maxBackups
    });
    destinations.set(resolvedPath, dest);
  }
  return dest;
}

export function resetLogDestinationsForTesting(): void {
  for (const dest of destinations.values()) {
    dest.destroy();
  }
  destinations.clear();
  rootLogger = null;
  rootLoggerKey = null;
}

export function createAppLogger(options: LoggerOptions = {}): Logger {
  const dataRoot = resolveDataRoot(options.dataRoot);
  const logFilePath = resolveLogFilePath(dataRoot);
  const loggerKey = `${dataRoot}:${options.level ?? ""}:${options.name ?? "app"}`;

  if (rootLogger && rootLoggerKey === loggerKey) {
    return rootLogger;
  }

  const fileDestination = getOrCreateRotatingDestination(logFilePath, {
    maxFileSizeBytes: options.maxFileSizeBytes,
    maxBackups: options.maxBackups
  });

  const resolvedLevel = (options.level ??
    process.env.PAOPAO_LOG_LEVEL ??
    (process.env.NODE_ENV === "development" ? "debug" : "info")) as Level;

  const logger = pino(
    {
      name: options.name ?? "paopaobot",
      level: resolvedLevel,
      timestamp: beijingPinoTimestamp
    },
    pino.multistream([
      { stream: process.stdout, level: resolvedLevel },
      { stream: fileDestination, level: resolvedLevel }
    ])
  );

  rootLogger = logger;
  rootLoggerKey = loggerKey;
  return logger;
}

export function setupProcessLogging(logger: Logger): void {
  process.on("uncaughtException", (error) => {
    logger.fatal({ err: error }, "Uncaught exception");
  });

  process.on("unhandledRejection", (reason) => {
    logger.fatal({ err: reason }, "Unhandled promise rejection");
  });

  process.on("warning", (warning) => {
    logger.warn(
      {
        name: warning.name,
        message: warning.message,
        stack: warning.stack
      },
      "Process warning"
    );
  });
}
