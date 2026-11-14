import { explainNetworkError } from "./network-error.js";

export type KeyCheck =
  | { ok: true }
  | { ok: false; rejected: true; detail: string }
  /** `status` is OpenAI's answer, when it answered; without it OpenAI wasn't reached. */
  | { ok: false; rejected: false; detail: string; status?: number };

/**
 * Asks OpenAI whether the key works by listing models: free, fast, and it fails with 401 for a
 * bad key. Network problems are reported separately, since the key may well be fine.
 */
export async function checkOpenAIKey(
  key: string,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<KeyCheck> {
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)("https://api.openai.com/v1/models", {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
  } catch (error) {
    const detail =
      error instanceof Error && error.name === "TimeoutError"
        ? "no answer within 5 seconds"
        : explainNetworkError(error, "https://api.openai.com");
    return { ok: false, rejected: false, detail };
  }
  await response.body?.cancel();
  if (response.ok) {
    return { ok: true };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, rejected: true, detail: `HTTP ${response.status}` };
  }
  return { ok: false, rejected: false, detail: `HTTP ${response.status}`, status: response.status };
}
