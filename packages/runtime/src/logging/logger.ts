import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pino, { type Logger } from "pino";

const APP_DIR_NAME = ".paopao";
const LOG_FILE_NAME = "app.log";
const BEIJING_UTC_OFFSET_HOURS = 8;

type LoggerOptions = {
  dataRoot?: string;
  level?: string;
  name?: string;
};

let rootLogger: Logger | null = null;
let rootLoggerKey: string | null = null;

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

export function resolveDataRoot(dataRoot?: string): string {
  return path.resolve(dataRoot ?? path.join(os.homedir(), APP_DIR_NAME));
}

export function resolveLogFilePath(dataRoot?: string): string {
  return path.join(resolveDataRoot(dataRoot), "logs", LOG_FILE_NAME);
}

export function createAppLogger(options: LoggerOptions = {}): Logger {
  const dataRoot = resolveDataRoot(options.dataRoot);
  const logFilePath = resolveLogFilePath(dataRoot);
  const loggerKey = `${dataRoot}:${options.level ?? ""}:${options.name ?? "app"}`;

  if (rootLogger && rootLoggerKey === loggerKey) {
    return rootLogger;
  }

  fs.mkdirSync(path.dirname(logFilePath), { recursive: true });

  const fileDestination = pino.destination({
    dest: logFilePath,
    mkdir: true,
    sync: true
  });

  const logger = pino(
    {
      name: options.name ?? "paopaobot",
      level:
        options.level ??
        process.env.PAOPAO_LOG_LEVEL ??
        (process.env.NODE_ENV === "development" ? "debug" : "info"),
      timestamp: beijingPinoTimestamp
    },
    pino.multistream([{ stream: process.stdout }, { stream: fileDestination }])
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
