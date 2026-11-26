export type ModelRequestErrorOptions = {
  statusCode?: number | null;
  errorCode?: string | null;
  isContextOverflow?: boolean;
  isRetryable?: boolean;
  cause?: unknown;
};

const CONTEXT_OVERFLOW_PATTERNS = [
  /context_length_exceeded/i,
  /maximum context length/i,
  /prompt is too long/i,
  /input is too long/i,
  /too many tokens/i,
  /exceeds? (?:the )?(?:model(?:'s)? )?(?:maximum )?context/i,
  /request too large/i,
  /tokens? exceeds? (?:the )?limit/i,
  /prompt_tokens.*exceed/i
];

export function isContextOverflowMessage(
  message: string,
  errorCode?: string | null
): boolean {
  if (errorCode && /context_length_exceeded|prompt_too_long|context_window/i.test(errorCode)) {
    return true;
  }
  return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(message));
}

export function isRetryableHttpStatus(statusCode: number): boolean {
  return statusCode === 408 || statusCode === 409 || statusCode === 429 || statusCode >= 500;
}

export class ModelRequestError extends Error {
  readonly statusCode: number | null;
  readonly errorCode: string | null;
  readonly isContextOverflow: boolean;
  readonly isRetryable: boolean;

  constructor(message: string, options: ModelRequestErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ModelRequestError";
    this.statusCode = options.statusCode ?? null;
    this.errorCode = options.errorCode ?? null;
    this.isContextOverflow =
      options.isContextOverflow ?? isContextOverflowMessage(message, this.errorCode);
    this.isRetryable =
      options.isRetryable ??
      (this.isContextOverflow
        ? false
        : this.statusCode !== null
          ? isRetryableHttpStatus(this.statusCode)
          : true);
  }
}

export function createModelRequestError(input: {
  message: string;
  statusCode?: number | null;
  errorCode?: string | null;
  cause?: unknown;
}): ModelRequestError {
  const isContextOverflow =
    (input.statusCode === null ||
      input.statusCode === undefined ||
      input.statusCode === 400 ||
      input.statusCode === 413 ||
      input.statusCode === 422) &&
    isContextOverflowMessage(input.message, input.errorCode);

  return new ModelRequestError(input.message, {
    statusCode: input.statusCode ?? null,
    errorCode: input.errorCode ?? null,
    isContextOverflow,
    isRetryable: isContextOverflow
      ? false
      : input.statusCode !== null && input.statusCode !== undefined
        ? isRetryableHttpStatus(input.statusCode)
        : true,
    cause: input.cause
  });
}

export type ClassifiedModelError = {
  isContextOverflow: boolean;
  isRetryable: boolean;
  statusCode: number | null;
  errorCode: string | null;
};

export function classifyModelError(error: unknown): ClassifiedModelError {
  if (error instanceof ModelRequestError) {
    return {
      isContextOverflow: error.isContextOverflow,
      isRetryable: error.isRetryable,
      statusCode: error.statusCode,
      errorCode: error.errorCode
    };
  }

  if (error instanceof Error) {
    if (error.name === "AbortError") {
      return {
        isContextOverflow: false,
        isRetryable: false,
        statusCode: null,
        errorCode: "aborted"
      };
    }

    if (error.name === "TimeoutError") {
      return {
        isContextOverflow: false,
        isRetryable: true,
        statusCode: 408,
        errorCode: "timeout"
      };
    }

    const statusMatch = error.message.match(/\bstatus\s+(\d{3})\b/i);
    const parsedStatus = statusMatch ? Number.parseInt(statusMatch[1], 10) : null;
    const isContextOverflow = isContextOverflowMessage(error.message);
    if (isContextOverflow) {
      return {
        isContextOverflow: true,
        isRetryable: false,
        statusCode: parsedStatus,
        errorCode: "context_length_exceeded"
      };
    }

    if (parsedStatus !== null) {
      return {
        isContextOverflow: false,
        isRetryable: isRetryableHttpStatus(parsedStatus),
        statusCode: parsedStatus,
        errorCode: null
      };
    }
  }

  return {
    isContextOverflow: false,
    isRetryable: true,
    statusCode: null,
    errorCode: null
  };
}
