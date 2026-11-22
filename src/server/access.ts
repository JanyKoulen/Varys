import type { IncomingMessage } from "node:http";
import { isLoopbackAddress } from "./network.js";

const HOST_PATTERN = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Hostname of a Host header without the port, lowercased; undefined when malformed. */
export function hostnameOf(host: string | undefined): string | undefined {
  if (host === undefined || !HOST_PATTERN.test(host)) return undefined;
  const lower = host.toLowerCase();
  if (lower.startsWith("[")) return lower.slice(0, lower.indexOf("]") + 1);
  const colon = lower.indexOf(":");
  return colon === -1 ? lower : lower.slice(0, colon);
}

export interface RequestOrigin {
  remoteAddress: string | undefined;
  host: string | undefined;
  /** It came through a proxy, such as a tunnel to the internet running on this computer. */
  proxied?: boolean;
}

/**
 * Headers a proxy adds to say whom it passes the request on for. Tunnels to the internet and
 * web servers put in front of Varys send at least one of them; a browser sends none.
 */
const PROXY_HEADERS = [
  "forwarded",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "cf-connecting-ip",
  "true-client-ip",
  "tailscale-funnel-request",
];

/** Where a request came from, as {@link isLocalRequest} reads it. */
export function originOf(request: IncomingMessage): RequestOrigin {
  return {
    remoteAddress: request.socket.remoteAddress,
    host: request.headers.host,
    proxied: PROXY_HEADERS.some((name) => request.headers[name] !== undefined),
  };
}

/**
 * The console is only for the person sitting at the computer. Besides the socket's remote
 * address, the Host header must name the loopback interface so a web page that rebinds its
 * own domain to 127.0.0.1 cannot reach the console through the user's browser. A proxy on this
 * computer connects from loopback too, and one that sets Host to localhost would otherwise hand
 * the console to whoever it serves, so a request that went through one is never local.
 */
export function isLocalRequest({ remoteAddress, host, proxied }: RequestOrigin): boolean {
  const hostname = hostnameOf(host);
  return (
    proxied !== true &&
    isLoopbackAddress(remoteAddress) &&
    hostname !== undefined &&
    LOCAL_HOSTNAMES.has(hostname)
  );
}

/** Browsers send Origin on WebSocket upgrades; it must match the page we served. */
export function isSameOrigin(
  origin: string | undefined,
  host: string | undefined,
  scheme: "https" | "http" = "https",
): boolean {
  if (origin === undefined || hostnameOf(host) === undefined) return false;
  return origin.toLowerCase() === `${scheme}://${host?.toLowerCase()}`;
}
