import type { IncomingMessage } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { defined } from "./defined.js";
import type { FetchLike } from "./http.js";

/** Model hosts send a download on through a redirect or two, to their file servers. */
const maxRedirects = 10;

/**
 * `fetch` for downloading big files, on Node's own http client. Node's built-in `fetch` (undici
 * 6 and 7, in Node 22 and 24) can stop the whole process, beyond any catch, with "assert(!this.
 * paused)" when the server ends the connection while the file is written more slowly than it
 * comes in. Through a proxy it did so for about one in three of GitHub's 39 MB face model, so
 * setup stopped halfway. Undici 8 has the fix; Node's own client never had the problem.
 *
 * It follows redirects, but never from https to http. Proxies are used as Node's own client
 * uses them, with NODE_USE_ENV_PROXY=1 and HTTPS_PROXY.
 */
export const downloadFetch: FetchLike = async (url, init) => {
  const signal = init.signal ?? undefined;
  let address = new URL(url);
  for (let redirects = 0; ; redirects++) {
    const answer = await get(address, signal);
    const status = answer.statusCode ?? 0;
    const location = answer.headers.location;
    if (status < 300 || status >= 400 || location === undefined) return response(answer, status);
    answer.destroy();
    if (redirects === maxRedirects) {
      throw new Error(`${address.host} sent the download on more than ${maxRedirects} times`);
    }
    const next = new URL(location, address);
    if (address.protocol === "https:" && next.protocol !== "https:") {
      throw new Error(`${address.host} sent the download on to an insecure address`);
    }
    address = next;
  }
};

function get(address: URL, signal: AbortSignal | undefined): Promise<IncomingMessage> {
  const send =
    address.protocol === "https:"
      ? httpsRequest
      : address.protocol === "http:"
        ? httpRequest
        : undefined;
  if (send === undefined) {
    return Promise.reject(new Error(`a download can't come from a ${address.protocol} address`));
  }
  return new Promise((resolve, reject) => {
    const request = send(address, defined({ signal }), resolve);
    request.on("error", reject);
    request.end();
  });
}

/** The answer as `fetch` gives it, with a body that reads as fast as it is taken. */
function response(answer: IncomingMessage, status: number): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(answer.headers)) {
    if (value === undefined) continue;
    for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
  }
  const empty = status === 204 || status === 304;
  if (empty) answer.destroy();
  const body = empty ? null : (Readable.toWeb(answer) as ReadableStream<Uint8Array>);
  return new Response(body, { status, statusText: answer.statusMessage ?? "", headers });
}
