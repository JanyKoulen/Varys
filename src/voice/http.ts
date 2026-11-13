/** What a cloud voice or a download fetches with: `fetch`, or a stand-in in tests. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** A request whose server did not answer in time, e.g. while the network is down. */
export class RequestTimeout extends Error {
  override name = "RequestTimeout";
}

/**
 * How one request to a cloud service is stopped: when the caller's signal aborts, when it runs
 * out of time, or when the caller is done with it. Without a time limit, a server that takes the
 * request and never answers keeps Varys waiting for good, and a backup voice or transcription
 * never gets its turn.
 */
export interface RequestControl {
  /** Passed to `fetch`; it also stops the response's body. */
  readonly signal: AbortSignal;
  /** Stops the request, and whatever of its body is still coming. */
  abort(): void;
  /** The request was answered in time: from now on only `abort` or the caller's signal stop it. */
  stopClock(): void;
}

/**
 * A request that fails with RequestTimeout unless `stopClock` is called within `timeoutMs`, and
 * that stops with the caller's `signal` too.
 */
export function requestControl(options: {
  /** Names the service in the timeout's message, e.g. "OpenAI". */
  service: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
}): RequestControl {
  const own = new AbortController();
  const signal =
    options.signal === undefined ? own.signal : AbortSignal.any([options.signal, own.signal]);
  const timer = setTimeout(() => {
    const seconds = Math.round(options.timeoutMs / 100) / 10;
    own.abort(new RequestTimeout(`${options.service} did not answer within ${seconds} s`));
  }, options.timeoutMs);
  const stopClock = () => clearTimeout(timer);
  if (signal.aborted) stopClock();
  else signal.addEventListener("abort", stopClock, { once: true });
  return {
    signal,
    abort: () => own.abort(),
    stopClock,
  };
}
