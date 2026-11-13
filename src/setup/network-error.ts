/** Codes a TLS check fails with when something on the network shows its own certificate. */
const certificateCodes = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_UNTRUSTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** Codes for a name that doesn't resolve: usually no internet at all. */
const offlineCodes = new Set(["ENOTFOUND", "EAI_AGAIN"]);

/** Codes for a connection that was refused, dropped or went quiet. */
const brokenCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** The first `code` in an error or the errors that caused it. */
function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function hostOf(url: string | undefined): string {
  if (url === undefined) return "the server";
  try {
    return new URL(url).host;
  } catch {
    return "the server";
  }
}

/**
 * What went wrong reaching a server, in words a user can act on. Node's fetch only says "fetch
 * failed" and keeps the reason in its cause: a computer that is offline, a connection that broke
 * off, or a network (often at work) that inspects secure connections with a certificate Node
 * doesn't trust. Anything else keeps its own message.
 */
export function explainNetworkError(error: unknown, url?: string): string {
  const host = hostOf(url);
  const code = errorCode(error);
  if (code !== undefined && (certificateCodes.has(code) || code.startsWith("CERT_"))) {
    return (
      `this network answers for ${host} with a certificate Node doesn't trust, as a company ` +
      "proxy or firewall does. Set NODE_EXTRA_CA_CERTS to that certificate's file, or use " +
      "another network"
    );
  }
  if (code !== undefined && offlineCodes.has(code)) {
    return `couldn't find ${host}: is this computer online?`;
  }
  if (code !== undefined && brokenCodes.has(code)) {
    return `the connection to ${host} broke off (${code}); check the internet connection`;
  }
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    // "fetch failed" alone says nothing; its cause usually does.
    if (error.message === "fetch failed" && cause instanceof Error && cause.message !== "") {
      return `couldn't reach ${host} (${cause.message})`;
    }
    return error.message;
  }
  return String(error);
}
