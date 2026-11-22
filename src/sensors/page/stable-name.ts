/** Where the page asks the computer for its name on the local network. */
export const WHERE_PATH = "/where";

/** The page's own address, as `location` has it. */
export interface PageAddress {
  protocol: string;
  hostname: string;
  port: string;
}

/** The part of the browser's fetch the page uses. */
export type PageFetch = (
  input: string,
  init: {
    mode?: "no-cors";
    cache: "no-store";
    credentials?: "omit";
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export interface StableNameOptions {
  location: PageAddress;
  fetch: PageFetch;
  /** How long the phone may take to reach the computer by name. */
  timeoutMs?: number;
}

/**
 * Where the phone pairs. `name`: the computer's address by name, e.g. https://anns-mac.local:8443,
 * which this phone reaches with a certificate it trusts. `here`: the page is there already.
 * `address`: anywhere else. A page opened by address loses its pairing when the computer's
 * address changes, since the phone keeps it for each address; by name, it doesn't. A phone that
 * doesn't trust Varys's certificate yet, or can't look the name up (an older Android, a VPN),
 * stays on the address.
 */
export type PairingPlace = { at: "name"; origin: string } | { at: "here" } | { at: "address" };

export async function whereToPair(options: StableNameOptions): Promise<PairingPlace> {
  const { location } = options;
  if (location.protocol !== "https:") return { at: "address" };
  try {
    const response = await options.fetch(WHERE_PATH, { cache: "no-store" });
    const body: unknown = response.ok ? await response.json() : undefined;
    const name =
      typeof body === "object" && body !== null && "name" in body ? body.name : undefined;
    if (typeof name !== "string" || !/^[a-z0-9-]+\.local$/.test(name)) return { at: "address" };
    if (location.hostname === name) return { at: "here" };
    const origin = `https://${name}${location.port === "" ? "" : `:${location.port}`}`;
    // Resolves only when the name answers and its certificate is trusted, as the page would
    // need there; nothing is read back.
    await options.fetch(`${origin}${WHERE_PATH}`, {
      mode: "no-cors",
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(options.timeoutMs ?? 2_500),
    });
    return { at: "name", origin };
  } catch {
    return { at: "address" };
  }
}
