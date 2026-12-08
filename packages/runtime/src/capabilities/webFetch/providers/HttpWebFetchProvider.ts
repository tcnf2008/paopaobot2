import { TextDecoder } from "node:util";
import { assertSafePublicHttpUrl } from "../../../security/PermissionPolicyEngine.ts";
import type { RawWebPage, WebFetchProvider } from "../types.ts";

const MAX_RESPONSE_BYTES = 20_000_000;
const DEFAULT_TIMEOUT_MS = 20_000;

export class HttpWebFetchProvider implements WebFetchProvider {
  readonly name = "node_http_readability";

  async fetch(input: {
    url: string;
    signal?: AbortSignal;
  }): Promise<RawWebPage> {
    const url = assertSafePublicHttpUrl(input.url);

    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)])
      : AbortSignal.timeout(DEFAULT_TIMEOUT_MS);

    let currentUrl = url;
    let response: Response | null = null;
    const maxRedirects = 5;
    for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
      response = await fetch(currentUrl, {
        redirect: "manual",
        signal,
        headers: {
          "User-Agent": "PaoPaoBot/0.1 (+https://local.paopao)"
        }
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          break;
        }
        const nextUrl = new URL(location, currentUrl).toString();
        currentUrl = assertSafePublicHttpUrl(nextUrl);
        continue;
      }
      break;
    }

    if (!response) {
      throw new Error("Failed to fetch URL.");
    }

    const contentType = response.headers.get("content-type");
    const body = await readBodyLimited(response, MAX_RESPONSE_BYTES);
    const charsetMatch = contentType?.match(/charset=([^;]+)/i);
    const charset = charsetMatch?.[1]?.trim() || "utf-8";
    const decoder = createDecoder(charset);
    const bodyText = decoder.decode(body);

    return {
      url: input.url,
      finalUrl: response.url,
      titleHint: null,
      contentType,
      statusCode: response.status,
      bodyKind: detectBodyKind(contentType),
      bodyText,
      provider: this.name
    };
  }
}

function createDecoder(charset: string): TextDecoder {
  try {
    return new TextDecoder(charset, { fatal: false });
  } catch {
    return new TextDecoder("utf-8", { fatal: false });
  }
}

async function readBodyLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = response.headers.get("content-length");
  if (contentLength) {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new Error("Fetched page is too large to process.");
    }
  }

  if (!response.body) {
    return new Uint8Array();
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (!value) {
      continue;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      reader.releaseLock();
      throw new Error("Fetched page is too large to process.");
    }
    chunks.push(value);
  }

  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

function detectBodyKind(contentType: string | null): RawWebPage["bodyKind"] {
  if (contentType?.startsWith("application/json")) {
    return "json";
  }
  if (contentType?.startsWith("text/plain")) {
    return "text";
  }
  return "html";
}
