import { defined } from "../core/defined.js";
import type { FetchLike } from "../core/http.js";
import { isRecord } from "../core/unknown.js";
import type { ProviderKey } from "./provider.js";
import type { Secret } from "./secret.js";

const openaiApiBase = "https://api.openai.com/v1";

/** The key OpenAI's voice, transcription and live voice share. */
export const openaiKey: ProviderKey = {
  service: "openai",
  title: "OpenAI",
  env: "OPENAI_API_KEY",
  page: "https://platform.openai.com/api-keys",
  // Listing the models is free and fails with 401 for a bad key.
  check: {
    url: `${openaiApiBase}/models`,
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    rejected: [401, 403],
  },
};

export class OpenAIRequestError extends Error {
  override name = "OpenAIRequestError";
  readonly status: number;
  readonly code: string | undefined;

  constructor(message: string, status: number, code: string | undefined) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface OpenAIPost {
  apiKey: Secret;
  path: string;
  body: string | FormData;
  fetch?: FetchLike;
  signal?: AbortSignal;
}

export async function postOpenAI(request: OpenAIPost): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${request.apiKey.reveal()}`,
  };
  if (typeof request.body === "string") headers["Content-Type"] = "application/json";
  const fetchImpl = request.fetch ?? fetch;
  const response = await fetchImpl(`${openaiApiBase}${request.path}`, {
    method: "POST",
    headers,
    body: request.body,
    ...defined({ signal: request.signal }),
  });
  if (!response.ok) throw await requestError(response);
  return response;
}

async function requestError(response: Response): Promise<OpenAIRequestError> {
  const text = await response.text();
  let detail: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && isRecord(parsed.error)) detail = parsed.error;
  } catch {
    // Non-JSON error bodies (proxies, outages) fall back to the status line below.
  }
  const message =
    typeof detail?.message === "string" && detail.message !== ""
      ? detail.message
      : `HTTP ${response.status} ${response.statusText}`.trim();
  const code = typeof detail?.code === "string" ? detail.code : undefined;
  return new OpenAIRequestError(
    `OpenAI request failed: ${redactKeys(message)}`,
    response.status,
    code,
  );
}

/** OpenAI echoes a masked fragment of a rejected key; keep even that out of logs. */
export function redactKeys(text: string): string {
  return text.replace(/\bsk-[A-Za-z0-9_*.-]+/g, "[redacted]");
}
