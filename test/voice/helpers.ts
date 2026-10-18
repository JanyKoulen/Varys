import type { FetchLike } from "../../src/voice/openai-http.js";

export interface RecordedRequest {
  url: string;
  init: RequestInit;
}

/** A fetch stand-in that records requests and answers with the given responses in order. */
export function fakeFetch(...responses: Response[]): FetchLike & { requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const impl = async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    const next = responses.shift();
    if (next === undefined) throw new Error("unexpected request");
    return next;
  };
  return Object.assign(impl, { requests });
}

export function streamResponse(parts: Uint8Array[], init?: ResponseInit): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
  return new Response(body, init);
}

export async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

export function headerOf(init: RequestInit, name: string): string | undefined {
  return new Headers(init.headers).get(name) ?? undefined;
}
