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
}

/**
 * The console is only for the person sitting at the computer. Besides the socket's remote
 * address, the Host header must name the loopback interface so a web page that rebinds its
 * own domain to 127.0.0.1 cannot reach the console through the user's browser.
 */
export function isLocalRequest({ remoteAddress, host }: RequestOrigin): boolean {
  const hostname = hostnameOf(host);
  return (
    isLoopbackAddress(remoteAddress) && hostname !== undefined && LOCAL_HOSTNAMES.has(hostname)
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
