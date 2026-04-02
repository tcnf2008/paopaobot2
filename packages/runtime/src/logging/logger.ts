import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pino, { type Logger } from "pino";

const APP_DIR_NAME = ".paopao";
const LOG_FILE_NAME = "app.log";

type LoggerOptions = {
  dataRoot?: string;
  level?: string;
  name?: string;
};

let rootLogger: Logger | null = null;
let rootLoggerKey: string | null = null;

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
      timestamp: pino.stdTimeFunctions.isoTime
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
