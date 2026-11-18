import { openaiKey } from "../voice/openai-http.js";
import type { ProviderKey } from "../voice/provider.js";
import { explainNetworkError } from "./network-error.js";

export type KeyCheck =
  | { ok: true }
  | { ok: false; rejected: true; detail: string }
  /** `status` is the service's answer, when it answered; without it the service wasn't reached. */
  | { ok: false; rejected: false; detail: string; status?: number };

export interface KeyCheckOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Asks the service whether a key works, with the free request its `check` names. Network
 * problems are reported apart from a turned-down key, since the key may well be fine.
 */
export async function checkServiceKey(
  service: ProviderKey,
  key: string,
  options: KeyCheckOptions = {},
): Promise<KeyCheck> {
  const { url, headers, rejected } = service.check;
  const timeoutMs = options.timeoutMs ?? 5000;
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      headers: headers(key),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const detail =
      error instanceof Error && error.name === "TimeoutError"
        ? `no answer within ${Math.round(timeoutMs / 1000)} seconds`
        : explainNetworkError(error, new URL(url).origin);
    return { ok: false, rejected: false, detail };
  }
  await response.body?.cancel();
  if (response.ok) return { ok: true };
  const detail = `HTTP ${response.status}`;
  return rejected.includes(response.status)
    ? { ok: false, rejected: true, detail }
    : { ok: false, rejected: false, detail, status: response.status };
}

/** Whether OpenAI takes the key, which its voice, transcription and live voice share. */
export function checkOpenAIKey(key: string, options: KeyCheckOptions = {}): Promise<KeyCheck> {
  return checkServiceKey(openaiKey, key, options);
}
